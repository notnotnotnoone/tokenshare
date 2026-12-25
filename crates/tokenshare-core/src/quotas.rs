use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::grant::{sanitize_t3_id, PlanShare, PlanWindow, PolicyMode};

/// T3 Code HTTP quota source payload (`version: 1`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct T3QuotasPayload {
    pub version: u8,
    pub accounts: Vec<T3QuotaAccount>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct T3QuotaAccount {
    pub id: String,
    pub label: String,
    pub provider_instance_id: String,
    pub windows: Vec<T3QuotaWindow>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct T3QuotaWindow {
    pub id: String,
    pub kind: T3WindowKind,
    pub label: String,
    pub used_percent: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resets_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum T3WindowKind {
    Session,
    Weekly,
    Monthly,
    Other,
}

/// Snapshot of a borrowed grant's live quota state received from a lender peer.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BorrowedGrantQuotaState {
    pub grant_id: String,
    pub provider_instance_id: String,
    pub display_name: String,
    pub policy_mode: PolicyMode,
    pub used_percent: f64,
    pub lender_remaining_pct: Option<f64>,
    pub lender_floor_pct: Option<f64>,
    pub resets_at: Option<DateTime<Utc>>,
    pub online: bool,
    pub revoked: bool,
    #[serde(default)]
    pub plan_share: Option<PlanShare>,
    #[serde(default)]
    pub expires_at: Option<DateTime<Utc>>,
}

/// One squad pool, shown to T3 Code as a single account.
#[derive(Debug, Clone, PartialEq)]
pub struct PoolAccount {
    pub id: String,
    pub label: String,
    pub used_percent: f64,
    pub anyone_online: bool,
    /// Whose share the next session runs on.
    pub next: Option<String>,
}

pub fn build_t3_quotas_payload(
    grants: &[BorrowedGrantQuotaState],
    pools: &[PoolAccount],
) -> T3QuotasPayload {
    let now = Utc::now();
    let accounts = grants
        .iter()
        .map(|g| {
            let mut windows = Vec::new();
            let expired = g.expires_at.is_some_and(|at| at <= now);
            let effective_pct = if g.revoked || expired || !g.online {
                100.0
            } else {
                g.used_percent.clamp(0.0, 100.0)
            };

            let label = if g.revoked {
                "Grant revoked".to_string()
            } else if expired {
                "Code expired".to_string()
            } else if !g.online {
                "Peer offline".to_string()
            } else if let Some(share) = g.plan_share {
                format!("Your {}% of their {} limit", share.percent, share.window.name())
            } else {
                "Granted quota".to_string()
            };

            windows.push(T3QuotaWindow {
                id: "grant".to_string(),
                kind: match g.plan_share.map(|s| s.window) {
                    Some(PlanWindow::Weekly) => T3WindowKind::Weekly,
                    _ => T3WindowKind::Session,
                },
                label,
                used_percent: (effective_pct * 10.0).round() / 10.0,
                resets_at: g.resets_at,
            });

            if matches!(
                g.policy_mode,
                PolicyMode::LenderSafetyFloor | PolicyMode::Combined
            ) {
                if let (Some(rem), Some(floor)) = (g.lender_remaining_pct, g.lender_floor_pct) {
                    let used = (100.0 - rem).clamp(0.0, 100.0);
                    windows.push(T3QuotaWindow {
                        id: "lender-floor".to_string(),
                        kind: T3WindowKind::Other,
                        label: format!("Lender plan (floor {}%)", floor.round() as u32),
                        used_percent: (used * 10.0).round() / 10.0,
                        resets_at: None,
                    });
                }
            }

            T3QuotaAccount {
                id: sanitize_t3_id(&g.grant_id),
                label: g.display_name.clone(),
                provider_instance_id: sanitize_t3_id(&g.provider_instance_id),
                windows,
            }
        })
        .chain(pools.iter().map(|p| T3QuotaAccount {
            id: sanitize_t3_id(&p.id),
            label: p.label.clone(),
            provider_instance_id: sanitize_t3_id(&p.id),
            windows: vec![T3QuotaWindow {
                id: "pool".into(),
                kind: T3WindowKind::Other,
                label: match &p.next {
                    Some(name) => format!("Squad pool, now on {name}'s"),
                    None if p.anyone_online => "Squad pool, used up".into(),
                    None => "Nobody online".into(),
                },
                used_percent: (p.used_percent.clamp(0.0, 100.0) * 10.0).round() / 10.0,
                resets_at: None,
            }],
        }))
        .collect();

    T3QuotasPayload {
        version: 1,
        accounts,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_valid_t3_v1_quotas_payload() {
        let payload = build_t3_quotas_payload(&[BorrowedGrantQuotaState {
            grant_id: "grant-abc123".into(),
            provider_instance_id: "ts-jeremy-claude-123".into(),
            display_name: "Jeremy's Claude".into(),
            policy_mode: PolicyMode::Combined,
            used_percent: 35.44,
            lender_remaining_pct: Some(60.0),
            lender_floor_pct: Some(30.0),
            resets_at: None,
            online: true,
            revoked: false,
            plan_share: Some(PlanShare { window: PlanWindow::Weekly, percent: 30.0 }),
            expires_at: None,
        }], &[]);

        assert_eq!(payload.version, 1);
        assert_eq!(payload.accounts.len(), 1);
        let acc = &payload.accounts[0];
        assert_eq!(acc.provider_instance_id, "ts-jeremy-claude-123");
        assert_eq!(acc.windows.len(), 2);
        assert_eq!(acc.windows[0].used_percent, 35.4);
        assert_eq!(acc.windows[0].label, "Your 30% of their weekly limit");
        assert_eq!(acc.windows[1].id, "lender-floor");
    }
}
