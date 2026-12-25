use anyhow::{bail, Context, Result};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::{Deserialize, Serialize};

use crate::grant::GrantPolicy;

pub const TICKET_PREFIX: &str = "TS-";

/// Self-contained P2P invite ticket shared by a lender (`TS-<base64url>`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GrantTicket {
    pub version: u8,
    pub grant_id: String,
    pub provider_instance_id: String,
    pub display_name: String,
    pub lender_name: String,
    pub lender_node_id: String,
    /// Optional Iroh relay URL to accelerate P2P NAT traversal.
    pub lender_relay_url: Option<String>,
    /// Optional direct socket addresses (`ip:port`) observed by the lender.
    #[serde(default)]
    pub lender_direct_addrs: Vec<String>,
    pub secret: String,
    pub policy: GrantPolicy,
}

impl GrantTicket {
    pub fn encode(&self) -> Result<String> {
        let json = serde_json::to_vec(self).context("serialize grant ticket")?;
        Ok(format!("{}{}", TICKET_PREFIX, URL_SAFE_NO_PAD.encode(json)))
    }

    pub fn decode(raw: &str) -> Result<Self> {
        let trimmed = raw.trim();
        let payload = trimmed
            .strip_prefix(TICKET_PREFIX)
            .ok_or_else(|| anyhow::anyhow!("ticket must start with '{}'", TICKET_PREFIX))?;
        let bytes = URL_SAFE_NO_PAD
            .decode(payload)
            .context("invalid base64url ticket payload")?;
        let ticket: Self = serde_json::from_slice(&bytes).context("invalid ticket JSON")?;
        if ticket.version != 1 {
            bail!("unsupported ticket version {}", ticket.version);
        }
        if ticket.grant_id.is_empty() || ticket.secret.is_empty() || ticket.lender_node_id.is_empty()
        {
            bail!("ticket is missing required fields");
        }
        Ok(ticket)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::grant::PolicyMode;

    #[test]
    fn ticket_round_trips_cleanly() {
        let ticket = GrantTicket {
            version: 1,
            grant_id: "grant-123".into(),
            provider_instance_id: "ts-jeremy-claude-abc123".into(),
            display_name: "Jeremy's Claude".into(),
            lender_name: "Jeremy".into(),
            lender_node_id: "node-abc".into(),
            lender_relay_url: Some("https://use1-1.relay.iroh.network./".into()),
            lender_direct_addrs: vec!["192.168.1.5:51234".into()],
            secret: "super-secret".into(),
            policy: GrantPolicy {
                mode: PolicyMode::Combined,
                max_cost_usd: Some(15.0),
                max_tokens: None,
                lender_min_remaining_pct: Some(25.0),
                window_secs: Some(18000),
            },
        };

        let encoded = ticket.encode().unwrap();
        assert!(encoded.starts_with("TS-"));
        let decoded = GrantTicket::decode(&encoded).unwrap();
        assert_eq!(ticket, decoded);
    }

    #[test]
    fn invalid_prefix_is_rejected() {
        assert!(GrantTicket::decode("VS-abc").is_err());
    }
}
