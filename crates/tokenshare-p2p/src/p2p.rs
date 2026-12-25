use std::net::SocketAddr;
use std::str::FromStr;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{bail, Context, Result};
use chrono::Utc;
use futures_util::future::join_all;
use iroh::{Endpoint, NodeAddr, NodeId, RelayMode, RelayUrl, SecretKey};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
use tracing::warn;

use tokenshare_core::git_sync;
use tokenshare_core::grant::{evaluate_grant, DenyReason, Grant, GrantDecision};
use tokenshare_core::protocol::{
    AcpStreamHello, ControlRequest, ControlResponse, LenderToBorrowerFrame, ALPN_ACP, ALPN_CONTROL,
};
use tokenshare_core::provider_quota::QuotaWindow;
use tokenshare_core::quotas::BorrowedGrantQuotaState;
use tokenshare_core::squad::short_name;
use tokenshare_core::ticket::GrantTicket;

use crate::lender::LenderSession;
use crate::squads;
use crate::state::{ActiveSessionInfo, AppStore, PersistedState};

/// How long to wait for another computer before treating it as off.
pub(crate) const PEER_TIMEOUT: Duration = Duration::from_secs(8);
/// The most one message about quotas, squads or the ledger may be.
const MAX_CONTROL: u64 = 16 * 1024 * 1024;
const MAX_HELLO: u64 = 64 * 1024;

/// Iroh P2P node handling both Lender (incoming ACP & control streams) and Borrower (outbound calls).
#[derive(Clone)]
pub struct TokenShareNode {
    pub endpoint: Endpoint,
    pub store: AppStore,
}

impl TokenShareNode {
    pub async fn bind(store: AppStore) -> Result<Self> {
        let saved = store.identity()?;
        let mut builder = Endpoint::builder()
            .alpns(vec![ALPN_ACP.to_vec(), ALPN_CONTROL.to_vec()])
            .relay_mode(RelayMode::Default);
        if let Some(key) = &saved {
            builder = builder.secret_key(SecretKey::from_bytes(key));
        }
        let endpoint = builder.bind().await.context("bind iroh P2P endpoint")?;
        if saved.is_none() {
            store
                .save_identity(&endpoint.secret_key().to_bytes())
                .context("save this computer's identity")?;
        }

        // Copies of friends' projects from a session that was cut short.
        let _ = std::fs::remove_dir_all(store.data_dir.join("worktrees"));

        let node = Self { endpoint, store };
        node.spawn_accept_loop();
        Ok(node)
    }

    pub fn node_id_string(&self) -> String {
        self.endpoint.node_id().to_string()
    }

    /// Where other computers can reach this one: its relay and its direct addresses.
    pub async fn contact(&self) -> Result<(Option<String>, Vec<String>)> {
        let addr = self.endpoint.node_addr().await?;
        let direct = addr.direct_addresses.into_iter().map(|a| a.to_string()).collect();
        Ok((addr.relay_url.map(|u| u.to_string()), direct))
    }

    pub async fn create_ticket_for_grant(&self, grant: &Grant) -> Result<GrantTicket> {
        let (lender_relay_url, lender_direct_addrs) = self.contact().await?;
        Ok(GrantTicket {
            version: 1,
            grant_id: grant.id.clone(),
            provider_instance_id: grant.provider_instance_id.clone(),
            display_name: grant.label.clone(),
            lender_name: grant.lender_name.clone(),
            lender_node_id: self.node_id_string(),
            lender_relay_url,
            lender_direct_addrs,
            secret: grant.secret.clone(),
            policy: grant.policy.clone(),
        })
    }

    fn spawn_accept_loop(&self) {
        let node = self.clone();
        tokio::spawn(async move {
            while let Some(incoming) = node.endpoint.accept().await {
                let node_clone = node.clone();
                tokio::spawn(async move {
                    if let Err(err) = node_clone.handle_incoming(incoming).await {
                        warn!("incoming iroh connection error: {err:#}");
                    }
                });
            }
        });
    }

    async fn handle_incoming(&self, incoming: iroh::endpoint::Incoming) -> Result<()> {
        let conn = incoming.await?;
        let alpn = conn.alpn().unwrap_or_default();
        if alpn == ALPN_ACP {
            self.handle_acp_connection(conn).await
        } else if alpn == ALPN_CONTROL {
            self.handle_control_connection(conn).await
        } else {
            bail!("unknown ALPN: {:?}", String::from_utf8_lossy(&alpn));
        }
    }

