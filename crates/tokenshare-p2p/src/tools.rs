//! Finds the lender's command-line tools, checks they really start, and installs the Claude helper.

use std::collections::HashMap;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use anyhow::{anyhow, bail, Context, Result};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader, Lines};
use tokio::process::{ChildStdin, ChildStdout, Command};
use tracing::{info, warn};
use uuid::Uuid;

use tokenshare_core::grant::{LocalProvider, ProviderKind};

/// Lets other apps talk to Claude Code. It comes with its own Claude Code, which decides the models
/// friends see, so it is kept up to date.
const CLAUDE_HELPER: &str = "@agentclientprotocol/claude-agent-acp";
/// Known to work, for when the newest one doesn't.
const FALLBACK_HELPER_VERSION: HelperVersion = (0, 119, 2);
/// Marks a downloaded helper that has opened a session. Others are never used.
const READY: &str = "ready";
const UPDATE_EVERY: Duration = Duration::from_secs(24 * 60 * 60);
/// The command new Claude Code entries use, which the helper provides.
pub const CLAUDE_HELPER_COMMAND: &str = "claude-agent-acp";
pub const MIN_NODE_MAJOR: u32 = 22;

/// Long enough for a tool's first start after an install or a reboot.
const CHECK_TIMEOUT: Duration = Duration::from_secs(90);
const INSTALL_TIMEOUT: Duration = Duration::from_secs(900);

type HelperVersion = (u32, u32, u32);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ToolStatus {
    Ready,
    /// The command could not be found.
    Missing,
    SignedOut,
    /// It started but did not open a session.
    Failed,
}

/// The last time a tool was started the way a friend's session starts it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolCheck {
    pub status: ToolStatus,
    pub detail: Option<String>,
    pub checked_at: DateTime<Utc>,
}

pub type ToolChecks = HashMap<String, ToolCheck>;

/// A command ready to start.
#[derive(Debug, Clone)]
pub struct Launch {
    pub program: PathBuf,
    pub args: Vec<OsString>,
}

impl Launch {
    pub fn command(&self, folder: &Path) -> Command {
        let mut cmd = quiet_command(&self.program);
        cmd.args(&self.args)
            .current_dir(folder)
            // Set when TokenShare itself was started from inside Claude Code, which won't nest.
            .env_remove("CLAUDECODE")
            .env_remove("CLAUDE_CODE_ENTRYPOINT")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        cmd
    }
}

fn quiet_command(program: &Path) -> Command {
    #[allow(unused_mut)]
    let mut cmd = Command::new(program);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    cmd
}

pub fn uses_claude_helper(provider: &LocalProvider) -> bool {
    provider.kind == ProviderKind::ClaudeCode && provider.command_path == CLAUDE_HELPER_COMMAND
}

/// A released version. Previews don't count.
fn parse_version(text: &str) -> Option<HelperVersion> {
    let mut parts = text.trim().split('.').map(|p| p.parse().ok());
    let version = (parts.next()??, parts.next()??, parts.next()??);
    parts.next().is_none().then_some(version)
}

fn version_text((major, minor, patch): HelperVersion) -> String {
    format!("{major}.{minor}.{patch}")
}

/// Each version has its own folder, so an update never touches one a friend's session is using.
fn helper_folder(data_dir: &Path, version: HelperVersion) -> PathBuf {
    data_dir.join("tools").join("claude").join(version_text(version))
}

fn helper_package(folder: &Path) -> PathBuf {
    folder.join("node_modules").join(CLAUDE_HELPER)
}

fn helper_script(folder: &Path) -> Option<PathBuf> {
    let script = helper_package(folder).join("dist").join("index.js");
    script.exists().then_some(script)
}

