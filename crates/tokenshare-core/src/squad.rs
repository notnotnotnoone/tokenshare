//! A squad: friends who put parts of their plans in a pool that everyone in it can use.
//!
//! There is no server. Each member keeps a copy of the whole squad and swaps it with the others.

use std::collections::{BTreeMap, HashMap};

use anyhow::{bail, Result};
use chrono::{DateTime, Duration, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::git_sync::is_valid_session_id as is_plain_id;
use crate::grant::{sanitize_t3_id, PlanShare};
use crate::ticket::{decode_payload, encode_payload, MAX_ADDRS};

pub const SQUAD_PREFIX: &str = "SQ-";
const MAX_MEMBERS: usize = 64;
const MAX_SHARES: usize = 32;
const MAX_USERS: usize = 16;
const MAX_NAME: usize = 40;

/// Someone running on a share now.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PoolUser {
    pub peer_id: String,
    pub name: String,
    pub since: DateTime<Utc>,
}

/// Why a share can't be used now.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ShareStop {
    Paused,
    /// The squad used all of it.
    Used,
    /// The owner's plan has nothing left, however much of the share the squad used.
    PlanEmpty,
    Unreadable,
    /// From a newer version.
    #[serde(other)]
    Other,
}

/// Something one member put in the pool, with what another member needs to use it.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SharedSlice {
    pub grant_id: String,
    pub secret: String,
    pub tool: String,
    #[serde(default)]
    pub plan_share: Option<PlanShare>,
    #[serde(default)]
    pub max_cost_usd: Option<f64>,
    #[serde(default)]
    pub expires_at: Option<DateTime<Utc>>,
    pub used_percent: f64,
    /// The part of `used_percent` that went on the owner's own use, not the squad's.
    #[serde(default)]
    pub owner_used_percent: f64,
    #[serde(default)]
    pub stopped: Option<ShareStop>,
    #[serde(default)]
    pub users: Vec<PoolUser>,
    #[serde(default)]
    pub resets_at: Option<DateTime<Utc>>,
}

impl SharedSlice {
    pub fn expired(&self, now: DateTime<Utc>) -> bool {
        self.expires_at.is_some_and(|at| at <= now)
    }

    /// How much is left, to compare shares. Plan points and dollars count alike.
    pub fn left(&self) -> f64 {
        let size = self.plan_share.map(|s| s.percent).or(self.max_cost_usd).unwrap_or(0.0);
        size * (100.0 - self.used_percent).max(0.0) / 100.0
    }

    fn is_sound(&self) -> bool {
        is_plain_id(&self.grant_id)
            && is_plain_id(&self.secret)
            && !self.tool.trim().is_empty()
            && self.used_percent.is_finite()
            && self.owner_used_percent.is_finite()
            && self.plan_share.is_none_or(|s| s.percent > 0.0 && s.percent <= 100.0)
            && self.max_cost_usd.is_none_or(|c| c.is_finite() && c > 0.0)
    }
}

/// What one member says about themselves. Only they may change it.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MemberRecord {
    pub name: String,
    #[serde(default)]
    pub relay_url: Option<String>,
    #[serde(default)]
    pub direct_addrs: Vec<String>,
    #[serde(default)]
    pub shares: Vec<SharedSlice>,
    #[serde(default)]
    pub left: bool,
    #[serde(default)]
    pub updated_at: DateTime<Utc>,
}

impl MemberRecord {
    /// Trims what another computer sent to something safe to store and show.
    fn cleaned(mut self) -> Self {
        self.name = short_name(&self.name);
        self.direct_addrs.truncate(MAX_ADDRS);
        self.shares.retain(SharedSlice::is_sound);
        self.shares.truncate(MAX_SHARES);
        for share in &mut self.shares {
            share.tool = short_name(&share.tool);
            share.used_percent = share.used_percent.clamp(0.0, 100.0);
            share.owner_used_percent = share.owner_used_percent.clamp(0.0, share.used_percent);
            share.users.retain(|u| is_plain_id(&u.peer_id));
            share.users.truncate(MAX_USERS);
            for user in &mut share.users {
                user.name = short_name(&user.name);
            }
        }
        self
    }
}

