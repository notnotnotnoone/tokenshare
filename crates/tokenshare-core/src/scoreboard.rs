use std::collections::{BTreeMap, HashMap};

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// Immutable usage record emitted at the end of each borrowed turn.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UsageRecord {
    pub record_id: String,
    pub grant_id: String,
    pub lender_peer_id: String,
    pub borrower_peer_id: String,
    pub lender_name: String,
    pub borrower_name: String,
    pub provider_label: String,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cached_tokens: u64,
    pub estimated_usd: f64,
    pub timestamp: DateTime<Utc>,
}

impl UsageRecord {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        grant_id: impl Into<String>,
        lender_peer_id: impl Into<String>,
        borrower_peer_id: impl Into<String>,
        lender_name: impl Into<String>,
        borrower_name: impl Into<String>,
        provider_label: impl Into<String>,
        input_tokens: u64,
        output_tokens: u64,
        cached_tokens: u64,
        estimated_usd: f64,
    ) -> Self {
        Self {
            record_id: Uuid::new_v4().to_string(),
            grant_id: grant_id.into(),
            lender_peer_id: lender_peer_id.into(),
            borrower_peer_id: borrower_peer_id.into(),
            lender_name: lender_name.into(),
            borrower_name: borrower_name.into(),
            provider_label: provider_label.into(),
            input_tokens,
            output_tokens,
            cached_tokens,
            estimated_usd,
            timestamp: Utc::now(),
        }
    }

    pub fn total_tokens(&self) -> u64 {
        self.input_tokens
            .saturating_add(self.output_tokens)
            .saturating_add(self.cached_tokens)
    }
}

/// Grow-only set CRDT of usage records gossiped across all peers in the squad.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScoreboardLedger {
    pub records: BTreeMap<String, UsageRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MemberScore {
    pub peer_id: String,
    pub display_name: String,
    pub donated_usd: f64,
    pub consumed_usd: f64,
    pub net_usd: f64,
    pub donated_tokens: u64,
    pub consumed_tokens: u64,
    pub turns_donated: u64,
    pub turns_consumed: u64,
}

impl ScoreboardLedger {
    pub fn insert(&mut self, record: UsageRecord) -> bool {
        if self.records.contains_key(&record.record_id) {
            return false;
        }
        self.records.insert(record.record_id.clone(), record);
        true
    }

    /// Idempotently merges records received from another peer via Iroh gossip.
    /// Returns the number of newly added records.
    pub fn merge(&mut self, incoming: impl IntoIterator<Item = UsageRecord>) -> usize {
        let mut added = 0;
        for rec in incoming {
            if self.insert(rec) {
                added += 1;
            }
        }
        added
    }

    pub fn all_records(&self) -> Vec<UsageRecord> {
        self.records.values().cloned().collect()
    }

    /// Computes the donor vs. freeloader leaderboard sorted by highest net contribution first.
    pub fn leaderboard(&self) -> Vec<MemberScore> {
        let mut by_peer: HashMap<String, MemberScore> = HashMap::new();

        for rec in self.records.values() {
            let tokens = rec.total_tokens();

            let lender = by_peer
                .entry(rec.lender_peer_id.clone())
                .or_insert_with(|| MemberScore {
                    peer_id: rec.lender_peer_id.clone(),
                    display_name: rec.lender_name.clone(),
                    donated_usd: 0.0,
                    consumed_usd: 0.0,
                    net_usd: 0.0,
                    donated_tokens: 0,
                    consumed_tokens: 0,
                    turns_donated: 0,
                    turns_consumed: 0,
                });
            lender.donated_usd += rec.estimated_usd;
            lender.donated_tokens = lender.donated_tokens.saturating_add(tokens);
            lender.turns_donated += 1;

            let borrower = by_peer
                .entry(rec.borrower_peer_id.clone())
                .or_insert_with(|| MemberScore {
                    peer_id: rec.borrower_peer_id.clone(),
                    display_name: rec.borrower_name.clone(),
                    donated_usd: 0.0,
                    consumed_usd: 0.0,
                    net_usd: 0.0,
                    donated_tokens: 0,
                    consumed_tokens: 0,
                    turns_donated: 0,
                    turns_consumed: 0,
                });
            borrower.consumed_usd += rec.estimated_usd;
            borrower.consumed_tokens = borrower.consumed_tokens.saturating_add(tokens);
            borrower.turns_consumed += 1;
        }

        let mut list: Vec<MemberScore> = by_peer
            .into_values()
            .map(|mut m| {
                m.net_usd = m.donated_usd - m.consumed_usd;
                m
            })
            .collect();

        list.sort_by(|a, b| {
            b.net_usd
                .partial_cmp(&a.net_usd)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.display_name.cmp(&b.display_name))
        });
        list
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gossip_merge_is_idempotent_and_ranks_donors_first() {
        let mut ledger_a = ScoreboardLedger::default();
        let mut ledger_b = ScoreboardLedger::default();

        let r1 = UsageRecord::new(
            "g1", "peer-jeremy", "peer-daniel", "Jeremy", "Daniel", "Claude", 10_000, 2_000, 50_000, 3.5,
        );
        let r2 = UsageRecord::new(
            "g2", "peer-gretzky", "peer-daniel", "Gretzky", "Daniel", "OpenCode", 5_000, 1_000, 0, 1.0,
        );

        ledger_a.insert(r1.clone());
        ledger_b.insert(r1);
        ledger_b.insert(r2);

        assert_eq!(ledger_a.merge(ledger_b.all_records()), 1);
        assert_eq!(ledger_a.merge(ledger_b.all_records()), 0);

        let board = ledger_a.leaderboard();
        assert_eq!(board.len(), 3);
        assert_eq!(board[0].display_name, "Jeremy");
        assert!((board[0].net_usd - 3.5).abs() < 1e-6);
        assert_eq!(board[2].display_name, "Daniel");
        assert!((board[2].net_usd + 4.5).abs() < 1e-6);
    }
}
