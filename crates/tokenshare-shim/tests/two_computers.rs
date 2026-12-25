//! A borrower and a lender with a real shim, daemon, network connection, git remote and tool
//! process between them. The tool is a small Node.js script instead of a paid plan.

use std::path::Path;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use tempfile::TempDir;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};

use tokenshare_core::grant::{Grant, GrantPolicy, LocalProvider, PolicyMode, ProviderKind};
use tokenshare_core::ticket::GrantTicket;
use tokenshare_p2p::daemon::build_router;
use tokenshare_p2p::doctor::{try_borrowed, Status};
use tokenshare_p2p::p2p::{judge_grant, TokenShareNode};
use tokenshare_p2p::state::{AppStore, BorrowedGrant};

/// Lists its folder, edits `app.txt`, adds `made.txt`, and reports usage.
const TOOL: &str = r#"
const fs = require("fs"), path = require("path"), folders = {};
const say = m => console.log(JSON.stringify({ jsonrpc: "2.0", ...m }));
console.error("x".repeat(300000));
require("readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") return say({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } } } });
  if (method === "session/new" || method === "session/load") {
    if (!fs.existsSync(params.cwd)) return say({ id, error: { code: -32602, message: "no such folder" } });
    const sessionId = params.sessionId ?? "thread-" + process.pid;
    folders[sessionId] = params.cwd;
    return say({ id, result: { sessionId } });
  }
  if (method === "session/prompt") {
    const cwd = folders[params.sessionId], app = path.join(cwd, "app.txt");
    const before = fs.existsSync(app) ? fs.readFileSync(app, "utf8") : "missing";
    if (before !== "missing") fs.appendFileSync(app, "from the tool\n");
    fs.writeFileSync(path.join(cwd, "made.txt"), "made\n");
    say({ method: "session/update", params: { sessionId: params.sessionId, update: { saw: before, cwd, file: path.join(cwd, "made.txt") } } });
    return say({ id, result: { stopReason: "end_turn", usage: { inputTokens: 1000, outputTokens: 1000 } } });
  }
  say({ id, error: { code: -32601, message: "reached the tool: " + method } });
});
"#;

async fn git(folder: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .current_dir(folder)
        .args(["-c", "user.name=T", "-c", "user.email=t@t", "-c", "core.autocrlf=false"])
        .args(args)
        .output()
        .await
        .unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

/// T3 Code's side of a shim.
struct T3 {
    child: Child,
    stdin: ChildStdin,
    stdout: Lines<BufReader<ChildStdout>>,
    next_id: u32,
}

impl T3 {
    fn start(grant: &str, port: u16) -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_tokenshare-shim"))
            .args(["--grant", grant, "--daemon-url", &format!("http://127.0.0.1:{port}")])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        Self {
            stdin: child.stdin.take().unwrap(),
            stdout: BufReader::new(child.stdout.take().unwrap()).lines(),
            child,
            next_id: 0,
        }
    }

    /// Sends a request. Returns the messages before its reply, and the reply.
    async fn ask(&mut self, method: &str, params: Value) -> (Vec<Value>, Value) {
        self.next_id += 1;
        let request = json!({ "jsonrpc": "2.0", "id": self.next_id, "method": method, "params": params });
        self.stdin.write_all(format!("{request}\n").as_bytes()).await.unwrap();
        let mut before = Vec::new();
        loop {
            let line = tokio::time::timeout(Duration::from_secs(60), self.stdout.next_line());
            let line = line.await.expect("no answer in a minute").unwrap().expect("the shim closed");
            let message: Value = serde_json::from_str(&line).unwrap();
            if message["id"] == json!(self.next_id) {
                return (before, message);
            }
            before.push(message);
        }
    }

    async fn open(&mut self, folder: &Path) -> String {
        self.ask("initialize", json!({ "protocolVersion": 1 })).await;
        let (_, opened) = self.ask("session/new", json!({ "cwd": folder, "mcpServers": [] })).await;
        opened["result"]["sessionId"].as_str().unwrap_or_else(|| panic!("{opened}")).to_string()
    }

    async fn prompt(&mut self, thread: &str) -> (Vec<Value>, Value) {
        let text = json!([{ "type": "text", "text": "go" }]);
        self.ask("session/prompt", json!({ "sessionId": thread, "prompt": text })).await
    }

    async fn close(mut self) {
        drop(self.stdin);
        self.child.wait().await.unwrap();
    }
}

struct Pair {
    root: TempDir,
    lender: TokenShareNode,
    grant: Grant,
    ticket: GrantTicket,
    port: u16,
}