/// One line, short enough for a tile.
pub fn short_name(raw: &str) -> String {
    let clean: String = raw.chars().filter(|c| !c.is_control()).collect();
    clean.trim().chars().take(MAX_NAME).collect::<String>().trim_end().to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Squad {
    pub id: String,
    pub name: String,
    pub secret: String,
    /// By peer id. People who left stay here, so nobody's old copy brings them back.
    pub members: BTreeMap<String, MemberRecord>,
    /// Pools already added to T3 Code, by tool name.
    #[serde(default)]
    pub t3_tools: Vec<String>,
    /// The share last used from each pool, so its threads can be opened again.
    #[serde(default)]
    pub last_used: HashMap<String, String>,
}

impl Squad {
    pub fn new(name: &str) -> Self {
        Self {
            id: format!("squad-{}", &Uuid::new_v4().simple().to_string()[..12]),
            name: short_name(name),
            secret: Uuid::new_v4().simple().to_string(),
            members: BTreeMap::new(),
            t3_tools: Vec::new(),
            last_used: HashMap::new(),
        }
    }

    /// Takes in what another member knows. The newest word on each member wins, except on `me`:
    /// nobody else decides that. Returns whether anything changed.
    pub fn merge(
        &mut self,
        me: &str,
        incoming: BTreeMap<String, MemberRecord>,
        now: DateTime<Utc>,
    ) -> bool {
        let mut changed = false;
        for (peer, record) in incoming {
            if !is_plain_id(&peer) || record.updated_at > now + Duration::days(1) {
                continue;
            }
            if peer == me {
                // Others hold a later note from us, say from before a clock change. Outdate it.
                if let Some(own) = self.members.get_mut(me) {
                    if own.updated_at < record.updated_at {
                        own.updated_at = record.updated_at + Duration::milliseconds(1);
                        changed = true;
                    }
                }
                continue;
            }
            let newer = match self.members.get(&peer) {
                Some(known) => record.updated_at > known.updated_at,
                None => self.members.len() < MAX_MEMBERS,
            };
            if newer {
                self.members.insert(peer, record.cleaned());
                changed = true;
            }
        }
        changed
    }

    /// Replaces our own record if it says something new.
    pub fn update_own(&mut self, me: &str, mut record: MemberRecord, now: DateTime<Utc>) -> bool {
        if let Some(own) = self.members.get(me) {
            record.updated_at = own.updated_at;
            if *own == record {
                return false;
            }
            record.updated_at = now.max(own.updated_at + Duration::milliseconds(1));
        } else {
            record.updated_at = now;
        }
        self.members.insert(me.to_string(), record);
        true
    }

    /// Everyone still in the squad.
    pub fn present(&self) -> impl Iterator<Item = (&String, &MemberRecord)> {
        self.members.iter().filter(|(_, m)| !m.left)
    }

    /// The provider id a pool has in T3 Code.
    pub fn pool_id(&self, tool: &str) -> String {
        sanitize_t3_id(&format!("{}-{tool}", self.id))
    }

    /// Shares other members put in the pool with this id.
    pub fn shares_for<'a>(
        &'a self,
        me: &str,
        pool_id: &str,
        now: DateTime<Utc>,
    ) -> Vec<(&'a String, &'a MemberRecord, &'a SharedSlice)> {
        self.present()
            .filter(|(peer, _)| *peer != me)
            .flat_map(|(peer, m)| m.shares.iter().map(move |s| (peer, m, s)))
            .filter(|(_, _, s)| !s.expired(now) && self.pool_id(&s.tool) == pool_id)
            .collect()
    }

    /// Names of the tools other members offer, one per pool.
    pub fn offered_tools(&self, me: &str, now: DateTime<Utc>) -> Vec<String> {
        let mut pools = BTreeMap::new();
        for (_, m) in self.present().filter(|(peer, _)| *peer != me) {
            for share in m.shares.iter().filter(|s| !s.expired(now)) {
                pools.entry(self.pool_id(&share.tool)).or_insert_with(|| share.tool.clone());
            }
        }
        pools.into_values().collect()
    }
}

/// A squad code (`SQ-...`): enough to find the person who made it, and to be let in.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SquadInvite {
    pub version: u8,
    pub squad_id: String,
    pub name: String,
    pub secret: String,
    /// How many people were in the squad when the code was copied.
    pub members: usize,
    pub inviter_id: String,
    pub inviter_name: String,
    #[serde(default)]
    pub relay_url: Option<String>,
    #[serde(default)]
    pub direct_addrs: Vec<String>,
}

impl SquadInvite {
    pub fn encode(&self) -> Result<String> {
        encode_payload(SQUAD_PREFIX, self)
    }

    pub fn decode(text: &str) -> Result<Self> {
        let mut invite: Self = decode_payload(SQUAD_PREFIX, text)?;
        if invite.version != 1 {
            bail!("unsupported ticket version {}", invite.version);
        }
        invite.name = short_name(&invite.name);
        invite.inviter_name = short_name(&invite.inviter_name);
        invite.direct_addrs.truncate(MAX_ADDRS);
        let ids = [&invite.squad_id, &invite.secret, &invite.inviter_id];
        if invite.name.is_empty()
            || !invite.squad_id.starts_with("squad-")
            || !ids.iter().all(|id| is_plain_id(id))
        {
            bail!("ticket is missing required fields");
        }
        Ok(invite)
    }

