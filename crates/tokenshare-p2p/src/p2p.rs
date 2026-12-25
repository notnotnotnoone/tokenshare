use std::net::SocketAddr;
use std::str::FromStr;
use std::sync::Arc;

use anyhow::{bail, Context, Result};
use chrono::Utc;
use iroh::{Endpoint, NodeAddr, NodeId, RelayMode, RelayUrl, SecretKey};
use tokio::io::{AsyncBufReadExt, BufReader};
use tracing::warn;

use tokenshare_core::git_sync;
use tokenshare_core::grant::{evaluate_grant, DenyReason, Grant, GrantDecision};
use tokenshare_core::protocol::{
    AcpStreamHello, ControlRequest, ControlResponse, LenderToBorrowerFrame, ALPN_ACP, ALPN_CONTROL,
};
use tokenshare_core::quotas::BorrowedGrantQuotaState;
use tokenshare_core::ticket::GrantTicket;

use crate::lender::LenderSession;
use crate::state::{ActiveSessionInfo, AppStore};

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

    pub async fn create_ticket_for_grant(&self, grant: &Grant) -> Result<GrantTicket> {
        let addr = self.endpoint.node_addr().await?;
        let relay_url = addr.relay_url.map(|u| u.to_string());
        let direct_addrs = addr
            .direct_addresses
            .into_iter()
            .map(|a| a.to_string())
            .collect();

        Ok(GrantTicket {
            version: 1,
            grant_id: grant.id.clone(),
            provider_instance_id: grant.provider_instance_id.clone(),
            display_name: grant.label.clone(),
            lender_name: grant.lender_name.clone(),
            lender_node_id: addr.node_id.to_string(),
            lender_relay_url: relay_url,
            lender_direct_addrs: direct_addrs,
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
        let mut reader = BufReader::new(recv);
        let mut line = String::new();
        reader.read_line(&mut line).await?;
        let req: ControlRequest = serde_json::from_str(line.trim())?;

        let resp = match req {
            ControlRequest::PingQuota { grant_id, secret } => {
                let guard = self.store.inner.read().await;
                if let Some(grant) = guard
                    .issued_grants
                    .iter()
                    .find(|g| g.id == grant_id && g.secret == secret)
                {
                    let quota = build_quota_state_for_grant(
                        grant,
                        guard.lending_enabled,
                        self.store.lender_remaining(&guard, &grant.local_provider_id),
                    );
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
        reader.read_line(&mut hello_line).await?;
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
            let remaining = self.store.lender_remaining(&guard, &grant.local_provider_id);
            let quota_state = build_quota_state_for_grant(&grant, guard.lending_enabled, remaining);
            let decision = evaluate_grant(
                &grant,
                guard.lending_enabled,
                remaining,
                Utc::now(),
            );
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
            borrower_name: hello.borrower_name.clone(),
            provider_label: provider.display_name.clone(),
            started_at: Utc::now(),
        });
        let result = LenderSession::new(self, &hello, &grant, &provider)
            .run(&mut send, reader, quota_state)
            .await;
        self.store
            .active_sessions
            .write()
            .await
            .retain(|s| s.session_id != session_id);

        let _ = send.finish();
        let _ = send.stopped().await;
        result
    }

    /// Connects to a lender peer and polls live grant quota state.
    pub async fn ping_grant_quota(&self, ticket: &GrantTicket) -> Result<BorrowedGrantQuotaState> {
        let addr = ticket_to_node_addr(ticket)?;
        let conn = self.endpoint.connect(addr, ALPN_CONTROL).await?;
        let (mut send, recv) = conn.open_bi().await?;
        let req = ControlRequest::PingQuota {
            grant_id: ticket.grant_id.clone(),
            secret: ticket.secret.clone(),
        };
        let mut line = serde_json::to_string(&req)?;
        line.push('\n');
        send.write_all(line.as_bytes()).await?;
        send.finish()?;

        let mut reader = BufReader::new(recv);
        let mut resp_line = String::new();
        reader.read_line(&mut resp_line).await?;
        let resp: ControlResponse = serde_json::from_str(resp_line.trim())?;
        match resp {
            ControlResponse::Quota { quota } => Ok(quota),
            ControlResponse::Error { message } => bail!("lender error: {}", message),
            _ => bail!("unexpected control response"),
        }
    }

    /// Exchanges CRDT scoreboard ledger records with a peer over Iroh.
    pub async fn gossip_sync_with_ticket(&self, ticket: &GrantTicket) -> Result<usize> {
        let addr = ticket_to_node_addr(ticket)?;
        let conn = self.endpoint.connect(addr, ALPN_CONTROL).await?;
        let (mut send, recv) = conn.open_bi().await?;

        let local_records = {
            let guard = self.store.inner.read().await;
            guard.ledger.all_records()
        };
        let req = ControlRequest::GossipSync {
            records: local_records,
        };
        let mut line = serde_json::to_string(&req)?;
        line.push('\n');
        send.write_all(line.as_bytes()).await?;
        send.finish()?;

        let mut reader = BufReader::new(recv);
        let mut resp_line = String::new();
        reader.read_line(&mut resp_line).await?;
        let resp: ControlResponse = serde_json::from_str(resp_line.trim())?;
        match resp {
            ControlResponse::GossipAck { records } => {
                let mut guard = self.store.inner.write().await;
                let added = guard.ledger.merge(records);
                drop(guard);
                if added > 0 {
                    let _ = self.store.save().await;
                }
                Ok(added)
            }
            ControlResponse::Error { message } => bail!("gossip error: {}", message),
            _ => bail!("unexpected gossip response"),
        }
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
    let node_id = NodeId::from_str(&ticket.lender_node_id).context("invalid lender node_id")?;
    let mut addr = NodeAddr::new(node_id);
    if let Some(ref relay) = ticket.lender_relay_url {
        if let Ok(url) = RelayUrl::from_str(relay) {
            addr = addr.with_relay_url(url);
        }
    }
    let direct: Vec<SocketAddr> = ticket
        .lender_direct_addrs
        .iter()
        .filter_map(|s| s.parse().ok())
        .collect();
    if !direct.is_empty() {
        addr = addr.with_direct_addresses(direct);
    }
    Ok(addr)
}

pub fn build_quota_state_for_grant(
    grant: &Grant,
    lending_enabled: bool,
    lender_remaining_pct: Option<f64>,
) -> BorrowedGrantQuotaState {
    let decision = evaluate_grant(grant, lending_enabled, lender_remaining_pct, Utc::now());
    let used_percent = match decision {
        GrantDecision::Allowed {
            effective_used_percent,
        }
        | GrantDecision::Denied {
            effective_used_percent,
            ..
        } => effective_used_percent,
    };
    BorrowedGrantQuotaState {
        grant_id: grant.id.clone(),
        provider_instance_id: grant.provider_instance_id.clone(),
        display_name: grant.label.clone(),
        policy_mode: grant.policy.mode,
        used_percent,
        lender_remaining_pct,
        lender_floor_pct: grant.policy.lender_min_remaining_pct,
        resets_at: grant.resets_at(),
        online: lending_enabled,
        revoked: grant.revoked,
    }
}

pub(crate) fn format_deny_reason(reason: &DenyReason) -> String {
    match reason {
        DenyReason::LendingPaused => "Lender has paused quota sharing.".into(),
        DenyReason::GrantRevoked => "This grant has been revoked by the lender.".into(),
        DenyReason::CostBudgetExceeded {
            used_usd,
            limit_usd,
        } => format!(
            "Grant budget reached (${:.2} / ${:.2}).",
            used_usd, limit_usd
        ),
        DenyReason::TokenBudgetExceeded {
            used_tokens,
            limit_tokens,
        } => format!(
            "Grant token cap reached ({} / {} tokens).",
            used_tokens, limit_tokens
        ),
        DenyReason::LenderSafetyFloorReached {
            remaining_pct,
            floor_pct,
        } => format!(
            "Lender safety floor reached ({:.0}% remaining <= {:.0}% floor).",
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
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(20));
        loop {
            interval.tick().await;
            let tickets: Vec<GrantTicket> = {
                let guard = node.store.inner.read().await;
                guard
                    .borrowed_grants
                    .iter()
                    .map(|b| b.ticket.clone())
                    .collect()
            };
            for ticket in tickets {
                match node.ping_grant_quota(&ticket).await {
                    Ok(quota) => {
                        let mut guard = node.store.inner.write().await;
                        if let Some(bg) = guard
                            .borrowed_grants
                            .iter_mut()
                            .find(|b| b.ticket.grant_id == ticket.grant_id)
                        {
                            bg.quota = quota;
                        }
                    }
                    Err(_) => {
                        let mut guard = node.store.inner.write().await;
                        if let Some(bg) = guard
                            .borrowed_grants
                            .iter_mut()
                            .find(|b| b.ticket.grant_id == ticket.grant_id)
                        {
                            bg.quota.online = false;
                        }
                    }
                }
                let _ = node.gossip_sync_with_ticket(&ticket).await;
            }
        }
    });
}