/// The helpers that can be used, newest first, with the folder each was installed into.
fn usable_helpers(data_dir: &Path) -> Vec<(HelperVersion, PathBuf)> {
    let tools = data_dir.join("tools");
    let mut found = Vec::new();
    // TokenShare 0.2.0 and older kept a single helper here.
    if helper_script(&tools).is_some() {
        let package = std::fs::read(helper_package(&tools).join("package.json")).ok();
        let package = package.and_then(|p| serde_json::from_slice::<Value>(&p).ok());
        let version = package.and_then(|p| parse_version(p["version"].as_str()?));
        found.push((version.unwrap_or_default(), tools.clone()));
    }
    for entry in std::fs::read_dir(tools.join("claude")).into_iter().flatten().flatten() {
        let folder = entry.path();
        if let Some(version) = entry.file_name().to_str().and_then(parse_version) {
            if folder.join(READY).exists() && helper_script(&folder).is_some() {
                found.push((version, folder));
            }
        }
    }
    found.sort_by(|a, b| b.cmp(a));
    found
}

fn installed_helper(data_dir: &Path) -> Option<PathBuf> {
    helper_script(&usable_helpers(data_dir).first()?.1)
}

/// Works out how to start a tool, or `None` if it isn't on this computer.
pub fn find_tool(provider: &LocalProvider, data_dir: &Path) -> Option<Launch> {
    let own_args = provider.command_args.iter().map(OsString::from);
    if uses_claude_helper(provider) {
        if let (Some(script), Some(node)) = (installed_helper(data_dir), find_program("node")) {
            let args = std::iter::once(script.into_os_string()).chain(own_args).collect();
            return Some(Launch { program: node, args });
        }
    }
    Some(Launch {
        program: find_program(&provider.command_path)?,
        args: own_args.collect(),
    })
}

/// Whether the Claude helper still has to be downloaded.
pub fn needs_helper(provider: &LocalProvider, data_dir: &Path) -> bool {
    uses_claude_helper(provider) && find_tool(provider, data_dir).is_none()
}

/// Whether the app behind a tool is here, even if TokenShare can't start it yet.
pub fn is_on_this_computer(provider: &LocalProvider, data_dir: &Path) -> bool {
    find_tool(provider, data_dir).is_some()
        || (uses_claude_helper(provider) && find_program("claude").is_some())
}

/// Finds a program by name or path. Tools installed with npm are `.cmd` files on Windows, which
/// starting a program by its bare name does not find.
pub fn find_program(name: &str) -> Option<PathBuf> {
    let path = Path::new(name);
    if path.components().count() > 1 {
        return with_extension(path);
    }
    let from_env = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect::<Vec<_>>())
        .unwrap_or_default();
    from_env
        .into_iter()
        .chain(usual_folders())
        .find_map(|dir| with_extension(&dir.join(name)))
}

/// Apps opened from Finder or at login get a bare PATH, so tools installed through Homebrew or nvm,
/// and the `node` their scripts ask for, would not be found. Call before starting any threads.
pub fn adopt_shell_path() {
    if cfg!(windows) {
        return;
    }
    let shell = std::env::var_os("SHELL").unwrap_or_else(|| "/bin/sh".into());
    let (send, receive) = std::sync::mpsc::channel();
    // A shell profile can hang, and the app has to open regardless.
    std::thread::spawn(move || {
        let out = std::process::Command::new(shell)
            .args(["-ilc", "/usr/bin/env"])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output();
        let _ = send.send(out);
    });
    let from_shell = match receive.recv_timeout(Duration::from_secs(5)) {
        Ok(Ok(out)) => path_line(&String::from_utf8_lossy(&out.stdout)),
        _ => None,
    };

    let current = std::env::var_os("PATH").unwrap_or_default();
    let mut folders: Vec<PathBuf> = Vec::new();
    for folder in std::env::split_paths(&from_shell.unwrap_or_default())
        .chain(std::env::split_paths(&current))
        .chain(usual_folders())
    {
        if !folder.as_os_str().is_empty() && !folders.contains(&folder) {
            folders.push(folder);
        }
    }
    if let Ok(path) = std::env::join_paths(folders) {
        std::env::set_var("PATH", path);
    }
}

/// The PATH in the output of `env`, after anything the shell's profile printed.
fn path_line(env_output: &str) -> Option<OsString> {
    let line = env_output.lines().rev().find_map(|l| l.strip_prefix("PATH="));
    line.map(OsString::from)
}

