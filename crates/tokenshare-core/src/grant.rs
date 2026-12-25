use chrono::{DateTime, Duration, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::provider_quota::QuotaWindow;

/// A local ACP-compatible CLI provider registered on a lender's machine.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalProvider {
    pub id: String,
    pub display_name: String,
    pub kind: ProviderKind,
    pub command_path: String,
    pub command_args: Vec<String>,
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ProviderKind {
    ClaudeCode,
    OpenCode,
    CustomAcp,
}

/// Which of a plan's own limits a share is measured against.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub enum PlanWindow {
    Session,
    Weekly,
}

impl PlanWindow {
    pub fn name(self) -> &'static str {
        match self {
            Self::Session => "5-hour",
            Self::Weekly => "weekly",
        }
    }

    pub fn length(self) -> Duration {
        match self {
            Self::Session => Duration::hours(5),
            Self::Weekly => Duration::days(7),
        }
    }
}

/// A slice of the lender's plan, like 30% of every 5-hour limit.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PlanShare {
    pub window: PlanWindow,
    pub percent: f64,
}

/// When something shared stops being shared.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Ends {
    Never,
    /// The next time this limit of the lender's own plan resets.
    Reset { window: PlanWindow },
    After { secs: u64 },
}

/// Composable grant policy supporting all 3 enforcement modes:
/// 1. Per-friend budget (USD and/or tokens)
/// 2. Lender personal safety floor (% remaining on lender's own plan)
/// 3. Combined (both enforced; whichever trips first blocks new turns)
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GrantPolicy {
    pub mode: PolicyMode,
    /// Optional estimated API-equivalent USD cap per window (or total if window_secs is None).
    pub max_cost_usd: Option<f64>,
    /// Optional total token cap per window (or total if window_secs is None).
    pub max_tokens: Option<u64>,
    /// Optional lender safety floor: pause lending if lender's own remaining quota drops below this % (0..=100).
    pub lender_min_remaining_pct: Option<f64>,
    /// Optional rolling/reset window length in seconds (e.g. 18000 for 5h, 86400 for 24h).
    pub window_secs: Option<u64>,
    /// Optional slice of the lender's own plan. Refills when that plan limit resets.
    #[serde(default)]
    pub plan_share: Option<PlanShare>,
    /// When the whole code stops working.
    #[serde(default)]
    pub expires_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum PolicyMode {
    #[default]
    PerFriendBudget,
    LenderSafetyFloor,
    Combined,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GrantUsage {
    pub used_cost_usd: f64,
    pub used_tokens: u64,
    pub turns: u64,
    pub window_started_at: DateTime<Utc>,
    /// Points of the lender's plan window used so far, for a plan share. Measured, not estimated.
    #[serde(default)]
    pub plan_used_pct: f64,
    #[serde(default)]
    pub plan_resets_at: Option<DateTime<Utc>>,
}

impl Default for GrantUsage {
    fn default() -> Self {
        Self {
            used_cost_usd: 0.0,
            used_tokens: 0,
            turns: 0,
            window_started_at: Utc::now(),
            plan_used_pct: 0.0,
            plan_resets_at: None,
        }
    }
}

/// A grant issued by a lender to a specific friend.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Grant {
    pub id: String,
    /// Safe providerInstanceId for T3 Code (<= 64 chars, alphanumeric + '-' + '_').
    pub provider_instance_id: String,
    pub label: String,
    pub lender_name: String,
    pub borrower_name: String,
    pub local_provider_id: String,
    /// Random shared bearer secret embedded in the `TS-...` ticket.
    pub secret: String,
    pub policy: GrantPolicy,
    pub usage: GrantUsage,
    pub revoked: bool,
    pub created_at: DateTime<Utc>,
    /// Grants made together share one code, one per tool.
    #[serde(default)]
    pub code_id: Option<String>,
    /// Set when this grant feeds a squad's pool.
    #[serde(default)]
    pub squad_id: Option<String>,
}

impl Grant {
    pub fn new(
        lender_name: impl Into<String>,
        borrower_name: impl Into<String>,
        provider_label: impl Into<String>,
        local_provider_id: impl Into<String>,
        policy: GrantPolicy,
    ) -> Self {
        let lender_name = lender_name.into();
        let borrower_name = borrower_name.into();
        let provider_label = provider_label.into();
        let short_id = Uuid::new_v4().simple().to_string();
        let id = format!("grant-{}", &short_id[..12]);
        let label = format!("{}'s {}", lender_name, provider_label);
        let provider_instance_id = sanitize_t3_id(&format!(
            "ts-{}-{}-{}",
            lender_name,
            provider_label,
            &short_id[..6]
        ));
        Self {
            id,
            provider_instance_id,
            label,
            lender_name,
            borrower_name,
            local_provider_id: local_provider_id.into(),
            secret: Uuid::new_v4().simple().to_string(),
            policy,
            usage: GrantUsage::default(),
            revoked: false,
            created_at: Utc::now(),
            code_id: None,
            squad_id: None,
        }
    }

    pub fn expired(&self, now: DateTime<Utc>) -> bool {
        self.policy.expires_at.is_some_and(|at| at <= now)
    }

    pub fn is_live(&self, now: DateTime<Utc>) -> bool {
        !self.revoked && !self.expired(now)
    }

    /// Whether two grants came from the same code.
    pub fn same_code(&self, other: &Grant) -> bool {
        self.id == other.id || (self.code_id.is_some() && self.code_id == other.code_id)
    }

    /// This grant with everything spent through its code, so caps cover all of the code's tools.
    pub fn with_code_usage(&self, all: &[Grant], now: DateTime<Utc>) -> Grant {
        let mut whole = self.clone();
        whole.maybe_reset_window(now);
        for other in all {
            let over = other.resets_at().is_some_and(|at| at <= now);
            if other.id == self.id || !self.same_code(other) || over {
                continue;
            }
            whole.usage.used_cost_usd += other.usage.used_cost_usd;
            whole.usage.used_tokens = whole.usage.used_tokens.saturating_add(other.usage.used_tokens);
        }
        whole
    }

    /// Resets the grant's window usage if `window_secs` has elapsed.
    pub fn maybe_reset_window(&mut self, now: DateTime<Utc>) -> bool {
        if let Some(secs) = self.policy.window_secs {
            let elapsed = now.signed_duration_since(self.usage.window_started_at);
            if elapsed >= Duration::seconds(secs as i64) {
                self.usage.used_cost_usd = 0.0;
                self.usage.used_tokens = 0;
                self.usage.turns = 0;
                self.usage.window_started_at = now;
                return true;
            }
        }
        false
    }

    pub fn resets_at(&self) -> Option<DateTime<Utc>> {
        self.policy
            .window_secs
            .map(|s| self.usage.window_started_at + Duration::seconds(s as i64))
    }

    /// Points of a plan share the borrowers have used since the plan last reset.
    pub fn plan_used(&self, now: DateTime<Utc>) -> f64 {
        match self.usage.plan_resets_at {
            Some(at) if at <= now => 0.0,
            _ => self.usage.plan_used_pct,
        }
    }

    /// How much of the plan share or dollar cap the borrowers themselves used, from 0 to 100.
    pub fn borrowed_percent(&self, now: DateTime<Utc>) -> f64 {
        let (used, of) = match (self.policy.plan_share, self.policy.max_cost_usd) {
            (Some(share), _) => (self.plan_used(now), share.percent),
            (None, Some(cap)) if self.resets_at().is_none_or(|at| at > now) => (self.usage.used_cost_usd, cap),
            _ => return 0.0,
        };
        if of > 0.0 { (used / of * 100.0).clamp(0.0, 100.0) } else { 0.0 }
    }

    pub fn record_turn(&mut self, cost_usd: f64, tokens: u64, now: DateTime<Utc>) {
        self.maybe_reset_window(now);
        self.usage.used_cost_usd += cost_usd.max(0.0);
        self.usage.used_tokens = self.usage.used_tokens.saturating_add(tokens);
        self.usage.turns = self.usage.turns.saturating_add(1);
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum GrantDecision {
    Allowed {
        effective_used_percent: f64,
    },
    Denied {
        reason: DenyReason,
        effective_used_percent: f64,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum DenyReason {
    LendingPaused,
    GrantRevoked,
    Expired,
    PlanShareUsed { share: PlanShare },
    /// The lender's own plan has nothing left in that window.
    PlanUsedUp { window: PlanWindow },
    /// Nothing is left on one of the lender's own limits, whichever one the share is a slice of.
    PlanEmpty,
    /// The share can't be measured, so nothing is handed out.
    PlanUnreadable,
    CostBudgetExceeded { used_usd: f64, limit_usd: f64 },
    TokenBudgetExceeded { used_tokens: u64, limit_tokens: u64 },
    LenderSafetyFloorReached { remaining_pct: f64, floor_pct: f64 },
}

/// Evaluates whether a new turn is permitted under the grant's policy.
/// `lender_remaining_pct` is the lender's own remaining quota (0..=100), if known.
/// `plan_window` is the last reading of the plan limit that a plan share is a slice of.
pub fn evaluate_grant(
    grant: &Grant,
    lending_enabled: bool,
    lender_remaining_pct: Option<f64>,
    plan_window: Option<&QuotaWindow>,
    now: DateTime<Utc>,
) -> GrantDecision {
    if !lending_enabled {
        return GrantDecision::Denied {
            reason: DenyReason::LendingPaused,
            effective_used_percent: 100.0,
        };
    }
    if grant.revoked {
        return GrantDecision::Denied {
            reason: DenyReason::GrantRevoked,
            effective_used_percent: 100.0,
        };
    }

    let denied = |reason| GrantDecision::Denied {
        reason,
        effective_used_percent: 100.0,
    };
    if grant.expired(now) {
        return denied(DenyReason::Expired);
    }

    let mut max_used_pct: f64 = 0.0;
    if let Some(share) = grant.policy.plan_share {
        let Some(window) = plan_window else {
            return denied(DenyReason::PlanUnreadable);
        };
        let share_left = share.percent - grant.plan_used(now);
        let window_left = 100.0 - window.used_now(now);
        if share_left <= 1e-9 {
            return denied(DenyReason::PlanShareUsed { share });
        }
        if window_left <= 0.0 {
            return denied(DenyReason::PlanUsedUp { window: share.window });
        }
        // A share can't be worth more than what the lender really has.
        max_used_pct = 100.0 - share_left.min(window_left) / share.percent * 100.0;
    }

    // Account for expired window without mutating the grant.
    let (used_cost, used_tokens) = match grant.policy.window_secs {
        Some(secs)
            if now.signed_duration_since(grant.usage.window_started_at)
                >= Duration::seconds(secs as i64) =>
        {
            (0.0, 0)
        }
        _ => (grant.usage.used_cost_usd, grant.usage.used_tokens),
    };

    let check_budget = matches!(
        grant.policy.mode,
        PolicyMode::PerFriendBudget | PolicyMode::Combined
    );
    let check_floor = matches!(
        grant.policy.mode,
        PolicyMode::LenderSafetyFloor | PolicyMode::Combined
    );

    if check_budget {
        if let Some(limit_usd) = grant.policy.max_cost_usd {
            if limit_usd > 0.0 {
                let pct = ((used_cost / limit_usd) * 100.0).clamp(0.0, 100.0);
                max_used_pct = max_used_pct.max(pct);
                if used_cost >= limit_usd {
                    return GrantDecision::Denied {
                        reason: DenyReason::CostBudgetExceeded {
                            used_usd: used_cost,
                            limit_usd,
                        },
                        effective_used_percent: 100.0,
                    };
                }
            }
        }
        if let Some(limit_tokens) = grant.policy.max_tokens {
            if limit_tokens > 0 {
                let pct = ((used_tokens as f64 / limit_tokens as f64) * 100.0).clamp(0.0, 100.0);
                max_used_pct = max_used_pct.max(pct);
                if used_tokens >= limit_tokens {
                    return GrantDecision::Denied {
                        reason: DenyReason::TokenBudgetExceeded {
                            used_tokens,
                            limit_tokens,
                        },
                        effective_used_percent: 100.0,
                    };
                }
            }
        }
    }

    if check_floor {
        if let (Some(floor_pct), Some(remaining_pct)) =
            (grant.policy.lender_min_remaining_pct, lender_remaining_pct)
        {
            let lendable_span = (100.0 - floor_pct).max(1.0);
            let consumed_of_lendable =
                (((100.0 - remaining_pct) / lendable_span) * 100.0).clamp(0.0, 100.0);
            max_used_pct = max_used_pct.max(consumed_of_lendable);
            if remaining_pct <= floor_pct {
                return GrantDecision::Denied {
                    reason: DenyReason::LenderSafetyFloorReached {
                        remaining_pct,
                        floor_pct,
                    },
                    effective_used_percent: 100.0,
                };
            }
        }
    }

    GrantDecision::Allowed {
        effective_used_percent: max_used_pct.clamp(0.0, 100.0),
    }
}

/// Sanitizes an arbitrary string into a valid T3 Code ID (`[A-Za-z0-9_-]`, max 64 chars).
pub fn sanitize_t3_id(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len().min(64));
    let mut last_dash = false;
    for ch in raw.chars() {
        if out.len() >= 64 {
            break;
        }
        if ch.is_ascii_alphanumeric() || ch == '_' {
            out.push(ch.to_ascii_lowercase());
            last_dash = false;
        } else if !last_dash && !out.is_empty() {
            out.push('-');
            last_dash = true;
        }
    }
    while out.ends_with('-') {
        out.pop();
    }
    if out.is_empty() {
        "ts-grant".to_string()
    } else {
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_grant(policy: GrantPolicy) -> Grant {
        Grant::new("Jeremy", "Daniel", "Claude", "claude-local", policy)
    }

    #[test]
    fn sanitize_t3_id_enforces_charset_and_max_len() {
        let id = sanitize_t3_id("Jeremy's Super Long Claude Max Subscription Name With Spaces & Symbols 1234567890!!!");
        assert!(id.len() <= 64);
        assert!(id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'));
        assert!(!id.ends_with('-'));
    }

    #[test]
    fn per_friend_budget_allows_and_blocks_at_limit() {
        let mut grant = sample_grant(GrantPolicy {
            mode: PolicyMode::PerFriendBudget,
            max_cost_usd: Some(10.0),
            max_tokens: None,
            lender_min_remaining_pct: None,
            window_secs: Some(3600),
            ..Default::default()
        });
        let now = Utc::now();
        grant.record_turn(4.0, 50_000, now);
        assert_eq!(
            evaluate_grant(&grant, true, None, None, now),
            GrantDecision::Allowed {
                effective_used_percent: 40.0
            }
        );

        grant.record_turn(6.0, 80_000, now);
        assert!(matches!(
            evaluate_grant(&grant, true, None, None, now),
            GrantDecision::Denied {
                reason: DenyReason::CostBudgetExceeded { .. },
                effective_used_percent: 100.0
            }
        ));
    }

    #[test]
    fn lender_safety_floor_blocks_when_remaining_drops_to_floor() {
        let grant = sample_grant(GrantPolicy {
            mode: PolicyMode::LenderSafetyFloor,
            max_cost_usd: None,
            max_tokens: None,
            lender_min_remaining_pct: Some(30.0),
            window_secs: None,
            ..Default::default()
        });
        let now = Utc::now();

        // 65% remaining -> 35% used out of 70% lendable span = 50% of lendable quota
        assert_eq!(
            evaluate_grant(&grant, true, Some(65.0), None, now),
            GrantDecision::Allowed {
                effective_used_percent: 50.0
            }
        );

        assert!(matches!(
            evaluate_grant(&grant, true, Some(30.0), None, now),
            GrantDecision::Denied {
                reason: DenyReason::LenderSafetyFloorReached { .. },
                ..
            }
        ));
    }

    #[test]
    fn combined_mode_uses_binding_constraint_and_resets_window() {
        let mut grant = sample_grant(GrantPolicy {
            mode: PolicyMode::Combined,
            max_cost_usd: Some(10.0),
            max_tokens: Some(1_000_000),
            lender_min_remaining_pct: Some(20.0),
            window_secs: Some(3600),
            ..Default::default()
        });
        let start = Utc::now();
        grant.usage.window_started_at = start;
        grant.record_turn(10.0, 200_000, start);

        assert!(matches!(
            evaluate_grant(&grant, true, Some(80.0), None, start),
            GrantDecision::Denied {
                reason: DenyReason::CostBudgetExceeded { .. },
                ..
            }
        ));

        // After window expires, budget resets and turn is allowed again.
        let later = start + Duration::seconds(3601);
        assert!(matches!(
            evaluate_grant(&grant, true, Some(80.0), None, later),
            GrantDecision::Allowed { .. }
        ));
    }

    #[test]
    fn revoked_and_paused_always_deny() {
        let mut grant = sample_grant(GrantPolicy {
            mode: PolicyMode::PerFriendBudget,
            max_cost_usd: Some(100.0),
            max_tokens: None,
            lender_min_remaining_pct: None,
            window_secs: None,
            ..Default::default()
        });
        let now = Utc::now();
        assert!(matches!(
            evaluate_grant(&grant, false, None, None, now),
            GrantDecision::Denied {
                reason: DenyReason::LendingPaused,
                ..
            }
        ));
        grant.revoked = true;
        assert!(matches!(
            evaluate_grant(&grant, true, None, None, now),
            GrantDecision::Denied {
                reason: DenyReason::GrantRevoked,
                ..
            }
        ));
    }

    fn window(used: f64, resets_at: Option<DateTime<Utc>>) -> QuotaWindow {
        QuotaWindow { id: "five_hour".into(), label: "Session".into(), used_percent: used, resets_at }
    }

    fn used(decision: GrantDecision) -> f64 {
        match decision {
            GrantDecision::Allowed { effective_used_percent } => effective_used_percent,
            GrantDecision::Denied { reason, .. } => panic!("denied: {reason:?}"),
        }
    }

    fn why(decision: GrantDecision) -> DenyReason {
        match decision {
            GrantDecision::Denied { reason, .. } => reason,
            allowed => panic!("{allowed:?}"),
        }
    }

    #[test]
    fn a_plan_share_stops_when_used_and_refills_with_the_plan() {
        let now = Utc::now();
        let resets = now + Duration::hours(2);
        let mut grant = sample_grant(GrantPolicy {
            plan_share: Some(PlanShare { window: PlanWindow::Session, percent: 30.0 }),
            ..Default::default()
        });
        grant.usage.plan_resets_at = Some(resets);
        let judge = |g: &Grant, plan: f64, at| evaluate_grant(g, true, None, Some(&window(plan, Some(resets))), at);

        grant.usage.plan_used_pct = 15.0;
        assert!((used(judge(&grant, 40.0, now)) - 50.0).abs() < 1e-9);
        // Only 3 points are left on the whole plan, a tenth of the share.
        assert!((used(judge(&grant, 97.0, now)) - 90.0).abs() < 1e-9);
        assert!(matches!(why(judge(&grant, 100.0, now)), DenyReason::PlanUsedUp { .. }));
        grant.usage.plan_used_pct = 30.0;
        assert!(matches!(why(judge(&grant, 40.0, now)), DenyReason::PlanShareUsed { .. }));
        assert_eq!(used(judge(&grant, 40.0, resets)), 0.0);
        // Without a reading there is no way to hold a friend to a share.
        assert_eq!(why(evaluate_grant(&grant, true, None, None, now)), DenyReason::PlanUnreadable);
    }

    #[test]
    fn a_code_ends_when_it_expires() {
        let now = Utc::now();
        for mode in [PolicyMode::PerFriendBudget, PolicyMode::LenderSafetyFloor] {
            let expires_at = Some(now + Duration::hours(2));
            let grant = sample_grant(GrantPolicy { mode, expires_at, ..Default::default() });
            assert!(matches!(evaluate_grant(&grant, true, None, None, now), GrantDecision::Allowed { .. }));
            let later = now + Duration::hours(2);
            assert_eq!(why(evaluate_grant(&grant, true, None, None, later)), DenyReason::Expired);
        }
    }

    #[test]
    fn a_cap_covers_every_tool_on_a_code() {
        let now = Utc::now();
        let mut claude = sample_grant(GrantPolicy { max_cost_usd: Some(10.0), ..Default::default() });
        claude.code_id = Some("code".into());
        let mut opencode = Grant { id: "other".into(), ..claude.clone() };
        let stranger = sample_grant(claude.policy.clone());
        claude.record_turn(4.0, 10, now);
        opencode.record_turn(6.0, 20, now);
        let all = [claude.clone(), opencode, stranger.clone()];
        let whole = claude.with_code_usage(&all, now);
        assert_eq!((whole.usage.used_cost_usd, whole.usage.used_tokens), (10.0, 30));
        assert!(matches!(
            why(evaluate_grant(&whole, true, None, None, now)),
            DenyReason::CostBudgetExceeded { .. }
        ));
        assert_eq!(stranger.with_code_usage(&all, now).usage.used_cost_usd, 0.0);
    }
}