impl Pair {
    async fn new() -> Self {
        let root = TempDir::new().unwrap();
        let script = root.path().join("tool.js");
        std::fs::write(&script, TOOL).unwrap();

        let policy = GrantPolicy {
            mode: PolicyMode::Combined,
            max_cost_usd: Some(20.0),
            max_tokens: None,
            lender_min_remaining_pct: None,
            window_secs: None,
            ..Default::default()
        };
        let grant = Grant::new("Lee", "Bo", "Tool", "tool", policy);
        let store = AppStore::load(Some(root.path().join("lender"))).unwrap();
        {
            let mut state = store.inner.write().await;
            state.issued_grants.push(grant.clone());
            state.local_providers = vec![LocalProvider {
                id: "tool".into(),
                display_name: "Tool".into(),
                kind: ProviderKind::CustomAcp,
                command_path: "node".into(),
                command_args: vec![script.to_str().unwrap().into()],
                enabled: true,
            }];
        }
        let lender = TokenShareNode::bind(store).await.unwrap();
        let ticket = lender.create_ticket_for_grant(&grant).await.unwrap();

        let (_, quota) = judge_grant(&lender.store, &*lender.store.inner.read().await, &grant);
        let store = AppStore::load(Some(root.path().join("borrower"))).unwrap();
        store.inner.write().await.borrowed_grants.push(BorrowedGrant {
            ticket: ticket.clone(),
            quota,
            t3_configured: false,
            added_at: chrono::Utc::now(),
        });
        let borrower = Arc::new(TokenShareNode::bind(store).await.unwrap());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(listener, build_router(borrower)).await });

        Self { root, lender, grant, ticket, port }
    }

    fn t3(&self) -> T3 {
        T3::start(&self.grant.id, self.port)
    }

    /// Waits for the lender to notice that a session ended and tidy up after it.
    async fn settled(&self) {
        for _ in 0..200 {
            let copies = std::fs::read_dir(self.root.path().join("lender/worktrees"));
            let copies = copies.map_or(0, |c| c.count());
            if copies == 0 && self.lender.store.active_sessions.read().await.is_empty() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        panic!("the lender kept a project copy or a session");
    }
}

#[tokio::test]
async fn a_friends_tool_edits_the_borrowers_project_and_nothing_else() {
    let pair = Pair::new().await;
    let remote = pair.root.path().join("remote.git");
    let project = pair.root.path().join("project");
    std::fs::create_dir_all(&remote).unwrap();
    git(&remote, &["init", "--bare"]).await;
    git(pair.root.path(), &["clone", remote.to_str().unwrap(), "project"]).await;
    git(&project, &["config", "core.autocrlf", "false"]).await;
    std::fs::write(project.join("app.txt"), "saved\n").unwrap();
    git(&project, &["add", "-A"]).await;
    git(&project, &["commit", "-m", "first"]).await;
    git(&project, &["push", "origin", "HEAD"]).await;
    std::fs::write(project.join("app.txt"), "saved\nnot saved\n").unwrap();
    let head = git(&project, &["rev-parse", "HEAD"]).await;

    let mut t3 = pair.t3();
    let thread = t3.open(&project).await;
    let (updates, done) = t3.prompt(&thread).await;
    assert_eq!(done["result"]["stopReason"], "end_turn", "{done}");
    let update = &updates[0]["params"]["update"];
    assert_eq!(update["saw"].as_str().unwrap().replace('\r', ""), "saved\nnot saved\n");
    assert_eq!(update["cwd"], json!(project), "paths point at the borrower's folder");

    // The files are in place by the time T3 Code hears the turn is done.
    let read = |name: &str| std::fs::read_to_string(project.join(name)).unwrap().replace('\r', "");
    assert_eq!(read("app.txt"), "saved\nnot saved\nfrom the tool\n");
    assert_eq!(read("made.txt"), "made\n");
    assert_eq!(git(&project, &["rev-parse", "HEAD"]).await, head);

    // The turn counts against the friend's limit.
    let used = pair.lender.store.inner.read().await.issued_grants[0].usage.clone();
    assert!((used.used_cost_usd - 0.018).abs() < 1e-9, "{}", used.used_cost_usd);

    // The lender's own chats stay private.
    let (_, list) = t3.ask("session/list", json!({})).await;
    assert!(!list.to_string().contains("reached the tool"), "{list}");
    let (_, load) = t3.ask("session/load", json!({ "sessionId": "private", "cwd": project })).await;
    assert!(load["error"]["message"].as_str().unwrap().contains("Start a new one"), "{load}");

    // Pausing stops the next turn and says why.
    pair.lender.store.inner.write().await.lending_enabled = false;
    let (_, refused) = t3.prompt(&thread).await;
    assert!(refused["error"]["message"].as_str().unwrap().contains("paused"), "{refused}");
    pair.lender.store.inner.write().await.lending_enabled = true;

    // Afterwards neither the lender nor the shared remote keeps the unsaved work.
    t3.close().await;
    pair.settled().await;
    assert_eq!(git(&remote, &["for-each-ref", "refs/tokenshare"]).await, "");

    // The same thread opens again later, from a new process.
    let mut t3 = pair.t3();
    t3.ask("initialize", json!({ "protocolVersion": 1 })).await;
    let (_, load) = t3.ask("session/load", json!({ "sessionId": thread, "cwd": project })).await;
    assert_eq!(load["result"]["sessionId"], json!(thread), "{load}");
    let (_, done) = t3.prompt(&thread).await;
    assert_eq!(done["result"]["stopReason"], "end_turn", "{done}");
    assert_eq!(read("app.txt"), "saved\nnot saved\nfrom the tool\nfrom the tool\n");
    t3.close().await;
    pair.settled().await;
}

