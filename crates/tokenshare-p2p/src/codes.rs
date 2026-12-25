//! Making codes for friends, and redeeming the ones they send.

use anyhow::{bail, Context, Result};
use chrono::Utc;
use futures_util::future::join_all;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use tokenshare_core::grant::{Ends, Grant, GrantPolicy, PlanShare, PolicyMode};
use tokenshare_core::quotas::BorrowedGrantQuotaState;
use tokenshare_core::squad::{short_name, SquadInvite, SQUAD_PREFIX};
use tokenshare_core::t3_config::{
    default_t3_settings_path, upsert_t3_acp_provider, upsert_t3_usage_source,
};
use tokenshare_core::ticket::{decode_tickets, encode_tickets, GrantTicket, TICKET_PREFIX};

use crate::p2p::{TokenShareNode, PEER_TIMEOUT};
use crate::squads::{self, checked_window, ends_at, SquadView};
use crate::state::BorrowedGrant;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateGrantInput {
    pub borrower_name: String,
    pub local_provider_ids: Vec<String>,
    pub mode: PolicyMode,
    pub plan_share: Option<PlanShare>,
    /// A reset is each tool's own, so tools on one code can end at different times.
    pub ends: Ends,
    pub max_cost_usd: Option<f64>,
    pub max_tokens: Option<u64>,
    pub lender_min_remaining_pct: Option<f64>,
    pub window_secs: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatedCode {
    pub grants: Vec<Grant>,
    pub ticket_code: String,
}

/// What redeeming a code did.
#[derive(Debug, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Redeemed {
    Friend {
        grants: Vec<BorrowedGrant>,
        /// Whether T3 Code will show how much of friends' plans is left.
        usage_connected: bool,
    },
    Squad {
        squad: SquadView,
    },
}

/// What a code says about itself.
#[derive(Debug, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum CodePreview {
    Friend {
        lender_name: String,
        tools: Vec<String>,
        policy: GrantPolicy,
    },
    Squad {
        squad_name: String,
        invited_by: String,
        members: usize,
    },
}

enum Code {
    Friend(Vec<GrantTicket>),
    Squad(SquadInvite),
}

fn read(text: &str) -> Result<Code> {
    let friend = decode_tickets(text).map(Code::Friend);
    if friend.is_ok() {
        return friend;
    }
    let squad = SquadInvite::decode(text).map(Code::Squad);
    // Report on the kind of code it looks like.
    if squad.is_ok() || (text.contains(SQUAD_PREFIX) && !text.contains(TICKET_PREFIX)) {
        squad
    } else {
        friend
    }
}

/// Makes one grant per tool and one code for all of them.
pub async fn create(node: &TokenShareNode, input: CreateGrantInput) -> Result<CreatedCode> {
    let borrower = short_name(&input.borrower_name);
    if borrower.is_empty() {
        bail!("Add a name so you know whose code this is.");
    }
    if input.local_provider_ids.is_empty() {
        bail!("Pick at least one tool to share.");
    }
    if input.max_cost_usd.is_some_and(|c| !(c.is_finite() && c > 0.0)) {
        bail!("Enter a dollar amount above zero.");
    }
    if input.max_tokens == Some(0) || input.window_secs == Some(0) {
        bail!("Limits have to be above zero.");
    }
    if input.lender_min_remaining_pct.is_some_and(|p| !(0.0..=100.0).contains(&p)) {
        bail!("Pick a percentage between 1 and 100.");
    }
    let policy = GrantPolicy {
        mode: input.mode,
        max_cost_usd: input.max_cost_usd,
        max_tokens: input.max_tokens,
        lender_min_remaining_pct: input.lender_min_remaining_pct,
        window_secs: input.window_secs,
        plan_share: input.plan_share,
        expires_at: None,
    };

    let grants = {
        let mut state = node.store.inner.write().await;
        let code_id = format!("code-{}", Uuid::new_v4().simple());
        let now = Utc::now();
        let mut grants: Vec<Grant> = Vec::new();
        for id in &input.local_provider_ids {
            if grants.iter().any(|g| g.local_provider_id == *id) {
                continue;
            }
            let provider = state
                .local_providers
                .iter()
                .find(|p| p.id == *id)
                .with_context(|| format!("Local provider '{id}' not found"))?;
            if let Some(share) = policy.plan_share {
                checked_window(&node.store, id, &provider.display_name, share)?;
            }
            let expires_at = ends_at(&node.store, id, &provider.display_name, input.ends, now)?;
            let mut grant = Grant::new(
                state.display_name.clone(),
                borrower.clone(),
                provider.display_name.clone(),
                id.clone(),
                GrantPolicy { expires_at, ..policy.clone() },
            );
            grant.code_id = Some(code_id.clone());
            grants.push(grant);
        }
        state.issued_grants.extend(grants.iter().cloned());
        grants
    };
    node.store.save().await?;
    let ticket_code = encode(node, &grants).await?;
    Ok(CreatedCode { grants, ticket_code })
}

async fn encode(node: &TokenShareNode, grants: &[Grant]) -> Result<String> {
    let mut tickets = Vec::new();
    for grant in grants {
        tickets.push(node.create_ticket_for_grant(grant).await?);
    }
    encode_tickets(&tickets)
}

