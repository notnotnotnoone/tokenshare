//! Keeps the lender's own plan limits up to date, so safety floors act on real numbers.

use std::process::Stdio;
use std::time::Duration;

use anyhow::{bail, Context, Result};
use chrono::Utc;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tracing::debug;

use tokenshare_core::grant::{LocalProvider, ProviderKind};
use tokenshare_core::provider_quota::{
    parse_claude_usage, parse_t3_snapshot, t3_driver, t3_provider_cache_dir, QuotaReading,
};

use crate::state::AppStore;
use crate::tools::find_program;

const REFRESH_EVERY: Duration = Duration::from_secs(60);
/// Past this age, ask the CLI instead of waiting for T3 Code to refresh its own snapshot.
const STALE_AFTER_SECS: i64 = 300;
/// Between readings taken because a friend finished a turn.
const AFTER_TURN_GAP: Duration = Duration::from_secs(30);
const PROBE_TIMEOUT: Duration = Duration::from_secs(20);

pub fn spawn_quota_reader(store: AppStore) {
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(REFRESH_EVERY);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut last_probe: Option<tokio::time::Instant> = None;
        loop {
            interval.tick().await;
            // A CLI that is missing or signed out shouldn't be started again every minute.
            let rested = last_probe
                .map_or(true, |at| at.elapsed().as_secs() as i64 >= STALE_AFTER_SECS);
            if refresh_quotas(&store, STALE_AFTER_SECS, rested).await {
                last_probe = Some(tokio::time::Instant::now());
            }
        }
    });
}

/// Reads the plan again shortly, so a share counts the turn that just ended. Does nothing if a
/// reading is already on its way.
pub fn refresh_soon(store: &AppStore) {
    let now = tokio::time::Instant::now();
    let at = {
        let mut next = store.next_refresh.lock().unwrap_or_else(|e| e.into_inner());
        if next.is_some_and(|at| at > now) {
            return;
        }
        let soon = now + Duration::from_secs(2);
        let at = next.map_or(soon, |last| soon.max(last + AFTER_TURN_GAP));
        *next = Some(at);
        at
    };
    let store = store.clone();
    tokio::spawn(async move {
        tokio::time::sleep_until(at).await;
        refresh_quotas(&store, 5, true).await;
    });
}

/// Updates every provider's reading. Returns whether a CLI had to be asked.
pub async fn refresh_quotas(store: &AppStore, stale_after_secs: i64, may_probe: bool) -> bool {
    let _one = store.refreshing.lock().await;
    let mut counted = false;
    let providers: Vec<LocalProvider> = store.inner.read().await.local_providers.clone();
    let mut probed = false;
    for provider in providers {
        let Some(driver) = t3_driver(&provider.kind) else {
            continue;
        };
        let known = store.quota_reading(&provider.id);
        let from_t3 = read_t3_snapshot(driver).await;
        let mut best = [known, from_t3]
            .into_iter()
            .flatten()
            .max_by_key(|r| r.checked_at);

        let stale = best.as_ref().map_or(true, |r| {
            (Utc::now() - r.checked_at).num_seconds() > stale_after_secs
        });
        if stale && may_probe && provider.kind == ProviderKind::ClaudeCode {
            probed = true;
            match probe_claude().await {
                Ok(reading) => best = Some(reading),
                // Keep the last known reading. Dropping it could reopen lending past the floor.
                Err(e) => debug!("could not ask claude for its limits: {e:#}"),
            }
        }
        if let Some(reading) = best {
            counted |= store.take_reading(&provider.id, reading).await;
        }
    }
    if counted {
        if let Err(e) = store.save().await {
            tracing::error!("could not save what friends used: {e:#}");
        }
    }
    probed
}

/// Finds T3 Code's snapshot for a driver, preferring its default instance over extra accounts.
async fn read_t3_snapshot(driver: &str) -> Option<QuotaReading> {
    let mut entries = tokio::fs::read_dir(t3_provider_cache_dir()?).await.ok()?;
    let mut fallback: Option<QuotaReading> = None;
    while let Ok(Some(entry)) = entries.next_entry().await {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let Ok(raw) = tokio::fs::read_to_string(&path).await else {
            continue;
        };
        let Ok(snapshot) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        let Some(reading) = parse_t3_snapshot(&snapshot, driver) else {
            continue;
        };
        if snapshot.get("instanceId").and_then(Value::as_str) == Some(driver) {
            return Some(reading);
        }
        if fallback.as_ref().map_or(true, |f| f.checked_at < reading.checked_at) {
            fallback = Some(reading);
        }
    }
    fallback
}

/// Sends the official `claude` CLI the usage request T3 Code sends. No prompt is run, so this
/// costs nothing, and the CLI keeps its login to itself.
pub async fn probe_claude() -> Result<QuotaReading> {
    let program = find_program("claude").context("the claude command was not found")?;
    let mut cmd = Command::new(program);
    cmd.args([
        "--print",
        "--output-format",
        "stream-json",
        "--verbose",
        "--input-format",
        "stream-json",
        "--no-session-persistence",
        "--strict-mcp-config",
        "--settings",
        r#"{"disableAllHooks":true}"#,
    ])
    .current_dir(std::env::temp_dir())
    .env_remove("CLAUDECODE")
    .env("ENABLE_CLAUDEAI_MCP_SERVERS", "false")
    .env("CLAUDE_CODE_AUTO_CONNECT_IDE", "0")
    .env("CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL", "1")
    .stdin(Stdio::piped())
    .stdout(Stdio::piped())
    .stderr(Stdio::null())
    .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW

    let child = cmd.spawn().context("start claude")?;
    tokio::time::timeout(PROBE_TIMEOUT, ask_usage(child))
        .await
        .context("claude did not answer in time")?
}

async fn ask_usage(mut child: tokio::process::Child) -> Result<QuotaReading> {
    let mut stdin = child.stdin.take().context("claude has no stdin")?;
    let stdout = child.stdout.take().context("claude has no stdout")?;
    let request = json!({
        "type": "control_request",
        "request_id": "tokenshare-usage",
        "request": { "subtype": "get_usage", "skip_behaviors": true }
    });
    stdin.write_all(format!("{request}\n").as_bytes()).await?;
    stdin.flush().await?;

    let mut lines = BufReader::new(stdout).lines();
    while let Some(line) = lines.next_line().await? {
        let Ok(message) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if message.get("type").and_then(Value::as_str) != Some("control_response") {
            continue;
        }
        let reading = message
            .pointer("/response/response")
            .and_then(|answer| parse_claude_usage(answer, Utc::now()));
        drop(stdin);
        let _ = child.kill().await;
        return reading.context("claude has no plan limits to report");
    }
    bail!("claude closed without answering")
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Needs a signed-in `claude` and T3 Code on this machine:
    /// `cargo test -p tokenshare-p2p -- --ignored --nocapture`
    #[tokio::test]
    #[ignore]
    async fn reads_real_limits_from_t3_and_claude() {
        let from_t3 = read_t3_snapshot("claudeAgent").await.expect("T3 Code snapshot");
        let from_cli = probe_claude().await.expect("claude answer");
        let now = Utc::now();
        println!("T3 Code: {:.0}% left, {from_t3:?}", from_t3.remaining_pct(now));
        println!("claude:  {:.0}% left, {from_cli:?}", from_cli.remaining_pct(now));
        println!("OpenCode through T3 Code: {:?}", read_t3_snapshot("opencode").await);
        assert_eq!(from_t3.windows.len(), from_cli.windows.len());
    }
}