#[tokio::test]
async fn problems_are_explained_in_t3_code() {
    let pair = Pair::new().await;
    let plain = pair.root.path().join("plain");
    std::fs::create_dir_all(&plain).unwrap();

    // Without git the tool can't see the project, so the chat says so once.
    let mut t3 = pair.t3();
    let thread = t3.open(&plain).await;
    let (updates, done) = t3.prompt(&thread).await;
    assert_eq!(done["result"]["stopReason"], "end_turn", "{done}");
    let notice = updates[0].to_string();
    assert!(notice.contains("isn't in git"), "{notice}");
    let (updates, _) = t3.prompt(&thread).await;
    assert!(!updates[0].to_string().contains("isn't in git"));
    t3.close().await;
    pair.settled().await;

    // Trying the borrowed tool opens a session the same way, and costs nothing.
    let connector = Path::new(env!("CARGO_BIN_EXE_tokenshare-shim"));
    let checks = pair.root.path().join("checks");
    let tried = try_borrowed(connector, &checks, &pair.grant.id, pair.port).await;
    assert_eq!(tried.status, Status::Ok, "{tried:?}");
    pair.settled().await;

    // A tool that isn't there fails the first request with what to do.
    pair.lender.store.inner.write().await.local_providers[0].command_path = "no-such-tool".into();
    let (_, hello) = pair.t3().ask("initialize", json!({ "protocolVersion": 1 })).await;
    let message = hello["error"]["message"].as_str().unwrap();
    assert!(message.contains("Set up and test"), "{message}");
    let tried = try_borrowed(connector, &checks, &pair.grant.id, pair.port).await;
    assert!(tried.status == Status::Friend && tried.message_for_friend.is_some() && tried.detail.contains("Set up and test"), "{tried:?}");

    // So does TokenShare not running.
    let (_, hello) = T3::start(&pair.grant.id, 1).ask("initialize", json!({})).await;
    let message = hello["error"]["message"].as_str().unwrap();
    assert!(message.contains("isn't running"), "{message}");
}

