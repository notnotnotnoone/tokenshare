//! What the `tokenshare` command may ask of the running app. It covers checking, setup and repair.
//! Making codes, changing limits and switching sharing on stay in the window, because friends'
//! prompts run on this computer and could start the command too.

use std::io::Write;
use std::path::Path;
use std::time::Duration;

use anyhow::{anyhow, bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use uuid::Uuid;

use tokenshare_core::quotas::BorrowedGrantQuotaState;
use tokenshare_core::t3_config::{default_t3_settings_path, repair_t3, T3Entry};

use crate::daemon::find_ticket;
use crate::p2p::{TokenShareNode, PEER_TIMEOUT};
use crate::state::{AppStore, PersistedState};
use crate::tools::{self, ToolCheck};

/// Web pages can reach the local port but can't read this key, so they can't change anything.
pub const KEY_HEADER: &str = "x-tokenshare-key";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "do", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum LocalRequest {
    /// Starts a tool the way a friend's session would, and remembers how it went.
    TestTool { id: String },
    InstallClaudeAddon,
    /// Adds or corrects TokenShare's entries in T3 Code. All of them when `grant` is `None`.
    RepairT3 { grant: Option<String> },
    Background { keep_running: Option<bool>, start_with_computer: Option<bool> },
    /// Whether the friend behind a grant or squad pool answers.
    AskFriend { id: String },
}

/// What came back from the friend behind a borrowed tool.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FriendAnswer {
    pub quota: Option<BorrowedGrantQuotaState>,
    pub error: Option<String>,
    /// Whether this computer has a relay, without which friends usually can't be found.
    pub connected_here: bool,
}

/// Reads this computer's key, making it the first time.
pub fn local_key(data_dir: &Path) -> Result<String> {
    let path = data_dir.join("local.key");
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    match options.open(&path) {
        Ok(mut file) => {
            let key = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
            file.write_all(key.as_bytes())?;
            Ok(key)
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            let key = std::fs::read_to_string(&path)?;
            if key.len() < 32 {
                bail!("{} is damaged. Delete it and restart TokenShare.", path.display());
            }
            Ok(key)
        }
        Err(e) => Err(e).with_context(|| format!("create {}", path.display())),
    }
}

/// Does what was asked. `node` is `None` when the app is closed and the command works alone.
pub async fn perform(store: &AppStore, node: Option<&TokenShareNode>, request: LocalRequest) -> Result<Value> {
    Ok(match request {
        LocalRequest::TestTool { id } => json!(test_tool(store, &id).await?),
        LocalRequest::InstallClaudeAddon => {
            tools::install_claude_helper(&store.data_dir).await?;
            Value::Null
        }
        LocalRequest::RepairT3 { grant } => json!(repair(store, grant.as_deref()).await?),
        LocalRequest::Background { keep_running, start_with_computer } => {
            set_background(store, keep_running, start_with_computer).await?;
            Value::Null
        }
        LocalRequest::AskFriend { id } => {
            let node = node.context("Open TokenShare first. Friends can only be reached while it runs.")?;
            json!(ask_friend(node, &id).await)
        }
    })
}

pub async fn test_tool(store: &AppStore, id: &str) -> Result<ToolCheck> {
    let provider = {
        let state = store.inner.read().await;
        let found = state.local_providers.iter().find(|p| p.id == id);
        found.cloned().with_context(|| format!("There's no tool called {id}."))?
    };
    let check = tools::check_tool(&provider, &store.data_dir).await;
    store.inner.write().await.tool_checks.insert(provider.id, check.clone());
    store.save().await?;
    Ok(check)
}

pub async fn set_background(store: &AppStore, keep: Option<bool>, start: Option<bool>) -> Result<()> {
    if let Some(keep) = keep {
        store.inner.write().await.keep_running = keep;
        store.save().await?;
    }
    if let Some(start) = start {
        let autostart = store.autostart.get().context("Open TokenShare first to change this.")?;
        autostart(Some(start)).map_err(|e| anyhow!(e))?;
    }
    Ok(())
}

/// Everything this computer borrows that belongs in T3 Code.
pub fn t3_entries(state: &PersistedState) -> Vec<T3Entry> {
    let now = chrono::Utc::now();
    let live = state.borrowed_grants.iter().filter(|b| {
        let ends = b.quota.expires_at.or(b.ticket.policy.expires_at);
        !b.quota.revoked && ends.is_none_or(|at| at > now)
    });
    let friends = live.map(|b| T3Entry {
        provider_id: b.ticket.provider_instance_id.clone(),
        display_name: b.ticket.display_name.clone(),
        grant_id: b.ticket.grant_id.clone(),
    });
    let pools = state.squads.iter().flat_map(|squad| {
        squad.t3_tools.iter().map(|tool| T3Entry {
            provider_id: squad.pool_id(tool),
            display_name: format!("{tool} ({})", squad.name),
            grant_id: squad.pool_id(tool),
        })
    });
    friends.chain(pools).collect()
}