    async fn handle_control_connection(&self, conn: iroh::endpoint::Connection) -> Result<()> {
        let (mut send, recv) = conn.accept_bi().await?;
        let mut line = String::new();
        BufReader::new(recv.take(MAX_CONTROL)).read_line(&mut line).await?;
        let req: ControlRequest = serde_json::from_str(line.trim())?;

        let resp = match req {
            ControlRequest::PingQuota { grant_id, secret } => {
                let guard = self.store.inner.read().await;
                if let Some(grant) = guard
                    .issued_grants
                    .iter()
                    .find(|g| g.id == grant_id && g.secret == secret)
                {
                    let (_, quota) = judge_grant(&self.store, &guard, grant);
                    ControlResponse::Quota { quota }
                } else {
                    ControlResponse::Error {
                        message: "invalid grant or secret".into(),
                    }
                }
            }
            ControlRequest::GossipSync { records } => {
                let mut guard = self.store.inner.write().await;
                let added = guard.ledger.merge(records);
                let all = guard.ledger.all_records();
                drop(guard);
                if added > 0 {
                    let _ = self.store.save().await;
                }
                ControlResponse::GossipAck { records: all }
            }
            ControlRequest::SquadSync { squad_id, secret, members } => {
                let from = conn.remote_node_id()?.to_string();
                match squads::answer(self, &from, &squad_id, &secret, members).await {
                    Some(members) => ControlResponse::Squad { members },
                    None => ControlResponse::Error {
                        message: "not in that squad".into(),
                    },
                }
            }
        };

        let mut out = serde_json::to_string(&resp)?;
        out.push('\n');
        send.write_all(out.as_bytes()).await?;
        send.finish()?;
        let _ = send.stopped().await;
        Ok(())
    }

    async fn handle_acp_connection(&self, conn: iroh::endpoint::Connection) -> Result<()> {
        let (mut send, recv) = conn.accept_bi().await?;
        let mut reader = BufReader::new(recv);

        // 1. Read hello handshake.
        let mut hello_line = String::new();
        (&mut reader).take(MAX_HELLO).read_line(&mut hello_line).await?;
        let hello: AcpStreamHello = serde_json::from_str(hello_line.trim())?;
        // It becomes a folder name here, so it must not be able to point anywhere else.
        if !git_sync::is_valid_session_id(&hello.session_id) {
            bail!("invalid session id");
        }

        // 2. Validate grant, policy, and find local provider.
        let (grant, provider, quota_state, decision) = {
            let guard = self.store.inner.read().await;
            let Some(grant) = guard
                .issued_grants
                .iter()
                .find(|g| g.id == hello.grant_id && g.secret == hello.secret)
                .cloned()
            else {
                write_lender_frame(
                    &mut send,
                    &LenderToBorrowerFrame::Error {
                        message: "Unauthorized grant or secret".into(),
                    },
                )
                .await?;
                return Ok(());
            };
            let (decision, quota_state) = judge_grant(&self.store, &guard, &grant);
            let provider = guard
                .local_providers
                .iter()
                .find(|p| p.id == grant.local_provider_id && p.enabled)
                .cloned();
            (grant, provider, quota_state, decision)
        };

        if let GrantDecision::Denied { reason, .. } = decision {
            write_lender_frame(
                &mut send,
                &LenderToBorrowerFrame::Denied {
                    message: format_deny_reason(&reason),
                    quota: quota_state,
                },
            )
            .await?;
            return Ok(());
        }

        let Some(provider) = provider else {
            write_lender_frame(
                &mut send,
                &LenderToBorrowerFrame::Error {
                    message: format!(
                        "Lender's local provider '{}' is disabled or missing",
                        grant.local_provider_id
                    ),
                },
            )
            .await?;
            return Ok(());
        };

        // 3. Register the session, and always clear it again however it ends.
        let session_id = hello.session_id.clone();
        self.store.active_sessions.write().await.push(ActiveSessionInfo {
            session_id: session_id.clone(),
            grant_id: grant.id.clone(),
            borrower_name: short_name(&hello.borrower_name),
            borrower_peer_id: conn.remote_node_id()?.to_string(),
            provider_label: provider.display_name.clone(),
            started_at: Utc::now(),
        });
        self.tell_squad(&grant);
        let result = LenderSession::new(self, &hello, &grant, &provider)
            .run(&mut send, reader, quota_state)
            .await;
        self.store
            .active_sessions
            .write()
            .await
            .retain(|s| s.session_id != session_id);
        self.tell_squad(&grant);

        let _ = send.finish();
        let _ = send.stopped().await;
        result
    }

    /// Lets a squad know that someone started or stopped using this computer's share.
    fn tell_squad(&self, grant: &Grant) {
        if let Some(id) = grant.squad_id.clone() {
            let node = self.clone();
            tokio::spawn(async move { squads::sync(&node, &id).await });
        }
    }