/// Where tools are usually installed, for when PATH doesn't say.
fn usual_folders() -> Vec<PathBuf> {
    let mut folders = Vec::new();
    if let Some(home) = dirs::home_dir() {
        folders.push(home.join(".local").join("bin"));
        folders.push(home.join(".claude").join("local"));
        folders.push(home.join(".opencode").join("bin"));
        folders.push(home.join(".bun").join("bin"));
    }
    if cfg!(windows) {
        folders.extend(std::env::var_os("APPDATA").map(|d| PathBuf::from(d).join("npm")));
        folders.extend(std::env::var_os("ProgramFiles").map(|d| PathBuf::from(d).join("nodejs")));
    } else {
        folders.push("/opt/homebrew/bin".into());
        folders.push("/usr/local/bin".into());
    }
    folders
}

fn with_extension(path: &Path) -> Option<PathBuf> {
    let runnable = |p: &Path| p.is_file().then(|| p.to_path_buf());
    if !cfg!(windows) {
        return runnable(path);
    }
    let known = ["exe", "cmd", "bat", "com"];
    let extension = path.extension().and_then(|e| e.to_str()).unwrap_or_default();
    if known.iter().any(|k| extension.eq_ignore_ascii_case(k)) {
        return runnable(path);
    }
    // A file with no extension here is the Unix half of an npm install and won't start.
    known.iter().find_map(|ext| {
        let mut full = path.as_os_str().to_os_string();
        full.push(".");
        full.push(ext);
        runnable(Path::new(&full))
    })
}

/// Starts a tool and opens an empty session, as a friend's session would. Sends no prompt, so it
/// uses none of the plan.
pub async fn check_tool(provider: &LocalProvider, data_dir: &Path) -> ToolCheck {
    match find_tool(provider, data_dir) {
        Some(launch) => check_launch(&launch, data_dir).await,
        None => ToolCheck { status: ToolStatus::Missing, detail: None, checked_at: Utc::now() },
    }
}

async fn check_launch(launch: &Launch, data_dir: &Path) -> ToolCheck {
    let folder = data_dir.join("checks").join(Uuid::new_v4().simple().to_string());
    let outcome = match tokio::fs::create_dir_all(&folder).await {
        Ok(()) => tokio::time::timeout(CHECK_TIMEOUT, open_session(launch, &folder))
            .await
            .unwrap_or_else(|_| Err(anyhow!("It started but didn't answer in time."))),
        Err(e) => Err(e.into()),
    };
    let _ = tokio::fs::remove_dir_all(&folder).await;
    let (status, detail) = match outcome {
        Ok(true) => (ToolStatus::Ready, None),
        Ok(false) => (ToolStatus::SignedOut, None),
        Err(e) => (ToolStatus::Failed, Some(format!("{e:#}"))),
    };
    ToolCheck { status, detail, checked_at: Utc::now() }
}

/// Returns whether the tool is signed in.
async fn open_session(launch: &Launch, folder: &Path) -> Result<bool> {
    let mut child = launch.command(folder).spawn().context("It didn't start")?;
    let mut stderr = child.stderr.take().context("no stderr")?;
    let errors = tokio::spawn(async move {
        let mut all = Vec::new();
        let _ = stderr.read_to_end(&mut all).await;
        String::from_utf8_lossy(&all).into_owned()
    });
    let mut talk = Talk {
        stdin: child.stdin.take().context("no stdin")?,
        lines: BufReader::new(child.stdout.take().context("no stdout")?).lines(),
        next_id: 0,
        signed_in: true,
    };
    let result = talk.open_and_discard(folder).await;
    drop(talk);
    if tokio::time::timeout(Duration::from_secs(3), child.wait()).await.is_err() {
        let _ = child.kill().await;
    }
    match result {
        Err(e) if e.is::<NoAnswer>() => {
            let said = tokio::time::timeout(Duration::from_secs(2), errors).await;
            let said = said.ok().and_then(Result::ok).unwrap_or_default();
            match said.lines().map(str::trim).filter(|l| !l.is_empty()).last() {
                Some(line) => bail!("It stopped: {}", clip(line)),
                None => bail!("It stopped without saying why."),
            }
        }
        other => other,
    }
}

