use anyhow::{bail, Context, Result};
use base64::alphabet::URL_SAFE;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::engine::{DecodePaddingMode, GeneralPurpose, GeneralPurposeConfig};
use base64::Engine;
use chrono::{DateTime, Utc};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::git_sync::is_valid_session_id as is_plain_id;
use crate::grant::GrantPolicy;

pub const TICKET_PREFIX: &str = "TS-";
pub(crate) const MAX_ADDRS: usize = 32;
const MAX_TOOLS: usize = 16;
const MAX_TEXT: usize = 256 * 1024;

/// Words after a code may be read as more of it, which leaves stray bits at the end.
const LENIENT: GeneralPurpose = GeneralPurpose::new(
    &URL_SAFE,
    GeneralPurposeConfig::new()
        .with_decode_allow_trailing_bits(true)
        .with_decode_padding_mode(DecodePaddingMode::RequireNone),
);

pub(crate) fn encode_payload(prefix: &str, value: &impl Serialize) -> Result<String> {
    let json = serde_json::to_vec(value).context("serialize grant ticket")?;
    Ok(format!("{prefix}{}", URL_SAFE_NO_PAD.encode(json)))
}

/// Finds a code in pasted text. Chat apps wrap codes in spaces, line breaks and backticks, and
/// people copy the words around them.
pub(crate) fn decode_payload<T: DeserializeOwned>(prefix: &str, text: &str) -> Result<T> {
    if text.len() > MAX_TEXT {
        bail!("invalid ticket JSON");
    }
    let mut problem = anyhow::anyhow!("ticket must start with '{prefix}'");
    for (at, _) in text.match_indices(prefix) {
        let mut letters: String = text[at + prefix.len()..]
            .chars()
            .filter(|c| !c.is_whitespace() && !matches!(c, '`' | '\u{200b}' | '\u{feff}'))
            .take_while(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
            .collect();
        if letters.len() % 4 == 1 {
            letters.pop();
        }
        let Ok(bytes) = LENIENT.decode(&letters) else {
            problem = anyhow::anyhow!("invalid base64url ticket payload");
            continue;
        };
        // Reads one value and ignores what follows it.
        match serde_json::Deserializer::from_slice(&bytes).into_iter::<T>().next() {
            Some(Ok(value)) => return Ok(value),
            _ => problem = anyhow::anyhow!("invalid ticket JSON"),
        }
    }
    Err(problem)
}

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

/// Version 2: one code for several tools of the same lender.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Bundle {
    version: u8,
    lender_name: String,
    lender_node_id: String,
    lender_relay_url: Option<String>,
    #[serde(default)]
    lender_direct_addrs: Vec<String>,
    policy: GrantPolicy,
    tools: Vec<BundledTool>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BundledTool {
    grant_id: String,
    provider_instance_id: String,
    display_name: String,
    secret: String,
    /// Set when the tools end at different times. Older versions show the first tool's.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    expires_at: Option<DateTime<Utc>>,
}

/// Makes one code from the tickets of one lender. They must share a policy,
/// except for when each one ends.
pub fn encode_tickets(tickets: &[GrantTicket]) -> Result<String> {
    let first = match tickets {
        [] => bail!("Grant not found"),
        [only] => return encode_payload(TICKET_PREFIX, only),
        [first, ..] => first.clone(),
    };
    let tools = tickets
        .iter()
        .map(|t| BundledTool {
            grant_id: t.grant_id.clone(),
            provider_instance_id: t.provider_instance_id.clone(),
            display_name: t.display_name.clone(),
            secret: t.secret.clone(),
            expires_at: t.policy.expires_at.filter(|_| t.policy.expires_at != first.policy.expires_at),
        })
        .collect();
    let bundle = Bundle {
        version: 2,
        lender_name: first.lender_name,
        lender_node_id: first.lender_node_id,
        lender_relay_url: first.lender_relay_url,
        lender_direct_addrs: first.lender_direct_addrs,
        policy: first.policy,
        tools,
    };
    encode_payload(TICKET_PREFIX, &bundle)
}

/// Reads a friend's code into one ticket per tool.
pub fn decode_tickets(text: &str) -> Result<Vec<GrantTicket>> {
    let value: Value = decode_payload(TICKET_PREFIX, text)?;
    let version = value.get("version").and_then(Value::as_u64).unwrap_or_default();
    let mut tickets: Vec<GrantTicket> = match version {
        1 => vec![serde_json::from_value(value).context("invalid ticket JSON")?],
        2 => {
            let bundle: Bundle = serde_json::from_value(value).context("invalid ticket JSON")?;
            let tools = bundle.tools.into_iter().take(MAX_TOOLS);
            tools
                .map(|t| GrantTicket {
                    version: 1,
                    grant_id: t.grant_id,
                    provider_instance_id: t.provider_instance_id,
                    display_name: t.display_name,
                    lender_name: bundle.lender_name.clone(),
                    lender_node_id: bundle.lender_node_id.clone(),
                    lender_relay_url: bundle.lender_relay_url.clone(),
                    lender_direct_addrs: bundle.lender_direct_addrs.clone(),
                    secret: t.secret,
                    policy: GrantPolicy {
                        expires_at: t.expires_at.or(bundle.policy.expires_at),
                        ..bundle.policy.clone()
                    },
                })
                .collect()
        }
        other => bail!("unsupported ticket version {other}"),
    };
    // The provider id is a key in T3 Code's settings. It must not name one of the user's own.
    let sound = |t: &GrantTicket| {
        is_plain_id(&t.grant_id)
            && t.provider_instance_id.starts_with("ts-")
            && !t.secret.is_empty()
            && !t.lender_node_id.is_empty()
    };
    if tickets.is_empty() || !tickets.iter().all(sound) {
        bail!("ticket is missing required fields");
    }
    for ticket in &mut tickets {
        ticket.lender_direct_addrs.truncate(MAX_ADDRS);
    }
    Ok(tickets)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::grant::{PlanShare, PlanWindow};

    fn ticket(id: &str) -> GrantTicket {
        GrantTicket {
            version: 1,
            grant_id: id.into(),
            provider_instance_id: format!("ts-{id}"),
            display_name: format!("Jeremy's {id}"),
            lender_name: "Jeremy".into(),
            lender_node_id: "node-abc".into(),
            lender_relay_url: Some("https://use1-1.relay.iroh.network./".into()),
            lender_direct_addrs: vec!["192.168.1.5:51234".into()],
            secret: format!("secret-{id}"),
            policy: GrantPolicy {
                plan_share: Some(PlanShare { window: PlanWindow::Session, percent: 30.0 }),
                ..Default::default()
            },
        }
    }

    #[test]
    fn one_code_carries_every_tool() {
        for ids in [&["claude"][..], &["claude", "opencode"]] {
            let tickets: Vec<_> = ids.iter().map(|id| ticket(id)).collect();
            let code = encode_tickets(&tickets).unwrap();
            assert!(code.starts_with("TS-"));
            assert_eq!(decode_tickets(&code).unwrap(), tickets);
        }
        // Each tool can end when its own limit resets.
        let mut tickets = [ticket("claude"), ticket("opencode")];
        for (ticket, at) in tickets.iter_mut().zip(["2026-01-01T10:00:00Z", "2026-01-01T12:00:00Z"]) {
            ticket.policy.expires_at = Some(at.parse().unwrap());
        }
        assert_eq!(decode_tickets(&encode_tickets(&tickets).unwrap()).unwrap(), tickets);
    }

    #[test]
    fn finds_a_code_in_a_messy_paste() {
        let tickets = [ticket("claude"), ticket("opencode")];
        let code = encode_tickets(&tickets).unwrap();
        let (a, b) = code.split_at(90);
        for end in ["", " thanks", " ok so paste it", "\nx", "` bye!"] {
            let text = format!("Not TS-this but `{a}\n  {b}{end}");
            assert_eq!(decode_tickets(&text).unwrap(), tickets, "{end:?}");
        }
    }

    #[test]
    fn codes_from_the_first_version_still_work() {
        let old = r#"{"version":1,"grantId":"grant-1","providerInstanceId":"ts-1","displayName":"Jo's Claude","lenderName":"Jo","lenderNodeId":"node","lenderRelayUrl":null,"secret":"s","policy":{"mode":"combined","maxCostUsd":15.0,"maxTokens":null,"lenderMinRemainingPct":25.0,"windowSecs":18000}}"#;
        let code = format!("TS-{}", URL_SAFE_NO_PAD.encode(old));
        let read = decode_tickets(&code).unwrap();
        assert_eq!(read[0].policy.max_cost_usd, Some(15.0));
        assert_eq!(read[0].policy.plan_share, None);
    }

    #[test]
    fn anything_else_is_rejected() {
        for bad in ["VS-abc", "TS-abc", ""] {
            assert!(decode_tickets(bad).is_err(), "{bad}");
        }
        assert!(encode_tickets(&[]).is_err());
        assert!(decode_tickets(&encode_tickets(&[ticket("../up")]).unwrap()).is_err());
    }
}