    /// Sends one question to another computer and waits for the answer.
    pub(crate) async fn ask(&self, addr: NodeAddr, request: &ControlRequest) -> Result<ControlResponse> {
        let conn = self.endpoint.connect(addr, ALPN_CONTROL).await?;
        let (mut send, recv) = conn.open_bi().await?;
        let mut line = serde_json::to_string(request)?;
        line.push('\n');
        send.write_all(line.as_bytes()).await?;
        send.finish()?;

        let mut answer = String::new();
        BufReader::new(recv.take(MAX_CONTROL)).read_line(&mut answer).await?;
        match serde_json::from_str(answer.trim())? {
            ControlResponse::Error { message } => bail!("the other computer said: {message}"),
            answer => Ok(answer),
        }
    }

    /// Connects to a lender peer and polls live grant quota state.
    pub async fn ping_grant_quota(&self, ticket: &GrantTicket) -> Result<BorrowedGrantQuotaState> {
        let request = ControlRequest::PingQuota {
            grant_id: ticket.grant_id.clone(),
            secret: ticket.secret.clone(),
        };
        match self.ask(ticket_to_node_addr(ticket)?, &request).await? {
            ControlResponse::Quota { quota } => Ok(quota),
            _ => bail!("unexpected control response"),
        }
    }

    /// Exchanges CRDT scoreboard ledger records with a peer over Iroh.
    pub async fn gossip_sync_with_ticket(&self, ticket: &GrantTicket) -> Result<usize> {
        self.gossip_with(ticket_to_node_addr(ticket)?).await
    }

    pub(crate) async fn gossip_with(&self, addr: NodeAddr) -> Result<usize> {
        let records = self.store.inner.read().await.ledger.all_records();
        match self.ask(addr, &ControlRequest::GossipSync { records }).await? {
            ControlResponse::GossipAck { records } => {
                let added = self.store.inner.write().await.ledger.merge(records);
                if added > 0 {
                    let _ = self.store.save().await;
                }
                Ok(added)
            }
            _ => bail!("unexpected gossip response"),
        }
    }

    /// Brings borrowed tools, squads and the ledger up to date with everyone who can be reached.
    pub async fn sync_everyone(&self) {
        tokio::join!(self.sync_borrowed(), squads::sync_all(self));
    }

    async fn sync_borrowed(&self) {
        let tickets: Vec<GrantTicket> = {
            let guard = self.store.inner.read().await;
            guard.borrowed_grants.iter().map(|b| b.ticket.clone()).collect()
        };
        let mut lenders: Vec<&GrantTicket> = tickets.iter().collect();
        lenders.sort_by_key(|t| &t.lender_node_id);
        lenders.dedup_by_key(|t| &t.lender_node_id);
        let ledgers = lenders
            .into_iter()
            .map(|t| tokio::time::timeout(PEER_TIMEOUT, self.gossip_sync_with_ticket(t)));
        let quotas = tickets.iter().map(|ticket| async move {
            let answer = tokio::time::timeout(PEER_TIMEOUT, self.ping_grant_quota(ticket)).await;
            let mut guard = self.store.inner.write().await;
            let mut grants = guard.borrowed_grants.iter_mut();
            if let Some(bg) = grants.find(|b| b.ticket.grant_id == ticket.grant_id) {
                match answer {
                    Ok(Ok(quota)) => bg.quota = quota,
                    _ => bg.quota.online = false,
                }
            }
        });
        tokio::join!(join_all(quotas), join_all(ledgers));
    }

    /// Opens an outbound Iroh ACP stream to a lender for a borrowed grant.
    pub async fn connect_acp_stream(
        &self,
        ticket: &GrantTicket,
    ) -> Result<(iroh::endpoint::SendStream, iroh::endpoint::RecvStream)> {
        let addr = ticket_to_node_addr(ticket)?;
        let conn = self.endpoint.connect(addr, ALPN_ACP).await?;
        let (send, recv) = conn.open_bi().await?;
        Ok((send, recv))
    }
}

pub fn ticket_to_node_addr(ticket: &GrantTicket) -> Result<NodeAddr> {
    peer_addr(&ticket.lender_node_id, ticket.lender_relay_url.as_deref(), &ticket.lender_direct_addrs)
}

pub(crate) fn peer_addr(peer_id: &str, relay: Option<&str>, direct: &[String]) -> Result<NodeAddr> {
    let node_id = NodeId::from_str(peer_id).context("invalid lender node_id")?;
    let mut addr = NodeAddr::new(node_id);
    if let Some(relay) = relay {
        if let Ok(url) = RelayUrl::from_str(relay) {
            addr = addr.with_relay_url(url);
        }
    }
    let direct: Vec<SocketAddr> = direct
        .iter()
        .filter_map(|s| s.parse().ok())
        .collect();
    if !direct.is_empty() {
        addr = addr.with_direct_addresses(direct);
    }
    Ok(addr)
}

