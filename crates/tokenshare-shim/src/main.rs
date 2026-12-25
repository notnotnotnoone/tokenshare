//! The command T3 Code runs for a borrowed plan. It passes messages to a friend's computer through
//! the local TokenShare app, and keeps the project in step through its git remote.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{anyhow, bail, Result};
use clap::Parser;
use futures_util::stream::{SplitSink, SplitStream};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines, Stdin, Stdout};
use tokio::net::TcpStream;
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

use tokenshare_core::acp;
use tokenshare_core::git_sync;
use tokenshare_core::protocol::{BorrowerToLenderFrame, LenderToBorrowerFrame};

const FAILED: i64 = -32029;

/// How long opening a thread waits for the project to upload. T3 Code gives up on the whole thing
/// after 90 seconds; the first prompt waits for the rest.
const OPENING_WAIT: Duration = Duration::from_secs(20);

#[derive(Parser, Debug)]
#[command(name = "tokenshare-shim", about = "Local ACP shim for T3 Code -> TokenShare P2P")]
struct Args {
    /// Borrowed grant ID configured in TokenShare.
    #[arg(long)]
    grant: String,

    /// Base URL of the local TokenShare daemon.
    #[arg(long, default_value = "http://127.0.0.1:4242")]
    daemon_url: String,

    /// Disable automatic shadow-ref Git sync.
    #[arg(long, default_value_t = false)]
    no_git_sync: bool,
}

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

/// A repository both computers can reach.
#[derive(Clone)]
struct Project {
    root: PathBuf,
    subfolder: String,
    remote_url: String,
}

impl Project {
    fn find(folder: &Path) -> Result<Self> {
        let (root, subfolder) = git_sync::repo_root(folder)
            .map_err(|_| anyhow!("this project isn't in git"))?;
        let remote_url = git_sync::shareable_remote_url(&root)
            .map_err(|_| anyhow!("this project has no git remote named origin"))?;
        Ok(Self { root, subfolder, remote_url })
    }
}

struct Shim {
    to_lender: SplitSink<Socket, Message>,
    from_lender: SplitStream<Socket>,
    stdout: Stdout,
    session_id: String,
    grant: String,
    shadow_ref: String,
    git_sync: bool,
    project: Option<Project>,
    /// Why the friend's computer can't see the project, until T3 Code has shown it.
    notice: Option<String>,
    /// Requests T3 Code is waiting on, with their method.
    pending: HashMap<Value, String>,
    /// Whether this is a chat, and not T3 Code testing the provider.
    in_chat: bool,
    /// Requests that failed while a chat was opening. The chat gets the reason as an answer.
    unopened: Vec<(Value, String)>,
    /// An upload that was still running when the thread opened.
    uploading: Option<JoinHandle<Result<String>>>,
    /// What the project looked like when the running turn started, and that turn's thread.
    turn: Option<(String, Option<String>)>,
    pushed: bool,
}

#[tokio::main]
async fn main() -> Result<()> {
    let args = Args::parse();
    let mut stdin = BufReader::new(tokio::io::stdin()).lines();
    match Shim::connect(&args).await {
        Ok(mut shim) => {
            let result = shim.run(&mut stdin).await;
            let unopened = std::mem::take(&mut shim.unopened);
            if let (Err(e), false) = (&result, unopened.is_empty()) {
                explain(&mut stdin, &format!("{e:#}"), unopened).await?;
            }
            shim.clean_up().await;
            result
        }
        Err(e) => {
            explain(&mut stdin, &format!("{e:#}"), Vec::new()).await?;
            std::process::exit(1);
        }
    }
}

/// T3 Code names its chats differently from its own tests of a provider.
fn is_chat(initialize: &Value) -> bool {
    initialize.pointer("/params/clientInfo/name").and_then(Value::as_str) == Some("t3-code")
}