async fn repair(store: &AppStore, grant: Option<&str>) -> Result<Vec<String>> {
    let settings = default_t3_settings_path().context("There's no home folder to look for T3 Code in.")?;
    let shim = store.shim_path.get().filter(|p| p.exists());
    let shim = shim.context("TokenShare's connector is missing. Reinstall TokenShare.")?;
    let (mut entries, port) = {
        let state = store.inner.read().await;
        (t3_entries(&state), state.daemon_port)
    };
    if let Some(grant) = grant {
        entries.retain(|e| e.grant_id == grant);
        if entries.is_empty() {
            bail!("There's no borrowed tool {grant}, or its code has ended.");
        }
    }
    let changed = repair_t3(&settings, &entries, shim, port)?;
    let mut state = store.inner.write().await;
    for borrowed in &mut state.borrowed_grants {
        borrowed.t3_configured |= entries.iter().any(|e| e.grant_id == borrowed.ticket.grant_id);
    }
    drop(state);
    store.save().await?;
    Ok(changed)
}

async fn ask_friend(node: &TokenShareNode, id: &str) -> FriendAnswer {
    let connected_here = node.contact().await.is_ok_and(|(relay, _)| relay.is_some());
    let answer = match find_ticket(node, id).await {
        Err(why) => Err(why),
        Ok(ticket) => match tokio::time::timeout(PEER_TIMEOUT, node.ping_grant_quota(&ticket)).await {
            Ok(answer) => answer.map_err(|e| format!("{e:#}")),
            Err(_) => Err(format!("No answer in {} seconds.", PEER_TIMEOUT.as_secs())),
        },
    };
    let (quota, error) = match answer {
        Ok(quota) => (Some(quota), None),
        Err(why) => (None, Some(why)),
    };
    FriendAnswer { quota, error, connected_here }
}

/* The command's side */

/// Asks the running app to do something.
pub async fn ask_app(data_dir: &Path, port: u16, request: &LocalRequest) -> Result<Value> {
    let key = local_key(data_dir)?;
    let (status, body) = http(port, "POST", "/local", &[(KEY_HEADER, &key)], &serde_json::to_string(request)?)
        .await
        .context("TokenShare stopped answering")?;
    let body: Value = serde_json::from_str(&body).unwrap_or_default();
    match status {
        200 => Ok(body["ok"].clone()),
        404 => bail!("The TokenShare that is open is an older version. Quit it and open the new one."),
        _ => bail!("{}", body["error"].as_str().unwrap_or("TokenShare refused without saying why.")),
    }
}

/// What answers on TokenShare's port.
#[derive(Debug, Clone, PartialEq)]
pub enum OnPort {
    TokenShare { version: Option<String> },
    SomethingElse,
    Nothing,
}

pub async fn who_answers(port: u16) -> OnPort {
    let Ok(Ok(_)) = tokio::time::timeout(Duration::from_secs(2), TcpStream::connect(("127.0.0.1", port))).await
    else {
        return OnPort::Nothing;
    };
    let asked = tokio::time::timeout(Duration::from_secs(3), http(port, "GET", "/health", &[], "")).await;
    let Ok(Ok((200, body))) = asked else {
        return OnPort::SomethingElse;
    };
    match serde_json::from_str::<Value>(&body) {
        Ok(health) if health["nodeId"].is_string() => OnPort::TokenShare {
            version: health["version"].as_str().map(str::to_string),
        },
        _ => OnPort::SomethingElse,
    }
}

/// A plain request to this computer. The answers are small and always say how long they are.
async fn http(port: u16, method: &str, path: &str, headers: &[(&str, &str)], body: &str) -> Result<(u16, String)> {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await?;
    let mut request = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\
         Content-Type: application/json\r\nContent-Length: {}\r\n",
        body.len()
    );
    for (name, value) in headers {
        request.push_str(&format!("{name}: {value}\r\n"));
    }
    stream.write_all(format!("{request}\r\n{body}").as_bytes()).await?;
    let mut answer = Vec::new();
    // Something else on the port could send without end.
    stream.take(4_000_000).read_to_end(&mut answer).await?;
    let answer = String::from_utf8_lossy(&answer);
    let (head, body) = answer.split_once("\r\n\r\n").context("not an HTTP answer")?;
    let status = head.split(' ').nth(1).and_then(|s| s.parse().ok()).context("no HTTP status")?;
    Ok((status, body.to_string()))
}