fn clip(line: &str) -> String {
    line.chars().take(200).collect()
}

#[derive(Debug)]
struct NoAnswer;

impl std::fmt::Display for NoAnswer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("the tool closed without answering")
    }
}

impl std::error::Error for NoAnswer {}

/// A short ACP conversation with a tool.
struct Talk {
    stdin: ChildStdin,
    lines: Lines<BufReader<ChildStdout>>,
    next_id: u32,
    signed_in: bool,
}

impl Talk {
    async fn open_and_discard(&mut self, folder: &Path) -> Result<bool> {
        let hello = json!({ "protocolVersion": 1, "clientCapabilities": {} });
        let hello = self.ask("initialize", hello).await?;
        let session = self
            .ask("session/new", json!({ "cwd": folder, "mcpServers": [] }))
            .await?;
        // Don't leave an empty session behind in the tool's own history.
        let can_delete = hello
            .pointer("/result/agentCapabilities/sessionCapabilities/delete")
            .is_some();
        if let (true, Some(id)) = (can_delete, session.pointer("/result/sessionId")) {
            let gone = self.ask("session/delete", json!({ "sessionId": id }));
            let _ = tokio::time::timeout(Duration::from_secs(5), gone).await;
        }
        Ok(self.signed_in)
    }

    async fn ask(&mut self, method: &str, params: Value) -> Result<Value> {
        self.next_id += 1;
        let id = json!(self.next_id);
        let request = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
        let sent = self.stdin.write_all(format!("{request}\n").as_bytes()).await;
        if sent.is_err() || self.stdin.flush().await.is_err() {
            return Err(NoAnswer.into());
        }
        while let Some(line) = self.lines.next_line().await? {
            let Ok(message) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if message["method"] == "auth/status_update" {
                if let Some(state) = message.pointer("/params/state").and_then(Value::as_str) {
                    self.signed_in = state == "authenticated";
                }
            }
            if message.get("id") != Some(&id) || message.get("method").is_some() {
                continue;
            }
            if let Some(error) = message.get("error") {
                // ACP's own code for "sign in first".
                if error["code"] == json!(-32000) {
                    self.signed_in = false;
                } else {
                    bail!("{}", clip(error["message"].as_str().unwrap_or("It refused to open a session.")));
                }
            }
            return Ok(message);
        }
        Err(NoAnswer.into())
    }
}

/// The first line a program prints for `--version`.
pub async fn version_of(program: &Path) -> Option<String> {
    let asked = quiet_command(program).arg("--version").stdin(Stdio::null()).kill_on_drop(true).output();
    let out = tokio::time::timeout(Duration::from_secs(10), asked).await.ok()?.ok()?;
    let said = String::from_utf8_lossy(&out.stdout);
    said.lines().next().map(|l| clip(l.trim())).filter(|l| !l.is_empty())
}

pub fn node_is_new_enough(version: &str) -> bool {
    let major = version.trim_start_matches('v').split('.').next();
    major.and_then(|m| m.parse::<u32>().ok()).is_some_and(|m| m >= MIN_NODE_MAJOR)
}

/// Downloads the Claude helper into TokenShare's own folder, so nothing is installed globally.
pub async fn install_claude_helper(data_dir: &Path) -> Result<()> {
    let _alone = one_install().lock().await;
    let need_node = || {
        anyhow!("This needs Node.js {MIN_NODE_MAJOR} or newer. Install it from nodejs.org, then try again.")
    };
    let node = find_program("node").ok_or_else(need_node)?;
    if !version_of(&node).await.is_some_and(|v| node_is_new_enough(&v)) {
        return Err(need_node());
    }

    let newest = newest_helper_version().await.unwrap_or(FALLBACK_HELPER_VERSION);
    download_helper(data_dir, newest).await?;
    // Signed out is fine here: the setup screen says how to fix that.
    let check = check_helper(data_dir, newest).await?;
    if check.status != ToolStatus::Failed || newest == FALLBACK_HELPER_VERSION {
        return mark_ready(data_dir, newest);
    }
    warn!("Claude helper {} doesn't work: {:?}", version_text(newest), check.detail);
    download_helper(data_dir, FALLBACK_HELPER_VERSION).await?;
    mark_ready(data_dir, FALLBACK_HELPER_VERSION)
}

