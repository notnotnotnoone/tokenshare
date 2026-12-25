use std::net::SocketAddr;
use std::sync::Arc;

use anyhow::Result;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, State};
use axum::response::IntoResponse;
use axum::routing::get;
use axum::{Json, Router};
use futures_util::{SinkExt, StreamExt};
use tokio::io::{AsyncBufReadExt, BufReader};
use tracing::{info, warn};
use uuid::Uuid;

use tokenshare_core::protocol::{AcpStreamHello, LenderToBorrowerFrame};
use tokenshare_core::quotas::{build_t3_quotas_payload, T3QuotasPayload};

use crate::p2p::TokenShareNode;

pub fn build_router(node: Arc<TokenShareNode>) -> Router {
    Router::new()
        .route("/health", get(health_handler))
        .route("/quotas", get(quotas_handler))
        .route("/ws/acp/:grant_id", get(acp_ws_handler))
        .with_state(node)
}

pub async fn serve_daemon(node: Arc<TokenShareNode>, port: u16) -> Result<()> {
    let app = build_router(node);
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    info!("TokenShare local daemon listening on http://{}", addr);
    let listener = tokio::net::TcpListener::bind(addr).await?;
    axum::serve(listener, app).await?;
    Ok(())
}

async fn health_handler(State(node): State<Arc<TokenShareNode>>) -> Json<serde_json::Value> {
    Json(serde_json::json!({
        "ok": true,
        "nodeId": node.node_id_string(),
    }))
}

async fn quotas_handler(State(node): State<Arc<TokenShareNode>>) -> Json<T3QuotasPayload> {
    let guard = node.store.inner.read().await;
    let states: Vec<_> = guard
        .borrowed_grants
        .iter()
        .map(|b| b.quota.clone())
        .collect();
    Json(build_t3_quotas_payload(&states))
}

async fn acp_ws_handler(
    Path(grant_id): Path<String>,
    ws: WebSocketUpgrade,
    State(node): State<Arc<TokenShareNode>>,
) -> impl IntoResponse {
    ws.on_upgrade(move |socket| handle_acp_ws(socket, node, grant_id))
}

async fn handle_acp_ws(socket: WebSocket, node: Arc<TokenShareNode>, grant_id: String) {
    let (mut ws_tx, mut ws_rx) = socket.split();

    let (ticket, borrower_name) = {
        let guard = node.store.inner.read().await;
        let found = guard
            .borrowed_grants
            .iter()
            .find(|b| b.ticket.grant_id == grant_id)
            .map(|b| b.ticket.clone());
        (found, guard.display_name.clone())
    };

    let Some(ticket) = ticket else {
        let err = serde_json::to_string(&LenderToBorrowerFrame::Error {
            message: "This plan was removed from TokenShare. Ask your friend for a new code.".into(),
        })
        .unwrap_or_default();
        let _ = ws_tx.send(Message::Text(err)).await;
        return;
    };

    let (mut iroh_send, iroh_recv) = match node.connect_acp_stream(&ticket).await {
        Ok(streams) => streams,
        Err(e) => {
            warn!("could not reach {}: {e:#}", ticket.lender_name);
            let err = serde_json::to_string(&LenderToBorrowerFrame::Error {
                message: format!(
                    "Can't reach {name}'s computer. {name} needs to have it on, with TokenShare running.",
                    name = ticket.lender_name
                ),
            })
            .unwrap_or_default();
            let _ = ws_tx.send(Message::Text(err)).await;
            return;
        }
    };

    let hello = AcpStreamHello {
        grant_id: ticket.grant_id.clone(),
        secret: ticket.secret.clone(),
        session_id: format!("sess-{}", &Uuid::new_v4().simple().to_string()[..12]),
        borrower_peer_id: node.node_id_string(),
        borrower_name,
    };
    if let Ok(mut hello_line) = serde_json::to_string(&hello) {
        hello_line.push('\n');
        if iroh_send.write_all(hello_line.as_bytes()).await.is_err() {
            return;
        }
    }

    // `next_line` keeps a half-received line when the other branch wins. `read_line` loses it.
    let mut iroh_lines = BufReader::new(iroh_recv).lines();

    loop {
        tokio::select! {
            ws_msg = ws_rx.next() => {
                match ws_msg {
                    Some(Ok(Message::Text(txt))) => {
                        let mut payload = txt;
                        if !payload.ends_with('\n') {
                            payload.push('\n');
                        }
                        if iroh_send.write_all(payload.as_bytes()).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Err(e)) => {
                        warn!("local shim WS read error: {e}");
                        break;
                    }
                    _ => {}
                }
            }
            read_res = iroh_lines.next_line() => {
                match read_res {
                    Ok(None) => break,
                    Ok(Some(line)) => {
                        let trimmed = line.trim().to_string();
                        // Update local cached quota bar whenever lender pushes an update.
                        if let Ok(LenderToBorrowerFrame::QuotaUpdate { ref quota } | LenderToBorrowerFrame::Ready { ref quota, .. } | LenderToBorrowerFrame::Denied { ref quota, .. }) = serde_json::from_str::<LenderToBorrowerFrame>(&trimmed) {
                            let mut guard = node.store.inner.write().await;
                            if let Some(bg) = guard.borrowed_grants.iter_mut().find(|b| b.ticket.grant_id == grant_id) {
                                bg.quota = quota.clone();
                            }
                        }
                        if ws_tx.send(Message::Text(trimmed)).await.is_err() {
                            break;
                        }
                    }
                    Err(e) => {
                        warn!("iroh ACP stream read error: {e}");
                        break;
                    }
                }
            }
        }
    }

    let _ = iroh_send.finish();
    let _ = node.gossip_sync_with_ticket(&ticket).await;
}
