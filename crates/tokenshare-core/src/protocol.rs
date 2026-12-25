use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::quotas::BorrowedGrantQuotaState;
use crate::scoreboard::UsageRecord;
use crate::squad::MemberRecord;

pub const ALPN_ACP: &[u8] = b"tokenshare/acp/1";
pub const ALPN_CONTROL: &[u8] = b"tokenshare/control/1";

/// Handshake sent by a borrower at the start of an Iroh ACP stream.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpStreamHello {
    pub grant_id: String,
    pub secret: String,
    pub session_id: String,
    pub borrower_peer_id: String,
    pub borrower_name: String,
}

/// Frames sent from Borrower -> Lender on an ACP stream (newline-delimited JSON).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum BorrowerToLenderFrame {
    /// Prepare/reset the lender's parallel worktree to this shadow-ref commit before a prompt.
    SyncBeforePrompt {
        shadow_ref: String,
        commit_oid: String,
        /// The project's shared Git remote, which both computers must be able to reach.
        git_remote_url: String,
        /// The tool's own id for the thread, once it has one. Each thread keeps its own copy.
        #[serde(default)]
        acp_session_id: Option<String>,
    },
    /// Raw ACP JSON-RPC message forwarded from T3 Code stdin.
    AcpJsonRpc {
        line: String,
        /// Where in the repository a session opens, when it isn't the top folder.
        #[serde(default)]
        subfolder: Option<String>,
    },
    /// Request lender to commit & push any worktree changes back to the shadow ref.
    SyncAfterPrompt {
        shadow_ref: String,
        #[serde(default)]
        acp_session_id: Option<String>,
    },
    /// Graceful session shutdown.
    Close,
}

/// Frames sent from Lender -> Borrower on an ACP stream (newline-delimited JSON).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum LenderToBorrowerFrame {
    Ready {
        session_id: String,
        quota: BorrowedGrantQuotaState,
    },
    SyncAck {
        ok: bool,
        new_commit_oid: Option<String>,
        error: Option<String>,
    },
    AcpJsonRpc {
        line: String,
    },
    QuotaUpdate {
        quota: BorrowedGrantQuotaState,
    },
    Denied {
        message: String,
        quota: BorrowedGrantQuotaState,
    },
    Error {
        message: String,
    },
}

/// Control & gossip RPCs exchanged between peers on `ALPN_CONTROL`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ControlRequest {
    PingQuota {
        grant_id: String,
        secret: String,
    },
    GossipSync {
        records: Vec<UsageRecord>,
    },
    /// Swaps what two members of a squad know about everyone in it, by peer id.
    SquadSync {
        squad_id: String,
        secret: String,
        members: BTreeMap<String, MemberRecord>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ControlResponse {
    Quota {
        quota: BorrowedGrantQuotaState,
    },
    GossipAck {
        records: Vec<UsageRecord>,
    },
    Squad {
        members: BTreeMap<String, MemberRecord>,
    },
    Error {
        message: String,
    },
}
