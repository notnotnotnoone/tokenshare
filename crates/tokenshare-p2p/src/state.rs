use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use anyhow::{Context, Result};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use tokio::sync::RwLock;

use tokenshare_core::grant::{Grant, LocalProvider, ProviderKind};
use tokenshare_core::provider_quota::QuotaReading;
use tokenshare_core::quotas::BorrowedGrantQuotaState;
use tokenshare_core::scoreboard::ScoreboardLedger;
use tokenshare_core::ticket::GrantTicket;

use crate::tools::{ToolChecks, CLAUDE_HELPER_COMMAND};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BorrowedGrant {
    pub ticket: GrantTicket,
    pub quota: BorrowedGrantQuotaState,
    pub t3_configured: bool,
    pub added_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveSessionInfo {
    pub session_id: String,
    pub grant_id: String,
    pub borrower_name: String,
    pub provider_label: String,
    pub started_at: DateTime<Utc>,
}

/// Who a thread belongs to and where its copy of the project goes. Tools look threads up by
/// folder, so a thread reopened later must get the same one.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedThread {
    pub grant_id: String,
    pub folder: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedState {
    pub display_name: String,
    pub lending_enabled: bool,
    pub daemon_port: u16,
    /// Remaining % (0..=100) the lender typed in, for tools whose limits can't be read.
    pub lender_remaining_pct: Option<f64>,
    pub local_providers: Vec<LocalProvider>,
    pub issued_grants: Vec<Grant>,
    pub borrowed_grants: Vec<BorrowedGrant>,
    pub ledger: ScoreboardLedger,
    /// How each local provider did the last time it was tested, by provider id.
    #[serde(default)]
    pub tool_checks: ToolChecks,
    /// Threads friends have opened, by the tool's own session id.
    #[serde(default)]
    pub shared_threads: HashMap<String, SharedThread>,
    /// Closing the window hides it instead of ending friends' access.
    #[serde(default)]
    pub keep_running: bool,
}

impl Default for PersistedState {
    fn default() -> Self {
        let user = std::env::var("USERNAME")
            .or_else(|_| std::env::var("USER"))
            .unwrap_or_else(|_| "Me".to_string());
        Self {
            display_name: user,
            lending_enabled: true,
            daemon_port: 4242,
            lender_remaining_pct: Some(100.0),
            local_providers: detect_default_providers(),
            issued_grants: Vec::new(),
            borrowed_grants: Vec::new(),
            ledger: ScoreboardLedger::default(),
            tool_checks: ToolChecks::default(),
            shared_threads: HashMap::new(),
            keep_running: false,
        }
    }
}

pub fn default_data_dir() -> PathBuf {
    dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".tokenshare")
}

pub fn detect_default_providers() -> Vec<LocalProvider> {
    let mut providers = Vec::new();
    providers.push(LocalProvider {
        id: "claude-code".into(),
        display_name: "Claude Code".into(),
        kind: ProviderKind::ClaudeCode,
        command_path: CLAUDE_HELPER_COMMAND.into(),
        command_args: vec![],
        enabled: true,
    });
    providers.push(LocalProvider {
        id: "opencode".into(),
        display_name: "OpenCode".into(),
        kind: ProviderKind::OpenCode,
        command_path: "opencode".into(),
        command_args: vec!["acp".into()],
        enabled: true,
    });
    providers
}

#[derive(Clone)]
pub struct AppStore {
    pub data_dir: PathBuf,
    pub state_path: PathBuf,
    pub inner: Arc<RwLock<PersistedState>>,
    pub active_sessions: Arc<RwLock<Vec<ActiveSessionInfo>>>,
    /// Project copies a running session is using.
    pub folders_in_use: Arc<Mutex<HashSet<String>>>,
    /// The lender's own plan limits by local provider id, as last read.
    quota_readings: Arc<std::sync::RwLock<HashMap<String, QuotaReading>>>,
}

impl AppStore {
    pub fn load(data_dir: Option<PathBuf>) -> Result<Self> {
        let dir = data_dir.unwrap_or_else(default_data_dir);
        fs::create_dir_all(&dir)?;
        let state_path = dir.join("state.json");
        let state = if state_path.exists() {
            let raw = fs::read_to_string(&state_path)?;
            serde_json::from_str(&raw).unwrap_or_default()
        } else {
            PersistedState::default()
        };
        Ok(Self {
            data_dir: dir,
            state_path,
            inner: Arc::new(RwLock::new(state)),
            active_sessions: Arc::new(RwLock::new(Vec::new())),
            folders_in_use: Arc::default(),
            quota_readings: Arc::default(),
        })
    }

    pub fn quota_readings(&self) -> HashMap<String, QuotaReading> {
        self.quota_readings
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn quota_reading(&self, provider_id: &str) -> Option<QuotaReading> {
        self.quota_readings
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .get(provider_id)
            .cloned()
    }

    pub fn set_quota_reading(&self, provider_id: &str, reading: QuotaReading) {
        self.quota_readings
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .insert(provider_id.to_string(), reading);
    }

    /// What the lender has left on the plan behind one tool: measured if possible, else typed in.
    pub fn lender_remaining(&self, state: &PersistedState, provider_id: &str) -> Option<f64> {
        self.quota_reading(provider_id)
            .map(|r| r.remaining_pct(Utc::now()))
            .or(state.lender_remaining_pct)
    }

    /// This computer's saved network identity. Sent codes point at it, so it must never change.
    pub fn identity(&self) -> Result<Option<[u8; 32]>> {
        let path = self.identity_path();
        match fs::read(&path) {
            Ok(bytes) => {
                let key = bytes.as_slice().try_into();
                Ok(Some(key.with_context(|| format!("{} is damaged", path.display()))?))
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e.into()),
        }
    }

    pub fn save_identity(&self, key: &[u8; 32]) -> Result<()> {
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        options.open(self.identity_path())?.write_all(key)?;
        Ok(())
    }

    fn identity_path(&self) -> PathBuf {
        self.data_dir.join("identity.key")
    }

    pub async fn save(&self) -> Result<()> {
        let guard = self.inner.read().await;
        save_atomic(&self.state_path, &*guard)
    }
}

fn save_atomic(path: &Path, state: &PersistedState) -> Result<()> {
    let serialized = serde_json::to_string_pretty(state)?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, serialized)?;
    fs::rename(&tmp, path)?;
    Ok(())
}