/// Tells T3 Code why there is no session, and returns once it knows. In a chat it only shows
/// "Failed to open provider session" when opening fails, whatever the error says. So there the
/// thread opens, and the first message is answered with the reason. Anywhere else the first
/// request fails.
async fn explain(stdin: &mut Lines<BufReader<Stdin>>, why: &str, unopened: Vec<(Value, String)>) -> Result<()> {
    eprintln!("[tokenshare-shim] {why}");
    let mut stdout = tokio::io::stdout();
    let mut in_chat = !unopened.is_empty();
    for (id, method) in unopened {
        write_line(&mut stdout, &stand_in_reply(&id, &method).to_string()).await?;
    }
    while let Some(line) = stdin.next_line().await? {
        let request = serde_json::from_str::<Value>(&line).unwrap_or_default();
        let (Some(id), Some(method)) = (request.get("id"), acp::method(&request)) else {
            continue;
        };
        in_chat |= method == "initialize" && is_chat(&request);
        if !in_chat {
            return write_line(&mut stdout, &acp::error_reply(id, FAILED, why).to_string()).await;
        }
        if method != "session/prompt" {
            write_line(&mut stdout, &stand_in_reply(id, method).to_string()).await?;
            continue;
        }
        let thread = acp::session_id(&request).unwrap_or_default();
        let text = format!("**TokenShare couldn't open this:** {why}\n\nOnce that's sorted, send your message again.\n");
        write_line(&mut stdout, &chat_message(thread, &text).to_string()).await?;
        let done = json!({ "jsonrpc": "2.0", "id": id, "result": { "stopReason": "end_turn" } });
        write_line(&mut stdout, &done.to_string()).await?;
        // Ending now makes T3 Code open the thread again for the next message. Let it read first.
        tokio::time::sleep(Duration::from_secs(2)).await;
        break;
    }
    Ok(())
}

/// Just enough of an answer to let a chat open. A thread that exists keeps its own id, so it goes
/// on where it was once the friend's computer is back.
fn stand_in_reply(id: &Value, method: &str) -> Value {
    let result = match method {
        "initialize" => json!({ "protocolVersion": 1, "agentCapabilities": { "loadSession": true } }),
        "session/new" => json!({ "sessionId": format!("tokenshare-{}", std::process::id()) }),
        "session/load" | "session/resume" => json!({}),
        _ => return acp::error_reply(id, -32601, "Not available right now."),
    };
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

fn chat_message(thread: &str, text: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": {
            "sessionId": thread,
            "update": {
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": text }
            }
        }
    })
}

/// The error shows in a T3 Code thread, where any agent can pick it up from here.
fn how_to_diagnose(grant: &str) -> String {
    let name = if cfg!(windows) { "tokenshare.exe" } else { "tokenshare" };
    let command = std::env::current_exe().ok().and_then(|own| Some(own.parent()?.join(name)));
    let Some(command) = command.filter(|c| c.exists()) else {
        return String::new();
    };
    let call = if cfg!(windows) { "& " } else { "" };
    format!("\n\nTo diagnose: {call}\"{}\" doctor --grant {grant}", command.display())
}

async fn write_line(stdout: &mut Stdout, line: &str) -> Result<()> {
    stdout.write_all(line.as_bytes()).await?;
    stdout.write_all(b"\n").await?;
    stdout.flush().await?;
    Ok(())
}

impl Shim {
    async fn connect(args: &Args) -> Result<Self> {
        let base = args
            .daemon_url
            .replacen("http://", "ws://", 1)
            .replacen("https://", "wss://", 1);
        let url = format!("{}/ws/acp/{}", base.trim_end_matches('/'), args.grant);
        let (socket, _) = tokio_tungstenite::connect_async(&url)
            .await
            .map_err(|_| anyhow!("TokenShare isn't running on this computer. Open it, then try again.{}", how_to_diagnose(&args.grant)))?;
        let (to_lender, mut from_lender) = socket.split();

        let session_id = loop {
            match from_lender.next().await {
                Some(Ok(Message::Text(text))) => match serde_json::from_str(&text)? {
                    LenderToBorrowerFrame::Ready { session_id, .. } => break session_id,
                    // A limit that was reached is an answer, not something to repair.
                    LenderToBorrowerFrame::Denied { message, .. } => bail!(message),
                    LenderToBorrowerFrame::Error { message } => bail!("{message}{}", how_to_diagnose(&args.grant)),
                    _ => bail!("Your friend's TokenShare gave an unexpected answer. Update both apps."),
                },
                Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
                _ => bail!("The connection to your friend's computer closed.{}", how_to_diagnose(&args.grant)),
            }
        };
        Ok(Self {
            to_lender,
            from_lender,
            stdout: tokio::io::stdout(),
            shadow_ref: git_sync::shadow_ref_name(&session_id),
            session_id,
            grant: args.grant.clone(),
            git_sync: !args.no_git_sync,
            project: None,
            notice: None,
            pending: HashMap::new(),
            in_chat: false,
            unopened: Vec::new(),
            uploading: None,
            turn: None,
            pushed: false,
        })
    }

    async fn run(&mut self, stdin: &mut Lines<BufReader<Stdin>>) -> Result<()> {
        loop {
            tokio::select! {
                line = stdin.next_line() => match line {
                    Ok(Some(line)) => self.from_t3(line).await?,
                    _ => {
                        let _ = self.send(&BorrowerToLenderFrame::Close).await;
                        return Ok(());
                    }
                },
                message = self.from_lender.next() => {
                    if let Some(frame) = self.read(message).await? {
                        self.from_friend(frame).await?;
                    }
                }
            }
        }
    }

