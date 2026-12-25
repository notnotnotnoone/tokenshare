use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use anyhow::{Context, Result};
use chrono::{DateTime, Duration, Utc};
use serde::{Deserialize, Serialize};
use tokio::sync::RwLock;

use tokenshare_core::grant::{Grant, LocalProvider, ProviderKind};
use tokenshare_core::provider_quota::{started_over, QuotaReading};
use tokenshare_core::quotas::BorrowedGrantQuotaState;
use tokenshare_core::scoreboard::ScoreboardLedger;
use tokenshare_core::squad::Squad;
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
    #[serde(default)]
    pub borrower_peer_id: String,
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
    #[serde(default)]
    pub squads: Vec<Squad>,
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
            squads: Vec::new(),
        }
    }
}

/// `TOKENSHARE_HOME` moves it, for trying things without touching the real one.
pub fn default_data_dir() -> PathBuf {
    if let Some(dir) = std::env::var_os("TOKENSHARE_HOME") {
        return dir.into();
    }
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

/// A friend's turn, kept until a reading of the lender's plan has counted it.
struct Turn {
    id: u64,
    provider_id: String,
    grant_id: String,
    started: DateTime<Utc>,
    ended: Option<DateTime<Utc>>,
    cost: f64,
}

pub(crate) struct UsingShare {
    using: Arc<Mutex<Vec<String>>>,
    grant_id: String,
}

impl Drop for UsingShare {
    fn drop(&mut self) {
        let mut using = self.using.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(at) = using.iter().position(|id| *id == self.grant_id) {
            using.remove(at);
        }
    }
}

/// Reads whether the app starts with the computer, after changing it when given a value.
pub type Autostart = Box<dyn Fn(Option<bool>) -> Result<Option<bool>, String> + Send + Sync>;

/// Whether the app has this folder open, even if its local port doesn't answer.
pub fn is_held(data_dir: &Path) -> bool {
    fs::File::open(data_dir.join("app.lock"))
        .is_ok_and(|file| matches!(file.try_lock(), Err(fs::TryLockError::WouldBlock)))
}

#[derive(Clone)]
pub struct AppStore {
    pub data_dir: PathBuf,
    pub state_path: PathBuf,
    pub inner: Arc<RwLock<PersistedState>>,
    pub active_sessions: Arc<RwLock<Vec<ActiveSessionInfo>>>,
    /// Friends' shares that T3 Code on this computer has open, once per session.
    using: Arc<Mutex<Vec<String>>>,
    /// Project copies a running session is using.
    pub folders_in_use: Arc<Mutex<HashSet<String>>>,
    /// The lender's own plan limits by local provider id, as last read.
    quota_readings: Arc<std::sync::RwLock<HashMap<String, QuotaReading>>>,
    turns: Arc<Mutex<Vec<Turn>>>,
    /// Which squad members answered the last time we tried, by peer id.
    reached: Arc<Mutex<HashMap<String, bool>>>,
    /// The program T3 Code runs for a borrowed tool. Until it is set, T3 Code is left alone.
    pub shim_path: Arc<OnceLock<PathBuf>>,
    /// Readings are taken one at a time, so no rise is counted twice.
    pub(crate) refreshing: Arc<tokio::sync::Mutex<()>>,
    pub(crate) next_refresh: Arc<Mutex<Option<tokio::time::Instant>>>,
    saving: Arc<tokio::sync::Mutex<()>>,
    /// Why T3 Code can't reach TokenShare on its local port, while it can't.
    pub port_problem: Arc<Mutex<Option<String>>>,
    /// Set by the desktop app, the only one that can change it.
    pub autostart: Arc<OnceLock<Autostart>>,
    held: Arc<OnceLock<fs::File>>,
}

impl AppStore {
    pub fn load(data_dir: Option<PathBuf>) -> Result<Self> {
        let dir = data_dir.unwrap_or_else(default_data_dir);
        fs::create_dir_all(&dir)?;
        let state_path = dir.join("state.json");
        let state = if state_path.exists() {
            let raw = fs::read_to_string(&state_path)?;
            serde_json::from_str(&raw).unwrap_or_else(|e| {
                // The next save would overwrite codes and squads that could still be rescued.
                tracing::error!("could not read {}: {e}", state_path.display());
                let _ = fs::copy(&state_path, state_path.with_extension("json.unreadable"));
                PersistedState::default()
            })
        } else {
            PersistedState::default()
        };
        Ok(Self {
            data_dir: dir,
            state_path,
            inner: Arc::new(RwLock::new(state)),
            active_sessions: Arc::new(RwLock::new(Vec::new())),
            using: Arc::default(),
            folders_in_use: Arc::default(),
            quota_readings: Arc::default(),
            turns: Arc::default(),
            reached: Arc::default(),
            shim_path: Arc::default(),
            refreshing: Arc::default(),
            next_refresh: Arc::default(),
            saving: Arc::default(),
            port_problem: Arc::default(),
            autostart: Arc::default(),
            held: Arc::default(),
        })
    }

    /// Claims the folder until this store is dropped, so the app and the command never overwrite
    /// each other's saved state.
    pub fn hold(&self) -> Result<()> {
        let mut options = fs::OpenOptions::new();
        let file = options.read(true).write(true).create(true).truncate(false).open(self.data_dir.join("app.lock"))?;
        file.try_lock().context("Another TokenShare is using this folder")?;
        let _ = self.held.set(file);
        Ok(())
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

    /// Stores a reading if it is newer, and counts what the plan lost since the last one against
    /// the friends who were using it. Returns whether any friend's count changed.
    pub async fn take_reading(&self, provider_id: &str, reading: QuotaReading) -> bool {
        let mut state = self.inner.write().await;
        let before = self.quota_reading(provider_id);
        if before.as_ref().is_some_and(|b| b.checked_at >= reading.checked_at) {
            return false;
        }
        let parts = self.count_turns(provider_id, reading.checked_at);
        let grants = state.issued_grants.iter_mut().filter(|g| g.local_provider_id == provider_id);
        let mut changed = false;
        for grant in grants {
            let part = parts.get(&grant.id).copied().unwrap_or(0.0);
            changed |= charge_plan(grant, before.as_ref(), &reading, part);
        }
        self.quota_readings
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .insert(provider_id.to_string(), reading);
        changed
    }

    fn turns(&self) -> std::sync::MutexGuard<'_, Vec<Turn>> {
        self.turns.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Notes that a friend's turn has begun. Returns what to end it with.
    pub fn start_turn(&self, grant: &Grant) -> u64 {
        let mut turns = self.turns();
        let id = turns.last().map_or(0, |t| t.id + 1);
        turns.push(Turn {
            id,
            provider_id: grant.local_provider_id.clone(),
            grant_id: grant.id.clone(),
            started: Utc::now(),
            ended: None,
            cost: 0.0,
        });
        id
    }

    pub fn end_turn(&self, id: u64, cost: f64) {
        if let Some(turn) = self.turns().iter_mut().find(|t| t.id == id) {
            turn.ended = Some(Utc::now());
            turn.cost = cost.max(0.0);
        }
    }

    /// Each grant's part of what was used up to `read_at`, adding up to 1, by cost.
    fn count_turns(&self, provider_id: &str, read_at: DateTime<Utc>) -> HashMap<String, f64> {
        let mut turns = self.turns();
        let counted: Vec<&Turn> = turns
            .iter()
            .filter(|t| t.provider_id == provider_id && t.started <= read_at)
            .collect();
        // A running turn has no cost yet, so it counts as an average one.
        let known: Vec<f64> = counted.iter().map(|t| t.cost).filter(|c| *c > 0.0).collect();
        let average = if known.is_empty() { 1.0 } else { known.iter().sum::<f64>() / known.len() as f64 };
        let weight = |t: &Turn| if t.cost > 0.0 { t.cost } else { average };
        let total: f64 = counted.iter().copied().map(weight).sum();
        let mut parts = HashMap::new();
        for turn in counted {
            *parts.entry(turn.grant_id.clone()).or_insert(0.0) += weight(turn) / total;
        }
        // Plans take a moment to show a turn, so one that just ended counts once more.
        let settled = read_at - Duration::seconds(60);
        turns.retain(|t| t.provider_id != provider_id || t.ended.is_none_or(|at| at > settled));
        parts
    }

    pub fn using(&self) -> Vec<String> {
        self.using.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// Notes that this computer runs on a friend's share, until the answer is dropped.
    pub(crate) fn use_share(&self, grant_id: &str) -> UsingShare {
        self.using.lock().unwrap_or_else(|e| e.into_inner()).push(grant_id.to_string());
        UsingShare { using: self.using.clone(), grant_id: grant_id.to_string() }
    }

    pub fn is_reached(&self, peer_id: &str) -> bool {
        let reached = self.reached.lock().unwrap_or_else(|e| e.into_inner());
        reached.get(peer_id).copied().unwrap_or(false)
    }

    pub(crate) fn set_reached(&self, peer_id: &str, yes: bool) {
        let mut reached = self.reached.lock().unwrap_or_else(|e| e.into_inner());
        reached.insert(peer_id.to_string(), yes);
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
        let _saving = self.saving.lock().await;
        let guard = self.inner.read().await;
        save_atomic(&self.state_path, &*guard)
    }
}

/// Brings one plan share up to date with a new reading. `part` is how much of the rise is theirs.
fn charge_plan(
    grant: &mut Grant,
    before: Option<&QuotaReading>,
    reading: &QuotaReading,
    part: f64,
) -> bool {
    let Some(share) = grant.policy.plan_share else {
        return false;
    };
    let Some(window) = reading.window(share.window) else {
        return false;
    };
    let usage = &mut grant.usage;
    let was = usage.clone();
    if started_over(usage.plan_resets_at, window.resets_at, reading.checked_at) {
        usage.plan_used_pct = 0.0;
        usage.plan_resets_at = window.resets_at;
    } else if usage.plan_resets_at.is_none() {
        usage.plan_resets_at = window.resets_at;
    }
    usage.plan_used_pct += before.map_or(0.0, |b| reading.rise_since(b, share.window)) * part;
    *usage != was
}

fn save_atomic(path: &Path, state: &PersistedState) -> Result<()> {
    let serialized = serde_json::to_string_pretty(state)?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, serialized)?;
    fs::rename(&tmp, path)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokenshare_core::grant::{GrantPolicy, PlanShare, PlanWindow};
    use tokenshare_core::provider_quota::{QuotaSource, QuotaWindow};

    fn share(percent: f64) -> Grant {
        let window = PlanWindow::Session;
        let plan_share = Some(PlanShare { window, percent });
        Grant::new("Lee", "Bo", "Claude", "claude", GrantPolicy { plan_share, ..Default::default() })
    }

    fn reading(checked_at: DateTime<Utc>, used: f64, resets_at: DateTime<Utc>) -> QuotaReading {
        QuotaReading {
            source: QuotaSource::Cli,
            checked_at,
            windows: vec![QuotaWindow {
                id: "five_hour".into(),
                label: "Session".into(),
                used_percent: used,
                resets_at: Some(resets_at),
            }],
        }
    }

    #[tokio::test]
    async fn a_plans_rise_goes_to_whoever_was_running() {
        let dir = tempfile::TempDir::new().unwrap();
        let store = AppStore::load(Some(dir.path().into())).unwrap();
        let (bo, mia, idle) = (share(30.0), share(30.0), share(30.0));
        store.inner.write().await.issued_grants = vec![bo.clone(), mia.clone(), idle];
        let used = || async {
            let state = store.inner.read().await;
            state.issued_grants.iter().map(|g| g.usage.plan_used_pct).collect::<Vec<_>>()
        };
        let start = Utc::now();
        let at = |minutes| start + Duration::minutes(minutes);
        let resets = at(120);

        // The lender's own use, with nobody else running, is nobody's.
        store.take_reading("claude", reading(at(-10), 5.0, resets)).await;
        store.take_reading("claude", reading(at(-5), 10.0, resets)).await;
        assert_eq!(used().await, [0.0, 0.0, 0.0]);

        // Both ran, and one spent three times as much.
        let (a, b) = (store.start_turn(&bo), store.start_turn(&mia));
        store.end_turn(a, 0.75);
        store.end_turn(b, 0.25);
        assert!(store.take_reading("claude", reading(at(10), 18.0, resets)).await);
        assert_eq!(used().await, [6.0, 2.0, 0.0]);
        // The same reading again, or an older one, changes nothing.
        assert!(!store.take_reading("claude", reading(at(10), 18.0, resets)).await);
        assert!(!store.take_reading("claude", reading(at(15), 25.0, resets + Duration::seconds(1))).await);

        // A turn still running counts too, and a reset starts everyone over.
        store.start_turn(&mia);
        store.take_reading("claude", reading(at(20), 29.0, resets)).await;
        assert_eq!(used().await, [6.0, 6.0, 0.0]);
        store.take_reading("claude", reading(at(130), 3.0, at(420))).await;
        assert_eq!(used().await, [0.0, 3.0, 0.0]);
    }

    #[test]
    fn a_share_is_in_use_until_its_last_session_ends() {
        let dir = tempfile::TempDir::new().unwrap();
        let store = AppStore::load(Some(dir.path().into())).unwrap();
        let (one, two) = (store.use_share("g"), store.use_share("g"));
        drop(one);
        assert_eq!(store.using(), ["g"]);
        drop(two);
        assert!(store.using().is_empty());
    }

    #[test]
    fn a_state_file_from_the_first_version_still_loads() {
        let dir = tempfile::TempDir::new().unwrap();
        let old = r#"{
          "displayName": "Lee", "lendingEnabled": true, "daemonPort": 4242, "lenderRemainingPct": 80.0,
          "localProviders": [],
          "issuedGrants": [{
            "id": "grant-1", "providerInstanceId": "ts-1", "label": "Lee's Claude", "lenderName": "Lee",
            "borrowerName": "Bo", "localProviderId": "claude-code", "secret": "s",
            "policy": { "mode": "combined", "maxCostUsd": 15.0, "maxTokens": null, "lenderMinRemainingPct": 30.0, "windowSecs": 18000 },
            "usage": { "usedCostUsd": 1.0, "usedTokens": 5, "turns": 1, "windowStartedAt": "2026-01-01T00:00:00Z" },
            "revoked": false, "createdAt": "2026-01-01T00:00:00Z"
          }],
          "borrowedGrants": [{
            "ticket": { "version": 1, "grantId": "g", "providerInstanceId": "ts-2", "displayName": "Jo's Claude", "lenderName": "Jo",
              "lenderNodeId": "n", "lenderRelayUrl": null, "secret": "s",
              "policy": { "mode": "perFriendBudget", "maxCostUsd": 5.0, "maxTokens": null, "lenderMinRemainingPct": null, "windowSecs": null } },
            "quota": { "grantId": "g", "providerInstanceId": "ts-2", "displayName": "Jo's Claude", "policyMode": "perFriendBudget",
              "usedPercent": 3.0, "lenderRemainingPct": null, "lenderFloorPct": null, "resetsAt": null, "online": true, "revoked": false },
            "t3Configured": true, "addedAt": "2026-01-01T00:00:00Z"
          }],
          "ledger": { "records": {} }
        }"#;
        fs::write(dir.path().join("state.json"), old).unwrap();
        let store = AppStore::load(Some(dir.path().into())).unwrap();
        let state = store.inner.try_read().unwrap();
        assert_eq!(state.display_name, "Lee");
        assert_eq!((state.issued_grants.len(), state.borrowed_grants.len()), (1, 1));
        assert!(state.squads.is_empty());
    }
}