/// Whether a friend may start a turn now, and what to tell them about what is left.
pub fn judge_grant(
    store: &AppStore,
    state: &PersistedState,
    grant: &Grant,
) -> (GrantDecision, BorrowedGrantQuotaState) {
    let whole = grant.with_code_usage(&state.issued_grants, Utc::now());
    let remaining = store.lender_remaining(state, &grant.local_provider_id);
    let reading = store.quota_reading(&grant.local_provider_id);
    let share = grant.policy.plan_share;
    let window = share.and_then(|s| reading.as_ref()?.window(s.window));
    let (decision, mut quota) = judge(&whole, state.lending_enabled, remaining, window);
    // A weekly share is no use while the 5-hour limit is used up, and the other way round.
    let empty = reading.as_ref().and_then(|r| r.empty_until(Utc::now()));
    match (&decision, empty) {
        (GrantDecision::Allowed { .. }, Some(back_at)) => {
            quota.used_percent = 100.0;
            quota.resets_at = back_at;
            let reason = DenyReason::PlanEmpty;
            (GrantDecision::Denied { reason, effective_used_percent: 100.0 }, quota)
        }
        _ => (decision, quota),
    }
}

fn judge(
    grant: &Grant,
    lending_enabled: bool,
    lender_remaining_pct: Option<f64>,
    plan_window: Option<&QuotaWindow>,
) -> (GrantDecision, BorrowedGrantQuotaState) {
    let now = Utc::now();
    let decision = evaluate_grant(grant, lending_enabled, lender_remaining_pct, plan_window, now);
    let used_percent = match decision {
        GrantDecision::Allowed {
            effective_used_percent,
        }
        | GrantDecision::Denied {
            effective_used_percent,
            ..
        } => effective_used_percent,
    };
    let resets_at = if grant.policy.plan_share.is_some() {
        let read = plan_window.and_then(|w| w.resets_at);
        read.or(grant.usage.plan_resets_at).filter(|at| *at > now)
    } else {
        grant.resets_at()
    };
    let quota = BorrowedGrantQuotaState {
        grant_id: grant.id.clone(),
        provider_instance_id: grant.provider_instance_id.clone(),
        display_name: grant.label.clone(),
        policy_mode: grant.policy.mode,
        used_percent,
        lender_remaining_pct,
        lender_floor_pct: grant.policy.lender_min_remaining_pct,
        resets_at,
        online: lending_enabled,
        revoked: grant.revoked,
        plan_share: grant.policy.plan_share,
        expires_at: grant.policy.expires_at,
    };
    (decision, quota)
}

pub(crate) fn format_deny_reason(reason: &DenyReason) -> String {
    match reason {
        DenyReason::LendingPaused => "Your friend has paused sharing. Try again later.".into(),
        DenyReason::GrantRevoked => "Your friend has stopped sharing this with you.".into(),
        DenyReason::Expired => "This code has expired. Ask your friend for a new one.".into(),
        DenyReason::PlanShareUsed { share } => format!(
            "You've used your {}% of your friend's {} limit. It refills when that limit resets.",
            share.percent,
            share.window.name()
        ),
        DenyReason::PlanUsedUp { window } => format!(
            "Your friend's own {} limit is used up. It works again when that limit resets.",
            window.name()
        ),
        DenyReason::PlanEmpty => {
            "Your friend's own plan is used up for now. It works again when their limit resets.".into()
        }
        DenyReason::PlanUnreadable => {
            "Your friend's TokenShare can't read how much of their plan is left, so it can't share it right now.".into()
        }
        DenyReason::CostBudgetExceeded {
            used_usd,
            limit_usd,
        } => format!(
            "You've used what your friend shared (${:.2} of ${:.2}).",
            used_usd, limit_usd
        ),
        DenyReason::TokenBudgetExceeded {
            used_tokens,
            limit_tokens,
        } => format!(
            "You've used what your friend shared ({} of {} tokens).",
            used_tokens, limit_tokens
        ),
        DenyReason::LenderSafetyFloorReached {
            remaining_pct,
            floor_pct,
        } => format!(
            "Your friend's plan is down to {:.0}% and they stop sharing at {:.0}%.",
            remaining_pct, floor_pct
        ),
    }
}

pub(crate) async fn write_lender_frame(
    send: &mut iroh::endpoint::SendStream,
    frame: &LenderToBorrowerFrame,
) -> Result<()> {
    let mut s = serde_json::to_string(frame)?;
    s.push('\n');
    send.write_all(s.as_bytes()).await?;
    Ok(())
}

/// Starts a background heartbeat that refreshes borrowed grant quotas & gossips scoreboard updates.
pub fn spawn_background_sync(node: Arc<TokenShareNode>) {
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(20));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            interval.tick().await;
            node.sync_everyone().await;
        }
    });
}