    async fn from_t3(&mut self, line: String) -> Result<()> {
        let Ok(message) = serde_json::from_str::<Value>(&line) else {
            return Ok(());
        };
        let method = acp::method(&message).unwrap_or_default().to_string();
        let thread = acp::session_id(&message).map(str::to_string);
        self.in_chat |= method == "initialize" && is_chat(&message);
        // Syncing resets the friend's copy, so never do it under a turn that is still running.
        let idle = !self.pending.values().any(|m| m == "session/prompt");

        if acp::opens_session(&method) && idle {
            let folder = message.pointer("/params/cwd").and_then(Value::as_str);
            self.find_project(folder.unwrap_or(".")).await;
            if let Err(e) = self.sync(thread.clone(), Some(OPENING_WAIT)).await {
                eprintln!("[tokenshare-shim] sync when opening: {e:#}");
            }
        }
        if method == "session/prompt" && idle {
            match self.sync(thread.clone(), None).await {
                Ok(snapshot) => self.turn = snapshot.map(|oid| (oid, thread.clone())),
                Err(e) => self.notice = Some(format!("{e:#}")),
            }
            if let (Some(why), Some(thread)) = (self.notice.take(), &thread) {
                let effect = "so your friend's computer is working without your latest files";
                self.show_notice(thread, &format!("{why}, {effect}")).await?;
            }
        }

        if let (Some(id), false) = (message.get("id"), method.is_empty()) {
            self.pending.insert(id.clone(), method.clone());
        }
        let subfolder = self
            .project
            .as_ref()
            .filter(|p| acp::opens_session(&method) && !p.subfolder.is_empty())
            .map(|p| p.subfolder.clone());
        self.send(&BorrowerToLenderFrame::AcpJsonRpc { line, subfolder }).await
    }

    async fn find_project(&mut self, folder: &str) {
        self.project = None;
        self.notice = None;
        if !self.git_sync {
            return;
        }
        let folder = PathBuf::from(folder);
        match tokio::task::spawn_blocking(move || Project::find(&folder)).await {
            Ok(Ok(project)) => self.project = Some(project),
            Ok(Err(e)) => self.notice = Some(format!("{e:#}")),
            Err(e) => self.notice = Some(e.to_string()),
        }
    }

    /// Puts the project, with its unsaved changes, on the friend's computer. An upload that takes
    /// longer than `wait` goes on by itself, and the next sync picks up after it.
    async fn sync(&mut self, thread: Option<String>, wait: Option<Duration>) -> Result<Option<String>> {
        let Some(project) = self.project.clone() else {
            return Ok(None);
        };
        let (root, session_id) = (project.root, self.session_id.clone());
        self.pushed = true;
        // Two uploads to the same place could finish in the wrong order.
        if let Some(earlier) = self.uploading.take() {
            let _ = earlier.await;
        }
        let mut upload = tokio::task::spawn_blocking(move || {
            git_sync::snapshot_and_push(&root, "origin", &session_id)
        });
        let pushed = match wait {
            None => upload.await,
            Some(wait) => match tokio::time::timeout(wait, &mut upload).await {
                Ok(pushed) => pushed,
                Err(_) => {
                    self.uploading = Some(upload);
                    bail!("the project is still uploading");
                }
            },
        };
        let commit_oid = pushed?.map_err(|e| anyhow!("your project couldn't be pushed to its git remote ({e:#})"))?;
        self.send(&BorrowerToLenderFrame::SyncBeforePrompt {
            shadow_ref: self.shadow_ref.clone(),
            commit_oid: commit_oid.clone(),
            git_remote_url: project.remote_url,
            acp_session_id: thread,
        })
        .await?;
        self.sync_result()
            .await?
            .map_err(|e| anyhow!("your friend's computer couldn't fetch this project ({e})"))?;
        Ok(Some(commit_oid))
    }

    /// Waits for the friend's computer to finish a sync, still passing on what the tool says.
    async fn sync_result(&mut self) -> Result<std::result::Result<Option<String>, String>> {
        loop {
            let message = self.from_lender.next().await;
            match self.read(message).await? {
                Some(LenderToBorrowerFrame::SyncAck { ok, new_commit_oid, error }) => {
                    return Ok(if ok { Ok(new_commit_oid) } else { Err(error.unwrap_or_default()) });
                }
                Some(LenderToBorrowerFrame::AcpJsonRpc { line }) => {
                    self.settle(&line);
                    write_line(&mut self.stdout, &line).await?;
                }
                _ => {}
            }
        }
    }