    /// The squad as someone who just got this code knows it.
    pub fn into_squad(self) -> Squad {
        let inviter = MemberRecord {
            name: self.inviter_name,
            relay_url: self.relay_url,
            direct_addrs: self.direct_addrs,
            // Older than anything the inviter says themselves.
            ..Default::default()
        };
        Squad {
            id: self.squad_id,
            name: self.name,
            secret: self.secret,
            members: BTreeMap::from([(self.inviter_id, inviter)]),
            t3_tools: Vec::new(),
            last_used: HashMap::new(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::grant::PlanWindow;

    fn record(name: &str, updated_at: DateTime<Utc>) -> MemberRecord {
        MemberRecord { name: name.into(), updated_at, ..Default::default() }
    }

    fn slice(tool: &str, percent: f64) -> SharedSlice {
        SharedSlice {
            grant_id: "grant-1".into(),
            secret: "s".into(),
            tool: tool.into(),
            plan_share: Some(PlanShare { window: PlanWindow::Weekly, percent }),
            max_cost_usd: None,
            expires_at: None,
            used_percent: 25.0,
            owner_used_percent: 0.0,
            stopped: None,
            users: vec![],
            resets_at: None,
        }
    }

    #[test]
    fn only_you_can_change_your_own_record() {
        let now = Utc::now();
        let mut squad = Squad::new("Friends");
        squad.update_own("me", record("Me", now), now);
        let ahead = now + Duration::minutes(3);
        assert!(squad.merge("me", BTreeMap::from([("me".to_string(), record("Fake", ahead))]), now));
        assert_eq!(squad.members["me"].name, "Me");
        assert!(squad.members["me"].updated_at > ahead, "ours must win everywhere else too");

        let from = |r| BTreeMap::from([("bo".to_string(), r)]);
        assert!(squad.merge("me", from(record("Bo", now)), now));
        assert!(!squad.merge("me", from(record("Old", now - Duration::hours(1))), now));
        assert!(!squad.merge("me", from(record("Far", now + Duration::days(900))), now));
        assert_eq!(squad.members["bo"].name, "Bo");
        let gone = MemberRecord { left: true, ..record("Bo", now + Duration::seconds(1)) };
        assert!(squad.merge("me", from(gone), now));
        assert_eq!(squad.present().count(), 1);
    }

    #[test]
    fn drops_nonsense_from_other_computers() {
        let now = Utc::now();
        let mut squad = Squad::new("Friends");
        let mut bad = record(&"x".repeat(500), now);
        bad.shares = vec![slice("Claude Code", 40.0), slice("Claude Code", 900.0), slice("", 5.0)];
        bad.shares.push(SharedSlice { grant_id: "../up".into(), ..slice("OpenCode", 5.0) });
        squad.merge("me", BTreeMap::from([("bo".into(), bad.clone()), ("../up".into(), bad)]), now);
        assert_eq!(squad.members.len(), 1);
        assert_eq!(squad.members["bo"].name.len(), MAX_NAME);
        assert_eq!(squad.members["bo"].shares, [slice("Claude Code", 40.0)]);
        assert_eq!(squad.offered_tools("me", now), ["Claude Code"]);
        assert!(squad.offered_tools("bo", now).is_empty());
        assert_eq!(squad.members["bo"].shares[0].left(), 30.0);
    }

    #[test]
    fn a_share_from_another_version_still_reads() {
        let old = r#"{"grantId":"g","secret":"s","tool":"Claude Code","usedPercent":5.0}"#;
        let share: SharedSlice = serde_json::from_str(old).unwrap();
        assert!(share.users.is_empty() && share.stopped.is_none());
        let newer = r#"{"grantId":"g","secret":"s","tool":"Claude Code","usedPercent":5.0,"stopped":"holiday"}"#;
        let share: SharedSlice = serde_json::from_str(newer).unwrap();
        assert_eq!(share.stopped, Some(ShareStop::Other));
    }

    #[test]
    fn an_invite_round_trips() {
        let invite = SquadInvite {
            version: 1,
            squad_id: "squad-abc".into(),
            name: "The boys".into(),
            secret: "abc".into(),
            members: 3,
            inviter_id: "node".into(),
            inviter_name: "Bo".into(),
            relay_url: None,
            direct_addrs: vec![],
        };
        let text = format!("join us! {} see you", invite.encode().unwrap());
        assert_eq!(SquadInvite::decode(&text).unwrap(), invite);
        assert_eq!(invite.into_squad().members["node"].name, "Bo");
    }
}
