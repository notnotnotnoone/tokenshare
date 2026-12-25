//! Runs the real command against a throwaway TokenShare folder and T3 Code settings.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::{json, Value};
use tempfile::TempDir;
use tokio::process::Command;

use tokenshare_p2p::daemon::serve_daemon;
use tokenshare_p2p::p2p::TokenShareNode;
use tokenshare_p2p::state::AppStore;

/// Opens a session like a real tool. Needs Node.js, like the other tests.
const TOOL: &str = r#"require("readline").createInterface({input:process.stdin}).on("line",l=>{const m=JSON.parse(l);
console.log(JSON.stringify({jsonrpc:"2.0",id:m.id,result:m.method==="initialize"?{protocolVersion:1}:{sessionId:"s"}}))})"#;

struct Computer {
    root: TempDir,
    port: u16,
}

impl Computer {
    fn new() -> Self {
        let root = TempDir::new().unwrap();
        let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let script = root.path().join("tool.js");
        std::fs::write(&script, TOOL).unwrap();
        std::fs::create_dir_all(root.path().join("t3/userdata")).unwrap();
        std::fs::create_dir_all(root.path().join("ts")).unwrap();
        let secret = format!("TS-{}", "x7Kq2mXr91Tb".repeat(10));
        let policy = json!({ "mode": "combined", "maxCostUsd": 5.0, "maxTokens": null, "lenderMinRemainingPct": null, "windowSecs": null });
        let state = json!({
            "displayName": "Lee", "lendingEnabled": true, "daemonPort": port, "lenderRemainingPct": 80.0,
            "localProviders": [{ "id": "tool", "displayName": "Tool", "kind": "customAcp", "commandPath": "node", "commandArgs": [script], "enabled": true }],
            "issuedGrants": [],
            "borrowedGrants": [{
                "ticket": { "version": 1, "grantId": "g-1", "providerInstanceId": "ts-jo", "displayName": "Jo's Claude Code", "lenderName": "Jo",
                    "lenderNodeId": "not-a-node", "lenderRelayUrl": null, "secret": secret, "policy": policy },
                "quota": { "grantId": "g-1", "providerInstanceId": "ts-jo", "displayName": "Jo's Claude Code", "policyMode": "combined",
                    "usedPercent": 3.0, "lenderRemainingPct": null, "lenderFloorPct": null, "resetsAt": null, "online": true, "revoked": false },
                "t3Configured": false, "addedAt": "2026-01-01T00:00:00Z"
            }],
            "ledger": { "records": {} }
        });
        std::fs::write(root.path().join("ts/state.json"), state.to_string()).unwrap();
        Self { root, port }
    }

    fn data(&self) -> PathBuf {
        self.root.path().join("ts")
    }

    fn state(&self) -> Value {
        read(&self.data().join("state.json"))
    }

    fn t3(&self) -> PathBuf {
        self.root.path().join("t3/userdata/settings.json")
    }

    async fn run(&self, args: &[&str]) -> (i32, String, String) {
        let out = Command::new(env!("CARGO_BIN_EXE_tokenshare"))
            .args(args)
            .env("TOKENSHARE_HOME", self.data())
            .env("T3CODE_HOME", self.root.path().join("t3"))
            .output()
            .await
            .unwrap();
        let text = |b: &[u8]| String::from_utf8_lossy(b).into_owned();
        (out.status.code().unwrap(), text(&out.stdout), text(&out.stderr))
    }
}

fn read(path: &Path) -> Value {
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

fn status<'a>(report: &'a Value, id: &str) -> &'a str {
    let checks = report["checks"].as_array().unwrap();
    let found = checks.iter().find(|c| c["id"] == id).unwrap_or_else(|| panic!("no {id} in {report}"));
    found["status"].as_str().unwrap()
}

/// `repair-t3` needs the connector beside the command, as it is once installed.
fn connector_is_built() -> bool {
    let name = if cfg!(windows) { "tokenshare-shim.exe" } else { "tokenshare-shim" };
    Path::new(env!("CARGO_BIN_EXE_tokenshare")).with_file_name(name).exists()
}

#[tokio::test]
async fn sets_up_while_the_app_is_closed() {
    let pc = Computer::new();
    let before = pc.state();
    let (code, out, _) = pc.run(&["doctor", "--json"]).await;
    let report: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(code, 1);
    assert_eq!((status(&report, "app"), status(&report, "tool:tool")), ("fail", "fail"));
    assert_eq!(status(&report, "friend:g-1"), "unknown");
    assert!(!out.contains("x7Kq2mXr91Tb"), "the report shows a secret");
    assert_eq!(pc.state(), before, "looking must not change anything");
    assert!(!pc.t3().exists());

    let (_, out, err) = pc.run(&["setup", "--goal", "share", "--keep-running", "on", "--json"]).await;
    let report: Value = serde_json::from_str(&out).unwrap_or_else(|e| panic!("{e}: {out} {err}"));
    assert_eq!((status(&report, "tool:tool"), status(&report, "background")), ("ok", "ok"));
    assert_eq!(pc.state()["toolChecks"]["tool"]["status"], "ready");
    assert!(!pc.t3().exists(), "sharing doesn't touch T3 Code");

    if connector_is_built() {
        let (code, _, err) = pc.run(&["repair-t3"]).await;
        assert_eq!(code, 0, "{err}");
        assert_eq!(read(&pc.t3())["providerInstances"]["ts-jo"]["config"]["commandArgs"][1], "g-1");
        assert_eq!(pc.state()["borrowedGrants"][0]["t3Configured"], true);
    }
}

#[tokio::test]
async fn changes_go_through_the_app_while_it_is_open() {
    let pc = Computer::new();
    let store = AppStore::load(Some(pc.data())).unwrap();
    store.hold().unwrap();

    // Open but not answering: a change would be overwritten, so it is refused.
    let (code, _, err) = pc.run(&["setup", "--goal", "share", "--keep-running", "on"]).await;
    assert_eq!(code, 2);
    assert!(err.contains("Nothing was changed"), "{err}");

    // Another program has the port. TokenShare takes over once it's free.
    let taken = std::net::TcpListener::bind(("127.0.0.1", pc.port)).unwrap();
    let node = Arc::new(TokenShareNode::bind(store.clone()).await.unwrap());
    let port = pc.port;
    tokio::spawn(serve_daemon(node, port));
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    assert!(store.port_problem.lock().unwrap().as_ref().unwrap().contains(&port.to_string()));
    drop(taken);
    tokio::time::sleep(std::time::Duration::from_secs(6)).await;
    assert_eq!(*store.port_problem.lock().unwrap(), None);

    let (_, out, err) = pc.run(&["setup", "--goal", "share", "--keep-running", "on", "--json"]).await;
    let report: Value = serde_json::from_str(&out).unwrap_or_else(|e| panic!("{e}: {out} {err}"));
    assert_eq!((status(&report, "app"), status(&report, "tool:tool")), ("ok", "ok"));
    assert!(store.inner.read().await.keep_running, "the open app knows about the change");

    // Without the key, nothing on this computer or in a browser can ask for changes.
    let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let body = r#"{"do":"background","keepRunning":false,"startWithComputer":null}"#;
    let request = format!(
        "POST /local HTTP/1.1\r\nHost: x\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
        body.len()
    );
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut answer = String::new();
    stream.read_to_string(&mut answer).await.unwrap();
    assert!(answer.starts_with("HTTP/1.1 403"), "{answer}");
    assert!(store.inner.read().await.keep_running);
}
