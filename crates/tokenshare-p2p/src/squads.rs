//! Squads on this computer: keeping them in step with the other members, putting plans in their
//! pools, and finding someone's share to run on.

use std::collections::BTreeMap;

use anyhow::{bail, Context, Result};
use chrono::{DateTime, Duration, Utc};
use futures_util::future::join_all;
use serde::{Deserialize, Serialize};
use tracing::{debug, warn};

use tokenshare_core::grant::{DenyReason, Ends, Grant, GrantDecision, GrantPolicy, PlanShare};
use tokenshare_core::protocol::{ControlRequest, ControlResponse};
use tokenshare_core::quotas::PoolAccount;
use tokenshare_core::squad::{MemberRecord, PoolUser, ShareStop, SharedSlice, Squad, SquadInvite};
use tokenshare_core::t3_config::{
    default_t3_settings_path, remove_t3_acp_provider, upsert_t3_acp_provider, upsert_t3_usage_source,
};
use tokenshare_core::ticket::GrantTicket;

use crate::p2p::{judge_grant, peer_addr, TokenShareNode, PEER_TIMEOUT};
use crate::state::{ActiveSessionInfo, AppStore, PersistedState};

const TEN_YEARS: u64 = 10 * 365 * 24 * 3600;
const GONE: &str = "That squad no longer exists here.";

