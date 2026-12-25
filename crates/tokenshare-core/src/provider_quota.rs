//! The lender's own plan limits, in the shapes T3 Code uses for them.
//!
//! TokenShare never touches login tokens to get these. It reads the snapshot T3 Code already
//! keeps on disk, or asks the official `claude` CLI the same question T3 Code asks it.

use std::path::PathBuf;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::grant::ProviderKind;
use crate::t3_config::default_t3_settings_path;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum QuotaSource {
    /// Read by T3 Code, taken from its provider snapshot.
    T3Code,
    /// Answered directly by the provider's own CLI.
    Cli,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct QuotaWindow {
    pub id: String,
    pub label: String,
    pub used_percent: f64,
    pub resets_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct QuotaReading {
    pub source: QuotaSource,
    pub checked_at: DateTime<Utc>,
    pub windows: Vec<QuotaWindow>,
}

impl QuotaReading {
    /// What is left on the tightest limit. A window whose reset time has passed counts as full.
    pub fn remaining_pct(&self, now: DateTime<Utc>) -> f64 {
        let used = self
            .windows
            .iter()
            .filter(|w| w.resets_at.map_or(true, |at| at > now))
            .map(|w| w.used_percent)
            .fold(0.0_f64, f64::max);
        (100.0 - used).clamp(0.0, 100.0)
    }
}

/// The driver name T3 Code gives a provider, when T3 Code can read its limits.
pub fn t3_driver(kind: &ProviderKind) -> Option<&'static str> {
    match kind {
        ProviderKind::ClaudeCode => Some("claudeAgent"),
        ProviderKind::OpenCode => Some("opencode"),
        ProviderKind::CustomAcp => None,
    }
}

/// Where T3 Code keeps one snapshot file per provider (`~/.t3/caches`).
pub fn t3_provider_cache_dir() -> Option<PathBuf> {
    let settings = default_t3_settings_path()?;
    Some(settings.parent()?.parent()?.join("caches"))
}

/// Limits that only cover one model, or extra paid usage, don't stop the plan as a whole.
fn covers_whole_plan(window_id: &str) -> bool {
    !window_id.starts_with("seven_day_") && window_id != "monthly_spend"
}

fn parse_time(value: Option<&Value>) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(value?.as_str()?)
        .ok()
        .map(|t| t.with_timezone(&Utc))
}

/// Reads the limits out of one of T3 Code's provider snapshots. `None` when it is for another
/// provider, or T3 Code has no reading.
pub fn parse_t3_snapshot(snapshot: &Value, driver: &str) -> Option<QuotaReading> {
    if snapshot.get("driver")?.as_str()? != driver {
        return None;
    }
    let limits = snapshot.get("usageLimits")?;
    let checked_at = parse_time(limits.get("checkedAt"))?;
    let windows: Vec<QuotaWindow> = limits
        .get("windows")?
        .as_array()?
        .iter()
        .filter_map(|w| {
            let id = w.get("id")?.as_str()?.to_string();
            Some(QuotaWindow {
                label: w
                    .get("label")
                    .and_then(Value::as_str)
                    .unwrap_or(&id)
                    .to_string(),
                used_percent: w.get("usedPercent")?.as_f64()?.clamp(0.0, 100.0),
                resets_at: parse_time(w.get("resetsAt")),
                id,
            })
        })
        .filter(|w| covers_whole_plan(&w.id))
        .collect();
    (!windows.is_empty()).then_some(QuotaReading {
        source: QuotaSource::T3Code,
        checked_at,
        windows,
    })
}