    /// Reads one message, ending the program if the friend's side has stopped.
    async fn read(
        &mut self,
        message: Option<Result<Message, tokio_tungstenite::tungstenite::Error>>,
    ) -> Result<Option<LenderToBorrowerFrame>> {
        let why = match message {
            Some(Ok(Message::Text(text))) => match serde_json::from_str(&text) {
                Ok(LenderToBorrowerFrame::Denied { message, .. }) => message,
                Ok(LenderToBorrowerFrame::Error { message }) => format!("{message}{}", how_to_diagnose(&self.grant)),
                Ok(frame) => return Ok(Some(frame)),
                Err(_) => return Ok(None),
            },
            Some(Ok(Message::Ping(_) | Message::Pong(_) | Message::Binary(_) | Message::Frame(_))) => {
                return Ok(None)
            }
            _ => format!("The connection to your friend's computer closed.{}", how_to_diagnose(&self.grant)),
        };
        for (id, method) in std::mem::take(&mut self.pending) {
            if self.in_chat && (method == "initialize" || acp::opens_session(&method)) {
                self.unopened.push((id, method));
                continue;
            }
            let reply = acp::error_reply(&id, FAILED, &why).to_string();
            write_line(&mut self.stdout, &reply).await?;
        }
        Err(anyhow!(why))
    }

    /// Notes that a request was answered. Returns its method.
    fn settle(&mut self, line: &str) -> Option<String> {
        let message = serde_json::from_str::<Value>(line).ok()?;
        if message.get("method").is_some() {
            return None;
        }
        self.pending.remove(message.get("id")?)
    }

    async fn from_friend(&mut self, frame: LenderToBorrowerFrame) -> Result<()> {
        let LenderToBorrowerFrame::AcpJsonRpc { line } = frame else {
            return Ok(());
        };
        let finished = self.settle(&line);
        // When an older thread won't load, T3 Code starts a new one by itself.
        if self.in_chat && finished.as_deref() == Some("session/new") {
            let reply: Value = serde_json::from_str(&line)?;
            if let Some(error) = reply.get("error") {
                self.unopened.push((reply["id"].clone(), "session/new".into()));
                let why = error["message"].as_str().unwrap_or("no reason given");
                bail!("The tool on your friend's computer wouldn't open a thread ({why}).");
            }
        }
        let turns_left = self.pending.values().any(|m| m == "session/prompt");
        if finished.as_deref() == Some("session/prompt") && !turns_left {
            // Before the answer goes out, so the files are there when T3 Code says it's done.
            if let Some((before, thread)) = self.turn.take() {
                if let Err(e) = self.bring_back_changes(before, thread.clone()).await {
                    if let Some(thread) = thread {
                        self.show_notice(&thread, &format!("{e:#}")).await?;
                    }
                }
            }
        }
        write_line(&mut self.stdout, &line).await
    }

    async fn bring_back_changes(&mut self, before: String, thread: Option<String>) -> Result<()> {
        let Some(root) = self.project.as_ref().map(|p| p.root.clone()) else {
            return Ok(());
        };
        self.send(&BorrowerToLenderFrame::SyncAfterPrompt {
            shadow_ref: self.shadow_ref.clone(),
            acp_session_id: thread,
        })
        .await?;
        let changed = self
            .sync_result()
            .await?
            .map_err(|e| anyhow!("the changes couldn't be sent back from your friend's computer ({e})"))?;
        if changed.is_some() {
            let shadow_ref = self.shadow_ref.clone();
            tokio::task::spawn_blocking(move || {
                git_sync::fetch_and_apply_diff(&root, "origin", &before, &shadow_ref)
            })
            .await?
            .map_err(|e| anyhow!("the changes couldn't be added to your files ({e:#})"))?;
        }
        Ok(())
    }

    /// Shows a line in the chat, the only place someone using T3 Code would see it.
    async fn show_notice(&mut self, thread: &str, why: &str) -> Result<()> {
        let text = format!("**TokenShare:** {why}.

");
        write_line(&mut self.stdout, &chat_message(thread, &text).to_string()).await
    }

    async fn send(&mut self, frame: &BorrowerToLenderFrame) -> Result<()> {
        self.to_lender.send(Message::Text(serde_json::to_string(frame)?)).await?;
        Ok(())
    }

    /// Takes the snapshot of unsaved work off the shared remote again.
    async fn clean_up(&mut self) {
        let _ = self.to_lender.close().await;
        let Some(project) = self.project.clone().filter(|_| self.pushed) else {
            return;
        };
        let session_id = self.session_id.clone();
        let delete = tokio::task::spawn_blocking(move || {
            git_sync::delete_remote_snapshot(&project.root, "origin", &session_id)
        });
        let _ = tokio::time::timeout(Duration::from_secs(20), delete).await;
    }
}