/* What the window shows */

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SquadView {
    pub id: String,
    pub name: String,
    pub members: Vec<MemberView>,
    pub tools: Vec<PoolTool>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MemberView {
    pub peer_id: String,
    pub name: String,
    pub online: bool,
    pub shares: Vec<PoolShare>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PoolShare {
    pub grant_id: String,
    pub tool: String,
    pub plan_share: Option<PlanShare>,
    pub max_cost_usd: Option<f64>,
    pub expires_at: Option<DateTime<Utc>>,
    pub used_percent: f64,
    pub owner_used_percent: f64,
    pub stopped: Option<ShareStop>,
    pub users: Vec<PoolUser>,
    pub resets_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PoolTool {
    pub tool: String,
    pub t3_configured: bool,
    /// The share your next session runs on, as far as this computer knows.
    pub next_grant_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContributeInput {
    pub squad_id: String,
    pub local_provider_id: String,
    pub plan_share: Option<PlanShare>,
    pub usd: Option<f64>,
    pub ends: Ends,
}

pub fn views(node: &TokenShareNode, state: &PersistedState, active: &[ActiveSessionInfo]) -> Vec<SquadView> {
    state.squads.iter().map(|squad| view(node, state, active, squad)).collect()
}

fn view(
    node: &TokenShareNode,
    state: &PersistedState,
    active: &[ActiveSessionInfo],
    squad: &Squad,
) -> SquadView {
    let (me, now) = (node.node_id_string(), Utc::now());
    let show = |s: SharedSlice| PoolShare {
        grant_id: s.grant_id,
        tool: s.tool,
        plan_share: s.plan_share,
        max_cost_usd: s.max_cost_usd,
        expires_at: s.expires_at,
        used_percent: s.used_percent,
        owner_used_percent: s.owner_used_percent,
        stopped: s.stopped,
        users: s.users,
        resets_at: s.resets_at,
    };
    let own = own_shares(&node.store, state, active, &squad.id);
    let mut members = vec![MemberView {
        peer_id: me.clone(),
        name: state.display_name.clone(),
        online: true,
        shares: own.iter().cloned().map(show).collect(),
    }];
    members.extend(squad.present().filter(|(peer, _)| **peer != me).map(|(peer, m)| MemberView {
        peer_id: peer.clone(),
        name: m.name.clone(),
        online: node.store.is_reached(peer),
        shares: m.shares.iter().filter(|s| !s.expired(now)).cloned().map(show).collect(),
    }));

    let added: Vec<String> = squad.t3_tools.iter().map(|t| squad.pool_id(t)).collect();
    let mut tools = BTreeMap::new();
    let offered = squad.offered_tools(&me, now).into_iter().chain(own.into_iter().map(|s| s.tool));
    for tool in offered.chain(squad.t3_tools.iter().cloned()) {
        let id = squad.pool_id(&tool);
        let t3_configured = added.contains(&id);
        let next_grant_id = next_share(node, squad, &id, now).map(|(_, s)| s.grant_id.clone());
        tools.entry(id).or_insert(PoolTool { tool, t3_configured, next_grant_id });
    }
    SquadView {
        id: squad.id.clone(),
        name: squad.name.clone(),
        members,
        tools: tools.into_values().collect(),
    }
}

/* Being in a squad */

pub async fn create(node: &TokenShareNode, name: &str) -> Result<SquadView> {
    let squad = Squad::new(name);
    if squad.name.is_empty() {
        bail!("Give the squad a name.");
    }
    let id = squad.id.clone();
    node.store.inner.write().await.squads.push(squad);
    refresh_own(node).await;
    node.store.save().await?;
    view_of(node, &id).await
}

async fn view_of(node: &TokenShareNode, squad_id: &str) -> Result<SquadView> {
    let active = node.store.active_sessions.read().await.clone();
    let state = node.store.inner.read().await;
    let squad = state.squads.iter().find(|s| s.id == squad_id).context(GONE)?;
    Ok(view(node, &state, &active, squad))
}

pub async fn invite_code(node: &TokenShareNode, squad_id: &str) -> Result<String> {
    let (relay_url, direct_addrs) = node.contact().await?;
    let state = node.store.inner.read().await;
    let squad = state.squads.iter().find(|s| s.id == squad_id).context(GONE)?;
    SquadInvite {
        version: 1,
        squad_id: squad.id.clone(),
        name: squad.name.clone(),
        secret: squad.secret.clone(),
        members: squad.present().count(),
        inviter_id: node.node_id_string(),
        inviter_name: state.display_name.clone(),
        relay_url,
        direct_addrs,
    }
    .encode()
}

/// Joins with a code. Works while the inviter is away: they hear about it once they are back.
pub async fn join(node: &TokenShareNode, invite: SquadInvite) -> Result<SquadView> {
    let id = invite.squad_id.clone();
    let mine = invite.inviter_id == node.node_id_string();
    {
        let mut state = node.store.inner.write().await;
        match (state.squads.iter().any(|s| s.id == id), mine) {
            (true, true) => bail!("This is your own squad's code. Send it to a friend instead."),
            (false, true) => bail!("You made this code before you left. Ask someone in the squad for a new one."),
            (true, false) => {}
            (false, false) => state.squads.push(invite.into_squad()),
        }
    }
    node.store.save().await?;
    sync(node, &id).await;
    view_of(node, &id).await
}

pub async fn leave(node: &TokenShareNode, squad_id: &str) -> Result<()> {
    let me = node.node_id_string();
    let squad = {
        let mut guard = node.store.inner.write().await;
        let state = &mut *guard;
        let at = state.squads.iter().position(|s| s.id == squad_id).context(GONE)?;
        for grant in &mut state.issued_grants {
            if grant.squad_id.as_deref() == Some(squad_id) {
                grant.revoked = true;
            }
        }
        let mut squad = state.squads.remove(at);
        let gone = MemberRecord {
            left: true,
            shares: Vec::new(),
            ..squad.members.get(&me).cloned().unwrap_or_default()
        };
        squad.update_own(&me, gone, Utc::now());
        squad
    };
    node.store.save().await?;
    if let (Some(_), Some(settings)) = (node.store.shim_path.get(), default_t3_settings_path()) {
        for tool in &squad.t3_tools {
            if let Err(e) = remove_t3_acp_provider(&settings, &squad.pool_id(tool)) {
                warn!("could not take {tool} out of T3 Code: {e:#}");
            }
        }
    }
    // Goodbyes carry on in the background when somebody is slow to answer.
    let node = node.clone();
    let goodbye = tokio::spawn(async move {
        join_all(others(&squad, &me).into_iter().map(|(peer, m)| exchange(&node, &squad, peer, m))).await;
    });
    let _ = tokio::time::timeout(std::time::Duration::from_secs(3), goodbye).await;
    Ok(())
}

/* The pool */

/// Puts more of one tool's plan in the pool.
pub async fn contribute(node: &TokenShareNode, input: ContributeInput) -> Result<()> {
    let now = Utc::now();
    {
        let mut guard = node.store.inner.write().await;
        let state = &mut *guard;
        let squad = state.squads.iter().find(|s| s.id == input.squad_id).context(GONE)?;
        let provider = state
            .local_providers
            .iter()
            .find(|p| p.id == input.local_provider_id && p.enabled)
            .with_context(|| format!("Local provider '{}' not found", input.local_provider_id))?;
        let mut policy = match (input.plan_share, input.usd) {
            (Some(share), None) => {
                checked_window(&node.store, &provider.id, &provider.display_name, share)?;
                GrantPolicy { plan_share: Some(share), ..Default::default() }
            }
            (None, Some(usd)) if usd.is_finite() && usd > 0.0 => {
                // Dollars have no plan limit to refill with, so open-ended ones refill weekly.
                let week = Duration::days(7).num_seconds() as u64;
                let window_secs = (input.ends == Ends::Never).then_some(week);
                GrantPolicy { max_cost_usd: Some(usd), window_secs, ..Default::default() }
            }
            (None, Some(_)) => bail!("Enter a dollar amount above zero."),
            _ => bail!("Pick a percentage or a dollar amount."),
        };
        policy.expires_at = ends_at(&node.store, &provider.id, &provider.display_name, input.ends, now)?;

        let window = |p: &GrantPolicy| p.plan_share.map(|s| s.window);
        let own_window = window(&policy);
        let same_kind = |g: &&Grant| {
            g.is_live(now)
                && g.squad_id.as_deref() == Some(&input.squad_id)
                && g.local_provider_id == input.local_provider_id
                && window(&g.policy) == own_window
        };
        if let Some(share) = &mut policy.plan_share {
            let given = state.issued_grants.iter().filter(same_kind).filter_map(|g| g.policy.plan_share);
            let free = 100.0 - given.map(|s| s.percent).sum::<f64>();
            if free <= 0.0 {
                bail!("All of that limit is in the pool already.");
            }
            share.percent = share.percent.min(free);
        }
        // Only parts that end together become one, so adding a little for two hours never cuts
        // short what was already there.
        let together = |g: &Grant| match (g.policy.expires_at, policy.expires_at) {
            (None, None) => true,
            (Some(a), Some(b)) => (a - b).abs() < Duration::minutes(10),
            _ => false,
        };
        if let Some(grant) = state.issued_grants.iter_mut().find(|g| same_kind(&&**g) && together(g)) {
            if let (Some(had), Some(more)) = (&mut grant.policy.plan_share, policy.plan_share) {
                had.percent += more.percent;
            }
            if let (Some(had), Some(more)) = (&mut grant.policy.max_cost_usd, policy.max_cost_usd) {
                *had += more;
            }
            grant.policy.expires_at = policy.expires_at;
        } else {
            let mut grant = Grant::new(
                state.display_name.clone(),
                squad.name.clone(),
                provider.display_name.clone(),
                provider.id.clone(),
                policy,
            );
            grant.squad_id = Some(input.squad_id.clone());
            state.issued_grants.push(grant);
        }
    }
    publish(node, &input.squad_id).await
}

/// Checks that a percentage of a plan limit can be shared.
pub(crate) fn checked_window(
    store: &AppStore,
    provider_id: &str,
    tool: &str,
    share: PlanShare,
) -> Result<()> {
    if !(share.percent > 0.0 && share.percent <= 100.0) {
        bail!("Pick a percentage between 1 and 100.");
    }
    if store.quota_reading(provider_id).is_some_and(|r| r.window(share.window).is_some()) {
        return Ok(());
    }
    bail!(
        "TokenShare can't read {tool}'s {} limit, so it can't share a percentage of it. Share dollars instead.",
        share.window.name()
    )
}

/// Turns a choice of how long to share into a time. `None` is no end.
pub(crate) fn ends_at(
    store: &AppStore,
    provider_id: &str,
    tool: &str,
    ends: Ends,
    now: DateTime<Utc>,
) -> Result<Option<DateTime<Utc>>> {
    Ok(Some(match ends {
        Ends::Never => return Ok(None),
        Ends::After { secs: 0 } => bail!("Limits have to be above zero."),
        Ends::After { secs } => now + Duration::seconds(secs.min(TEN_YEARS) as i64),
        Ends::Reset { window } => {
            let reading = store.quota_reading(provider_id);
            let Some(limit) = reading.as_ref().and_then(|r| r.window(window)) else {
                bail!(
                    "TokenShare can't read when {tool}'s {} limit resets. Pick a length of time instead.",
                    window.name()
                );
            };
            // A limit that has just reset starts again with the next use, which is about now.
            limit.resets_at.filter(|at| *at > now).unwrap_or(now + window.length())
        }
    }))
}

pub async fn take_back(node: &TokenShareNode, squad_id: &str, grant_id: Option<&str>) -> Result<()> {
    for grant in &mut node.store.inner.write().await.issued_grants {
        if grant.squad_id.as_deref() == Some(squad_id) && grant_id.is_none_or(|id| id == grant.id) {
            grant.revoked = true;
        }
    }
    publish(node, squad_id).await
}

/// Saves what changed and tells the squad without waiting for everyone to answer.
async fn publish(node: &TokenShareNode, squad_id: &str) -> Result<()> {
    refresh_own(node).await;
    node.store.save().await?;
    let (node, id) = (node.clone(), squad_id.to_string());
    tokio::spawn(async move { sync(&node, &id).await });
    Ok(())
}

fn own_shares(
    store: &AppStore,
    state: &PersistedState,
    active: &[ActiveSessionInfo],
    squad_id: &str,
) -> Vec<SharedSlice> {
    let now = Utc::now();
    let mine = state.issued_grants.iter();
    mine.filter(|g| g.squad_id.as_deref() == Some(squad_id) && g.is_live(now))
        .filter_map(|g| {
            let provider = state.local_providers.iter().find(|p| p.id == g.local_provider_id && p.enabled)?;
            let (decision, quota) = judge_grant(store, state, g);
            let stopped = match decision {
                GrantDecision::Allowed { .. } => None,
                GrantDecision::Denied { reason, .. } => Some(match reason {
                    DenyReason::LendingPaused => ShareStop::Paused,
                    DenyReason::PlanUsedUp { .. } | DenyReason::PlanEmpty => ShareStop::PlanEmpty,
                    DenyReason::PlanUnreadable => ShareStop::Unreadable,
                    _ => ShareStop::Used,
                }),
            };
            let owner_used_percent = match stopped {
                None | Some(ShareStop::PlanEmpty) => (quota.used_percent - g.borrowed_percent(now)).max(0.0),
                _ => 0.0,
            };
            let running = active.iter().filter(|s| s.grant_id == g.id);
            Some(SharedSlice {
                grant_id: g.id.clone(),
                secret: g.secret.clone(),
                tool: provider.display_name.clone(),
                plan_share: g.policy.plan_share,
                max_cost_usd: g.policy.max_cost_usd,
                expires_at: g.policy.expires_at,
                used_percent: quota.used_percent,
                owner_used_percent,
                stopped,
                users: running
                    .map(|s| PoolUser {
                        peer_id: s.borrower_peer_id.clone(),
                        name: s.borrower_name.clone(),
                        since: s.started_at,
                    })
                    .collect(),
                resets_at: quota.resets_at,
            })
        })
        .collect()
}

/* Keeping members in step */

/// Writes down what this computer has to say in each squad now.
async fn refresh_own(node: &TokenShareNode) {
    if node.store.inner.read().await.squads.is_empty() {
        return;
    }
    let contact = tokio::time::timeout(PEER_TIMEOUT, node.contact()).await;
    let me = node.node_id_string();
    let active = node.store.active_sessions.read().await.clone();
    let mut guard = node.store.inner.write().await;
    let state = &mut *guard;
    let mut fresh = Vec::new();
    for squad in &state.squads {
        let mut own = squad.members.get(&me).cloned().unwrap_or_default();
        own.name = state.display_name.clone();
        own.left = false;
        own.shares = own_shares(&node.store, state, &active, &squad.id);
        if let Ok(Ok((relay_url, direct_addrs))) = &contact {
            own.relay_url.clone_from(relay_url);
            own.direct_addrs.clone_from(direct_addrs);
        }
        fresh.push(own);
    }
    for (squad, own) in state.squads.iter_mut().zip(fresh) {
        squad.update_own(&me, own, Utc::now());
    }
}

/// Answers another member. `None` when they don't have the squad's secret.
pub(crate) async fn answer(
    node: &TokenShareNode,
    from: &str,
    squad_id: &str,
    secret: &str,
    members: BTreeMap<String, MemberRecord>,
) -> Option<BTreeMap<String, MemberRecord>> {
    let known = |s: &&Squad| s.id == squad_id && s.secret == secret;
    node.store.inner.read().await.squads.iter().find(known)?;
    refresh_own(node).await;
    let (changed, members) = {
        let mut state = node.store.inner.write().await;
        let squad = state.squads.iter_mut().find(|s| known(&&**s))?;
        (squad.merge(&node.node_id_string(), members, Utc::now()), squad.members.clone())
    };
    node.store.set_reached(from, true);
    if changed {
        connect_pools(node).await;
        if let Err(e) = node.store.save().await {
            warn!("could not save the squad: {e:#}");
        }
    }
    Some(members)
}

fn others<'a>(squad: &'a Squad, me: &str) -> Vec<(&'a String, &'a MemberRecord)> {
    squad.present().filter(|(peer, _)| *peer != me).collect()
}

/// Swaps notes with one member, and the ledger with them too.
async fn exchange(node: &TokenShareNode, squad: &Squad, peer: &str, member: &MemberRecord) {
    let talk = async {
        let addr = peer_addr(peer, member.relay_url.as_deref(), &member.direct_addrs)?;
        let request = ControlRequest::SquadSync {
            squad_id: squad.id.clone(),
            secret: squad.secret.clone(),
            members: squad.members.clone(),
        };
        let ControlResponse::Squad { members } = node.ask(addr.clone(), &request).await? else {
            bail!("unexpected answer");
        };
        let me = node.node_id_string();
        let mut state = node.store.inner.write().await;
        if let Some(squad) = state.squads.iter_mut().find(|s| s.id == squad.id) {
            squad.merge(&me, members, Utc::now());
        }
        drop(state);
        anyhow::Ok(addr)
    };
    match tokio::time::timeout(PEER_TIMEOUT, talk).await {
        Ok(Ok(addr)) => {
            node.store.set_reached(peer, true);
            let _ = tokio::time::timeout(PEER_TIMEOUT, node.gossip_with(addr)).await;
        }
        Ok(Err(e)) => {
            debug!("squad member {peer}: {e:#}");
            node.store.set_reached(peer, false);
        }
        Err(_) => node.store.set_reached(peer, false),
    }
}

/// Swaps notes with every member of one squad who can be reached.
pub async fn sync(node: &TokenShareNode, squad_id: &str) {
    refresh_own(node).await;
    exchange_all(node, squad_id).await;
    settle(node).await;
}

pub(crate) async fn sync_all(node: &TokenShareNode) {
    let ids: Vec<String> = node.store.inner.read().await.squads.iter().map(|s| s.id.clone()).collect();
    if ids.is_empty() {
        return;
    }
    refresh_own(node).await;
    join_all(ids.iter().map(|id| exchange_all(node, id))).await;
    settle(node).await;
}

async fn exchange_all(node: &TokenShareNode, squad_id: &str) {
    let me = node.node_id_string();
    let find = |state: &PersistedState| state.squads.iter().find(|s| s.id == squad_id).cloned();
    let Some(before) = find(&*node.store.inner.read().await) else {
        return;
    };
    join_all(others(&before, &me).into_iter().map(|(peer, m)| exchange(node, &before, peer, m))).await;
    // Someone we only just heard about, usually right after joining.
    let Some(after) = find(&*node.store.inner.read().await) else {
        return;
    };
    let new = others(&after, &me).into_iter().filter(|(peer, _)| !before.members.contains_key(*peer));
    join_all(new.map(|(peer, m)| exchange(node, &after, peer, m))).await;
}

async fn settle(node: &TokenShareNode) {
    connect_pools(node).await;
    if let Err(e) = node.store.save().await {
        warn!("could not save the squad: {e:#}");
    }
}

/* Using a pool */

/// Adds each pool that has something from someone else in it to T3 Code. Tried again on every sync,
/// so it also works for someone who installs T3 Code later.
async fn connect_pools(node: &TokenShareNode) {
    let (Some(shim), Some(settings)) = (node.store.shim_path.get(), default_t3_settings_path()) else {
        return;
    };
    let (me, now) = (node.node_id_string(), Utc::now());
    let mut waiting = Vec::new();
    let port = {
        let state = node.store.inner.read().await;
        for squad in &state.squads {
            let added: Vec<String> = squad.t3_tools.iter().map(|t| squad.pool_id(t)).collect();
            for tool in squad.offered_tools(&me, now) {
                if !added.contains(&squad.pool_id(&tool)) {
                    waiting.push((squad.id.clone(), squad.pool_id(&tool), squad.name.clone(), tool));
                }
            }
        }
        state.daemon_port
    };
    for (squad_id, pool_id, squad_name, tool) in waiting {
        let label = format!("{tool} ({squad_name})");
        if let Err(e) = upsert_t3_acp_provider(&settings, &pool_id, &label, shim, &pool_id, port) {
            debug!("could not add {label} to T3 Code yet: {e:#}");
            continue;
        }
        let _ = upsert_t3_usage_source(&settings, &format!("http://127.0.0.1:{port}/quotas"));
        let mut state = node.store.inner.write().await;
        match state.squads.iter_mut().find(|s| s.id == squad_id) {
            Some(squad) if !squad.t3_tools.contains(&tool) => squad.t3_tools.push(tool),
            Some(_) => {}
            // Left the squad in the meantime.
            None => {
                let _ = remove_t3_acp_provider(&settings, &pool_id);
            }
        }
    }
}

/// What `pick_share` would most likely choose, without asking anyone.
fn next_share<'a>(
    node: &TokenShareNode,
    squad: &'a Squad,
    pool_id: &str,
    now: DateTime<Utc>,
) -> Option<(&'a MemberRecord, &'a SharedSlice)> {
    let last = squad.last_used.get(pool_id);
    let shares = squad.shares_for(&node.node_id_string(), pool_id, now).into_iter();
    shares
        .filter(|(peer, _, s)| node.store.is_reached(peer) && s.used_percent < 100.0)
        .map(|(_, m, s)| (m, s))
        .max_by(|(_, a), (_, b)| {
            let rank = |s: &SharedSlice| (Some(&s.grant_id) == last, s.left());
            rank(a).0.cmp(&rank(b).0).then(rank(a).1.total_cmp(&rank(b).1))
        })
}

/// Picks whose share a new session runs on. The last one used comes first while it still works,
/// because only that computer can open its threads again. `None` when there is no such pool.
pub async fn pick_share(node: &TokenShareNode, pool_id: &str) -> Option<Result<GrantTicket, String>> {
    let (me, now) = (node.node_id_string(), Utc::now());
    let (squad_id, squad_name, last, mut shares) = {
        let state = node.store.inner.read().await;
        let squad = state.squads.iter().find(|s| pool_id.starts_with(&format!("{}-", s.id)))?;
        let shares: Vec<_> = squad
            .shares_for(&me, pool_id, now)
            .into_iter()
            .map(|(peer, m, s)| (ticket(pool_id, peer, m, s), s.clone()))
            .collect();
        (squad.id.clone(), squad.name.clone(), squad.last_used.get(pool_id).cloned(), shares)
    };
    if shares.is_empty() {
        return Some(Err(format!("Nobody else in {squad_name} has put this in the pool right now.")));
    }

    let mut chosen = None;
    if let Some(at) = shares.iter().position(|(t, _)| Some(&t.grant_id) == last.as_ref()) {
        let (ticket, share) = shares.remove(at);
        if left_now(node, &ticket, share).await.is_some() {
            chosen = Some(ticket);
        }
    }
    if chosen.is_none() {
        let asked = shares.into_iter().map(|(ticket, share)| async move {
            let left = left_now(node, &ticket, share).await?;
            Some((ticket, left))
        });
        let usable = join_all(asked).await.into_iter().flatten();
        chosen = usable.max_by(|a, b| a.1.total_cmp(&b.1)).map(|(ticket, _)| ticket);
    }
    let Some(ticket) = chosen else {
        return Some(Err(format!(
            "Nobody in {squad_name} is online with anything left to share. Try again later."
        )));
    };
    if last.as_ref() != Some(&ticket.grant_id) {
        let mut state = node.store.inner.write().await;
        if let Some(squad) = state.squads.iter_mut().find(|s| s.id == squad_id) {
            squad.last_used.insert(pool_id.to_string(), ticket.grant_id.clone());
        }
        drop(state);
        let _ = node.store.save().await;
    }
    Some(Ok(ticket))
}

/// Asks a member how much of a share is left. `None` when it can't be used now.
async fn left_now(node: &TokenShareNode, ticket: &GrantTicket, share: SharedSlice) -> Option<f64> {
    let answer = tokio::time::timeout(PEER_TIMEOUT, node.ping_grant_quota(ticket)).await;
    let quota = answer.ok()?.ok()?;
    let usable = quota.online && !quota.revoked && quota.used_percent < 100.0;
    usable.then(|| SharedSlice { used_percent: quota.used_percent, ..share }.left())
}

fn ticket(pool_id: &str, peer: &str, member: &MemberRecord, share: &SharedSlice) -> GrantTicket {
    GrantTicket {
        version: 1,
        grant_id: share.grant_id.clone(),
        provider_instance_id: pool_id.to_string(),
        display_name: format!("{}'s {}", member.name, share.tool),
        lender_name: member.name.clone(),
        lender_node_id: peer.to_string(),
        lender_relay_url: member.relay_url.clone(),
        lender_direct_addrs: member.direct_addrs.clone(),
        secret: share.secret.clone(),
        policy: GrantPolicy {
            plan_share: share.plan_share,
            max_cost_usd: share.max_cost_usd,
            expires_at: share.expires_at,
            ..Default::default()
        },
    }
}

/// Every pool as one account for T3 Code's usage limits.
pub(crate) fn pool_accounts(node: &TokenShareNode, state: &PersistedState) -> Vec<PoolAccount> {
    let (me, now) = (node.node_id_string(), Utc::now());
    let mut accounts = Vec::new();
    for squad in &state.squads {
        for tool in &squad.t3_tools {
            let id = squad.pool_id(tool);
            let shares = squad.shares_for(&me, &id, now).into_iter();
            let used: Vec<f64> = shares
                .filter(|(peer, _, _)| node.store.is_reached(peer))
                .map(|(_, _, s)| s.used_percent)
                .collect();
            let next = next_share(node, squad, &id, now).map(|(m, _)| m.name.clone());
            accounts.push(PoolAccount {
                next,
                id,
                label: format!("{tool} ({})", squad.name),
                used_percent: if used.is_empty() { 100.0 } else { used.iter().sum::<f64>() / used.len() as f64 },
                anyone_online: !used.is_empty(),
            });
        }
    }
    accounts
}