/// Keeps the Claude helper up to date, so friends get new models without a TokenShare release.
pub fn spawn_helper_updates(data_dir: PathBuf) {
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(UPDATE_EVERY);
        loop {
            interval.tick().await;
            match update_claude_helper(&data_dir).await {
                Ok(Some(version)) => info!("Updated the Claude helper to {}", version_text(version)),
                Ok(None) => {}
                Err(e) => warn!("could not update the Claude helper: {e:#}"),
            }
        }
    });
}

/// Switches to the newest helper once it has opened a session. Until then the old one stays in use.
/// Does nothing if the user hasn't agreed to download a helper yet.
async fn update_claude_helper(data_dir: &Path) -> Result<Option<HelperVersion>> {
    let _alone = one_install().lock().await;
    let Some((current, _)) = usable_helpers(data_dir).into_iter().next() else {
        return Ok(None);
    };
    let newest = newest_helper_version().await?;
    if newest <= current {
        return Ok(None);
    }
    download_helper(data_dir, newest).await?;
    let check = check_helper(data_dir, newest).await?;
    if check.status != ToolStatus::Ready {
        bail!(
            "{} is not usable yet ({:?}: {})",
            version_text(newest),
            check.status,
            check.detail.unwrap_or_default()
        );
    }
    mark_ready(data_dir, newest)?;
    let data_dir = data_dir.to_path_buf();
    tokio::task::spawn_blocking(move || remove_old_helpers(&data_dir)).await?;
    Ok(Some(newest))
}

/// The updater and the setup screen must not download into the same folder at once.
fn one_install() -> &'static tokio::sync::Mutex<()> {
    static INSTALLING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    &INSTALLING
}