/// Reads the answer to the `get_usage` control request that T3 Code sends to the `claude` CLI.
pub fn parse_claude_usage(response: &Value, now: DateTime<Utc>) -> Option<QuotaReading> {
    let limits = response.get("rate_limits")?;
    let windows: Vec<QuotaWindow> = [("five_hour", "Session"), ("seven_day", "Weekly")]
        .into_iter()
        .filter_map(|(id, label)| {
            let window = limits.get(id)?;
            Some(QuotaWindow {
                id: id.to_string(),
                label: label.to_string(),
                used_percent: window.get("utilization")?.as_f64()?.clamp(0.0, 100.0),
                resets_at: parse_time(window.get("resets_at")),
            })
        })
        .collect();
    (!windows.is_empty()).then_some(QuotaReading {
        source: QuotaSource::Cli,
        checked_at: now,
        windows,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn at(text: &str) -> DateTime<Utc> {
        text.parse().unwrap()
    }

    #[test]
    fn reads_t3_snapshot_and_uses_the_tightest_whole_plan_limit() {
        let snapshot = json!({
            "driver": "claudeAgent",
            "usageLimits": {
                "checkedAt": "2026-01-01T10:00:00.000Z",
                "windows": [
                    { "id": "five_hour", "label": "Session", "usedPercent": 43, "resetsAt": "2026-01-01T12:00:00.000Z" },
                    { "id": "seven_day", "label": "Weekly", "usedPercent": 54, "resetsAt": "2026-01-04T12:00:00.000Z" },
                    { "id": "seven_day_opus", "label": "Weekly · Opus", "usedPercent": 99 },
                    { "id": "monthly_spend", "label": "Monthly spend", "usedPercent": 100 }
                ]
            }
        });
        let reading = parse_t3_snapshot(&snapshot, "claudeAgent").unwrap();
        assert_eq!(reading.windows.len(), 2);
        assert_eq!(reading.remaining_pct(at("2026-01-01T11:00:00Z")), 46.0);
        assert!(parse_t3_snapshot(&snapshot, "opencode").is_none());
    }

    #[test]
    fn a_window_past_its_reset_no_longer_counts() {
        let reading = QuotaReading {
            source: QuotaSource::Cli,
            checked_at: at("2026-01-01T10:00:00Z"),
            windows: vec![
                QuotaWindow {
                    id: "five_hour".into(),
                    label: "Session".into(),
                    used_percent: 95.0,
                    resets_at: Some(at("2026-01-01T12:00:00Z")),
                },
                QuotaWindow {
                    id: "seven_day".into(),
                    label: "Weekly".into(),
                    used_percent: 20.0,
                    resets_at: None,
                },
            ],
        };
        assert_eq!(reading.remaining_pct(at("2026-01-01T11:59:00Z")), 5.0);
        assert_eq!(reading.remaining_pct(at("2026-01-01T12:00:01Z")), 80.0);
    }

    #[test]
    fn a_snapshot_without_a_reading_is_not_a_full_plan() {
        let unavailable = json!({
            "driver": "claudeAgent",
            "usageLimits": { "checkedAt": "2026-01-01T10:00:00.000Z", "windows": [], "unavailable": { "reason": "probeFailed" } }
        });
        assert!(parse_t3_snapshot(&unavailable, "claudeAgent").is_none());
        assert!(parse_t3_snapshot(&json!({ "driver": "claudeAgent" }), "claudeAgent").is_none());
    }

    #[test]
    fn reads_the_claude_cli_answer() {
        let answer = json!({
            "rate_limits_available": true,
            "rate_limits": {
                "five_hour": { "utilization": 44, "resets_at": "2026-01-01T12:00:00+00:00" },
                "seven_day": { "utilization": 55, "resets_at": null },
                "seven_day_opus": null
            }
        });
        let reading = parse_claude_usage(&answer, at("2026-01-01T10:00:00Z")).unwrap();
        assert_eq!(reading.remaining_pct(at("2026-01-01T10:00:00Z")), 45.0);
        assert_eq!(reading.windows[0].resets_at, Some(at("2026-01-01T12:00:00Z")));

        // API-key logins have no plan limits to report.
        let none = json!({ "rate_limits_available": false, "rate_limits": null });
        assert!(parse_claude_usage(&none, at("2026-01-01T10:00:00Z")).is_none());
    }
}