/// T3 Code hides why a session wouldn't open, so a real chat gets the reason as an answer.
#[tokio::test]
async fn a_chat_says_why_it_cannot_open() {
    let pair = Pair::new().await;
    let chat = json!({ "protocolVersion": 1, "clientInfo": { "name": "t3-code", "version": "0.0.0" } });
    let plain = pair.root.path().join("plain");
    std::fs::create_dir_all(&plain).unwrap();
    let new = json!({ "cwd": plain, "mcpServers": [] });

    // Refused before anything opens.
    pair.lender.store.inner.write().await.lending_enabled = false;
    let mut t3 = pair.t3();
    let (_, hello) = t3.ask("initialize", chat.clone()).await;
    assert_eq!(hello["result"]["protocolVersion"], 1, "{hello}");
    let (_, opened) = t3.ask("session/new", new.clone()).await;
    let thread = opened["result"]["sessionId"].as_str().unwrap().to_string();
    let (said, done) = t3.prompt(&thread).await;
    assert_eq!(done["result"]["stopReason"], "end_turn", "{done}");
    assert_eq!(said[0]["params"]["sessionId"], json!(thread));
    assert!(said[0].to_string().contains("paused"), "{said:?}");
    // It ends itself, so the next message starts over and can work.
    tokio::time::timeout(Duration::from_secs(10), t3.child.wait()).await.unwrap().unwrap();

    // T3 Code's own test of the provider still fails, so it doesn't look ready.
    let test = json!({ "protocolVersion": 1, "clientInfo": { "name": "t3-code-provider-test" } });
    let (_, hello) = pair.t3().ask("initialize", test).await;
    assert!(hello["error"]["message"].as_str().unwrap().contains("paused"), "{hello}");
    pair.lender.store.inner.write().await.lending_enabled = true;

    // A tool that refuses to open a thread, such as one that is signed out.
    let script = pair.root.path().join("tool.js");
    let broken = TOOL.replace("if (!fs.existsSync(params.cwd))", "if (true)").replace("no such folder", "Please sign in");
    std::fs::write(&script, broken).unwrap();
    let mut t3 = pair.t3();
    t3.ask("initialize", chat.clone()).await;
    let (_, opened) = t3.ask("session/new", new.clone()).await;
    let thread = opened["result"]["sessionId"].as_str().unwrap_or_else(|| panic!("{opened}")).to_string();
    let (said, _) = t3.prompt(&thread).await;
    assert!(said[0].to_string().contains("Please sign in"), "{said:?}");

    // A tool that dies while opening.
    std::fs::write(&script, "process.stdin.once('data', () => process.exit(1))").unwrap();
    let mut t3 = pair.t3();
    t3.ask("initialize", chat).await;
    let (_, opened) = t3.ask("session/new", new).await;
    let thread = opened["result"]["sessionId"].as_str().unwrap_or_else(|| panic!("{opened}")).to_string();
    let (said, _) = t3.prompt(&thread).await;
    assert!(said[0].to_string().contains("stopped working"), "{said:?}");
}

/// T3 Code gives a session 90 seconds to open. A slow remote must not use them up.
#[tokio::test]
async fn a_slow_push_does_not_hold_up_opening() {
    let pair = Pair::new().await;
    let remote = pair.root.path().join("remote.git");
    let project = pair.root.path().join("project");
    std::fs::create_dir_all(&remote).unwrap();
    git(&remote, &["init", "--bare"]).await;
    git(pair.root.path(), &["clone", remote.to_str().unwrap(), "project"]).await;
    git(&project, &["config", "core.autocrlf", "false"]).await;
    std::fs::write(project.join("app.txt"), "saved\n").unwrap();
    git(&project, &["add", "-A"]).await;
    git(&project, &["commit", "-m", "first"]).await;
    // The first push takes 30 seconds. Later ones are quick.
    let hook = "#!/bin/sh\n[ -e \".git/slow\" ] || { : > \".git/slow\"; sleep 30; }\n";
    let path = project.join(".git/hooks/pre-push");
    std::fs::write(&path, hook).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    let mut t3 = pair.t3();
    let began = std::time::Instant::now();
    let thread = t3.open(&project).await;
    assert!(began.elapsed() < Duration::from_secs(28), "took {:?}", began.elapsed());

    // The prompt waits for the project, so the tool still sees it.
    let (updates, done) = t3.prompt(&thread).await;
    assert_eq!(done["result"]["stopReason"], "end_turn", "{done}");
    let saw = &updates[0]["params"]["update"]["saw"];
    assert_eq!(saw.as_str().unwrap_or_else(|| panic!("{updates:?}")).replace('\r', ""), "saved\n");
    t3.close().await;
    pair.settled().await;
}

/// The code was made before the restart, so its direct addresses are dead and only the relay in it
/// can find the lender. Needs the internet: `cargo test -p tokenshare-shim -- --ignored`
#[tokio::test]
#[ignore]
async fn an_old_code_works_after_the_lender_restarts() {
    let pair = Pair::new().await;
    assert!(pair.ticket.lender_relay_url.is_some(), "the code has no relay in it");
    pair.lender.store.save().await.unwrap();
    pair.lender.endpoint.close().await;

    let store = AppStore::load(Some(pair.root.path().join("lender"))).unwrap();
    let restarted = TokenShareNode::bind(store).await.unwrap();
    assert_eq!(restarted.node_id_string(), pair.ticket.lender_node_id);
    let new_code = restarted.create_ticket_for_grant(&pair.grant).await.unwrap();
    assert_ne!(new_code.lender_direct_addrs, pair.ticket.lender_direct_addrs);

    let other = AppStore::load(Some(pair.root.path().join("other"))).unwrap();
    let other = TokenShareNode::bind(other).await.unwrap();
    let quota = tokio::time::timeout(Duration::from_secs(60), other.ping_grant_quota(&pair.ticket));
    assert!(quota.await.expect("no answer in a minute").unwrap().online);
}