/// The whole code a grant belongs to.
pub async fn code_for(node: &TokenShareNode, grant_id: &str) -> Result<String> {
    let grants: Vec<Grant> = {
        let state = node.store.inner.read().await;
        let all = &state.issued_grants;
        let grant = all.iter().find(|g| g.id == grant_id).context("Grant not found")?;
        all.iter().filter(|g| g.same_code(grant)).cloned().collect()
    };
    encode(node, &grants).await
}

/// Ends a code, with every tool on it.
pub async fn revoke(node: &TokenShareNode, grant_id: &str) -> Result<()> {
    {
        let mut state = node.store.inner.write().await;
        let found = state.issued_grants.iter().find(|g| g.id == grant_id).cloned();
        let grant = found.context("Grant not found")?;
        for other in state.issued_grants.iter_mut().filter(|g| g.same_code(&grant)) {
            other.revoked = true;
        }
    }
    node.store.save().await
}

/// Reads a code without contacting anyone.
pub fn preview(text: &str) -> Result<CodePreview> {
    Ok(match read(text)? {
        Code::Friend(tickets) => CodePreview::Friend {
            lender_name: tickets[0].lender_name.clone(),
            tools: tickets.iter().map(tool_name).collect(),
            policy: GrantPolicy {
                // The code is good until its last tool ends.
                expires_at: tickets.iter().map(|t| t.policy.expires_at).reduce(|a, b| Some(a?.max(b?))).flatten(),
                ..tickets[0].policy.clone()
            },
        },
        Code::Squad(invite) => CodePreview::Squad {
            squad_name: invite.name,
            invited_by: invite.inviter_name,
            members: invite.members,
        },
    })
}

/// "Jonas's Claude Code" becomes "Claude Code".
fn tool_name(ticket: &GrantTicket) -> String {
    let owner = format!("{}'s ", ticket.lender_name);
    let name = &ticket.display_name;
    name.strip_prefix(&owner).unwrap_or(name).to_string()
}

pub async fn redeem(node: &TokenShareNode, text: &str, configure_t3: bool) -> Result<Redeemed> {
    match read(text)? {
        Code::Friend(tickets) => redeem_friend(node, tickets, configure_t3).await,
        Code::Squad(invite) => Ok(Redeemed::Squad { squad: squads::join(node, invite).await? }),
    }
}

async fn redeem_friend(
    node: &TokenShareNode,
    tickets: Vec<GrantTicket>,
    configure_t3: bool,
) -> Result<Redeemed> {
    if tickets[0].lender_node_id == node.node_id_string() {
        bail!("This is your own code. Send it to a friend instead.");
    }
    let port = node.store.inner.read().await.daemon_port;
    let shim = node.store.shim_path.get().filter(|_| configure_t3);
    let t3 = shim.zip(default_t3_settings_path());
    let asked = tickets.iter().map(|t| tokio::time::timeout(PEER_TIMEOUT, node.ping_grant_quota(t)));
    let answers = join_all(asked).await;

    let mut grants = Vec::new();
    for (ticket, answer) in tickets.into_iter().zip(answers) {
        // A friend whose computer is off still gets added, and shows up once they are back.
        let quota = answer.ok().and_then(Result::ok).unwrap_or_else(|| not_reached(&ticket));
        let t3_configured = t3.as_ref().is_some_and(|(shim, settings)| {
            let (id, name) = (&ticket.provider_instance_id, &ticket.display_name);
            upsert_t3_acp_provider(settings, id, name, shim, &ticket.grant_id, port).is_ok()
        });
        grants.push(BorrowedGrant { ticket, quota, t3_configured, added_at: Utc::now() });
    }
    let usage_connected = t3.is_some_and(|(_, settings)| {
        upsert_t3_usage_source(&settings, &format!("http://127.0.0.1:{port}/quotas")).is_ok()
    });
    {
        let mut state = node.store.inner.write().await;
        let known = |b: &BorrowedGrant| grants.iter().any(|g| g.ticket.grant_id == b.ticket.grant_id);
        state.borrowed_grants.retain(|b| !known(b));
        state.borrowed_grants.extend(grants.iter().cloned());
    }
    node.store.save().await?;
    if grants.iter().any(|g| g.quota.online) {
        let gossip = node.gossip_sync_with_ticket(&grants[0].ticket);
        let _ = tokio::time::timeout(PEER_TIMEOUT, gossip).await;
    }
    Ok(Redeemed::Friend { grants, usage_connected })
}

fn not_reached(ticket: &GrantTicket) -> BorrowedGrantQuotaState {
    BorrowedGrantQuotaState {
        grant_id: ticket.grant_id.clone(),
        provider_instance_id: ticket.provider_instance_id.clone(),
        display_name: ticket.display_name.clone(),
        policy_mode: ticket.policy.mode,
        used_percent: 0.0,
        lender_remaining_pct: None,
        lender_floor_pct: ticket.policy.lender_min_remaining_pct,
        resets_at: None,
        online: false,
        revoked: false,
        plan_share: ticket.policy.plan_share,
        expires_at: ticket.policy.expires_at,
    }
}