async fn run_npm(args: &[&str], folder: &Path) -> Result<String> {
    let npm = find_program("npm").context("npm is missing. Install Node.js from nodejs.org.")?;
    let run = quiet_command(&npm)
        .args(args)
        .current_dir(folder)
        .stdin(Stdio::null())
        .kill_on_drop(true)
        .output();
    let out = tokio::time::timeout(INSTALL_TIMEOUT, run)
        .await
        .context("The download took too long. Check your connection and try again.")??;
    if !out.status.success() {
        let said = String::from_utf8_lossy(&out.stderr);
        let first = said.lines().find(|l| !l.trim().is_empty());
        bail!("The download failed: {}", clip(first.unwrap_or("npm gave no reason")));
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

async fn newest_helper_version() -> Result<HelperVersion> {
    let package = format!("{CLAUDE_HELPER}@latest");
    let said = run_npm(&["view", &package, "version"], &std::env::temp_dir()).await?;
    parse_version(&said).with_context(|| format!("npm gave an unexpected version: {}", clip(&said)))
}

async fn download_helper(data_dir: &Path, version: HelperVersion) -> Result<()> {
    let folder = helper_folder(data_dir, version);
    tokio::fs::create_dir_all(&folder).await?;
    let package = format!("{CLAUDE_HELPER}@{}", version_text(version));
    // "." because npm would otherwise install into the nearest parent that has a package.json.
    let args = ["install", "--no-audit", "--no-fund", "--ignore-scripts", "--loglevel=error", "--prefix", ".", &package];
    run_npm(&args, &folder).await?;
    helper_script(&folder)
        .map(|_| ())
        .context("The download finished but the helper is missing.")
}

async fn check_helper(data_dir: &Path, version: HelperVersion) -> Result<ToolCheck> {
    let script = helper_script(&helper_folder(data_dir, version)).context("the helper is missing")?;
    let program = find_program("node").context("Node.js is missing")?;
    Ok(check_launch(&Launch { program, args: vec![script.into()] }, data_dir).await)
}

fn mark_ready(data_dir: &Path, version: HelperVersion) -> Result<()> {
    Ok(std::fs::write(helper_folder(data_dir, version).join(READY), "")?)
}

/// Keeps the newest helper and the one before it, which a friend's session may still be using.
fn remove_old_helpers(data_dir: &Path) {
    let tools = data_dir.join("tools");
    let kept: Vec<_> = usable_helpers(data_dir).into_iter().take(2).map(|(_, f)| f).collect();
    let mut old: Vec<PathBuf> = std::fs::read_dir(tools.join("claude"))
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .filter(|f| !kept.contains(f))
        .collect();
    if !kept.contains(&tools) && helper_script(&tools).is_some() {
        old.push(tools.join("node_modules"));
    }
    for folder in old {
        // Moved first because Windows refuses that while anything inside is running, where
        // deleting would leave half a helper behind.
        let trash = tools.join("claude").join(format!("old-{}", Uuid::new_v4().simple()));
        if std::fs::rename(&folder, &trash).is_ok() {
            let _ = std::fs::remove_dir_all(&trash);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn tool(command: &str, args: &[&str]) -> LocalProvider {
        LocalProvider {
            id: "tool".into(),
            display_name: "Tool".into(),
            kind: ProviderKind::CustomAcp,
            command_path: command.into(),
            command_args: args.iter().map(|a| a.to_string()).collect(),
            enabled: true,
        }
    }

    #[test]
    #[cfg(windows)]
    fn finds_npm_tools_on_windows() {
        let dir = TempDir::new().unwrap();
        let bare = dir.path().join("agent");
        std::fs::write(&bare, "#!/bin/sh").unwrap();
        assert_eq!(find_program(bare.to_str().unwrap()), None);
        std::fs::write(dir.path().join("agent.cmd"), "@echo off").unwrap();
        assert_eq!(
            find_program(bare.to_str().unwrap()),
            Some(dir.path().join("agent.cmd"))
        );
    }

    #[test]
    fn reads_the_path_past_whatever_the_shell_prints() {
        let output = "Welcome back!\nHOME=/Users/sam\nPATH=/opt/homebrew/bin:/usr/bin\nTERM=dumb\n";
        assert_eq!(path_line(output), Some("/opt/homebrew/bin:/usr/bin".into()));
        assert_eq!(path_line("zsh: command not found"), None);
    }

    /// Leaves a helper as a download would. Returns its folder.
    fn fake_helper(folder: PathBuf, version: &str) -> PathBuf {
        let package = helper_package(&folder);
        std::fs::create_dir_all(package.join("dist")).unwrap();
        std::fs::write(package.join("dist").join("index.js"), "").unwrap();
        std::fs::write(package.join("package.json"), json!({ "version": version }).to_string()).unwrap();
        folder
    }

    #[test]
    fn only_released_helper_versions_count() {
        assert_eq!(parse_version("0.119.2\n"), Some((0, 119, 2)));
        for bad in ["0.119.3-preview.1", "0.119", "1.2.3.4", "../x", ""] {
            assert_eq!(parse_version(bad), None, "{bad}");
        }
    }

    #[test]
    fn a_new_helper_is_used_only_after_it_worked() {
        let dir = TempDir::new().unwrap();
        let data = dir.path();
        assert_eq!(installed_helper(data), None);
        let first = fake_helper(data.join("tools"), "0.118.1");
        assert_eq!(installed_helper(data), helper_script(&first));

        let newer = fake_helper(helper_folder(data, (0, 119, 2)), "0.119.2");
        assert_eq!(installed_helper(data), helper_script(&first));
        mark_ready(data, (0, 119, 2)).unwrap();
        assert_eq!(installed_helper(data), helper_script(&newer));
    }

    #[test]
    fn the_helper_before_the_newest_is_kept() {
        let dir = TempDir::new().unwrap();
        let data = dir.path();
        let first = fake_helper(data.join("tools"), "0.9.0");
        let second = fake_helper(helper_folder(data, (0, 10, 0)), "0.10.0");
        mark_ready(data, (0, 10, 0)).unwrap();
        remove_old_helpers(data);
        assert!(helper_script(&first).is_some());

        let broken = fake_helper(helper_folder(data, (0, 10, 1)), "0.10.1");
        let third = fake_helper(helper_folder(data, (0, 11, 0)), "0.11.0");
        mark_ready(data, (0, 11, 0)).unwrap();
        remove_old_helpers(data);
        assert!(helper_script(&first).is_none() && !broken.exists());
        assert!(helper_script(&second).is_some());
        assert_eq!(installed_helper(data), helper_script(&third));
    }

    /// Downloads the real helper (about 380 MB) and needs a signed-in Claude Code:
    /// `cargo test -p tokenshare-p2p real_helper -- --ignored --nocapture`
    #[tokio::test]
    #[ignore]
    async fn real_helper_updates_itself() {
        let dir = TempDir::new().unwrap();
        assert_eq!(update_claude_helper(dir.path()).await.unwrap(), None);
        fake_helper(dir.path().join("tools"), "0.118.1");
        let version = update_claude_helper(dir.path()).await.unwrap().expect("an update");
        let script = helper_script(&helper_folder(dir.path(), version));
        assert!(script.is_some() && installed_helper(dir.path()) == script);
        assert_eq!(update_claude_helper(dir.path()).await.unwrap(), None);
    }

    #[tokio::test]
    async fn a_tool_that_is_not_here_is_missing() {
        let dir = TempDir::new().unwrap();
        let check = check_tool(&tool("no-such-tool-here", &[]), dir.path()).await;
        assert_eq!(check.status, ToolStatus::Missing);
    }

    /// Needs Node.js, like the Claude helper itself.
    #[tokio::test]
    async fn a_tool_is_ready_only_once_it_opens_a_session() {
        assert!(find_program("node").is_some(), "this test needs Node.js");
        let dir = TempDir::new().unwrap();
        let script = dir.path().join("agent.js");
        let path = script.to_str().unwrap().to_string();
        let mut statuses = Vec::new();
        for session in [
            r#"{result:{sessionId:"s"}}"#,
            r#"{error:{code:-32000,message:"Authentication required"}}"#,
            r#"{error:{code:-32603,message:"broken"}}"#,
        ] {
            let source = format!(
                r#"require("readline").createInterface({{input:process.stdin}}).on("line",l=>{{const m=JSON.parse(l);
                const a=m.method==="initialize"?{{result:{{protocolVersion:1}}}}:{session};
                console.log(JSON.stringify({{jsonrpc:"2.0",id:m.id,...a}}))}})"#
            );
            std::fs::write(&script, source).unwrap();
            statuses.push(check_tool(&tool("node", &[&path]), dir.path()).await.status);
        }
        assert_eq!(
            statuses,
            [ToolStatus::Ready, ToolStatus::SignedOut, ToolStatus::Failed]
        );

        std::fs::write(&script, "console.error('missing library'); process.exit(1)").unwrap();
        let crashed = check_tool(&tool("node", &[&path]), dir.path()).await;
        assert_eq!(crashed.status, ToolStatus::Failed);
        assert_eq!(crashed.detail.as_deref(), Some("It stopped: missing library"));
    }

    /// Starts the real tools on this computer, without sending a prompt:
    /// `cargo test -p tokenshare-p2p real_tools -- --ignored --nocapture`
    #[tokio::test]
    #[ignore]
    async fn real_tools_open_a_session() {
        let data_dir = crate::state::default_data_dir();
        for provider in crate::state::detect_default_providers() {
            println!("{}: {:?}", provider.display_name, find_tool(&provider, &data_dir));
            println!("  {:?}", check_tool(&provider, &data_dir).await);
        }
    }
}
