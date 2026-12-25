//! Checks everything sharing and borrowing need. The setup screen, the `tokenshare` command and the
//! prompt for agents all use these results, so they never disagree.

use std::path::{Path, PathBuf};
use std::time::Duration;

use chrono::Utc;
use futures_util::future::join_all;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use tokenshare_core::grant::{LocalProvider, ProviderKind};
use tokenshare_core::t3_config::{default_t3_settings_path, inspect_t3, t3_is_set_up, T3Entry};

use crate::local::{ask_app, t3_entries, who_answers, FriendAnswer, LocalRequest, OnPort};
use crate::private::redact_json;
use crate::state::{is_held, PersistedState};
use crate::tools::{self, ToolCheck, ToolStatus, MIN_NODE_MAJOR};

const REPOSITORY: &str = "https://github.com/notnotnotnoone/tokenshare";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Goal {
    /// Use a friend's plan.
    Borrow,
    /// Let friends use this computer's plans.
    Share,
    Both,
}

impl Goal {
    fn wants(self, other: Goal) -> bool {
        self == other || self == Goal::Both || other == Goal::Both
    }

    fn name(self) -> &'static str {
        match self {
            Goal::Borrow => "borrow",
            Goal::Share => "share",
            Goal::Both => "both",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Status {
    Ok,
    /// Works, but something could be better.
    Warn,
    Fail,
    /// Nothing on this computer can fix it.
    Friend,
    Unknown,
}

/// A suggestion. Whoever reads it may find a better way.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Fix {
    pub what: String,
    pub command: Option<String>,
    /// Installs, downloads and changes to how the computer starts need the user's yes.
    pub ask_first: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Check {
    pub id: String,
    pub title: String,
    pub status: Status,
    pub needed_to: Goal,
    pub detail: String,
    /// Raw facts behind the status.
    pub evidence: Value,
    pub fix: Option<Fix>,
    pub message_for_friend: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Ready {
    pub borrow: bool,
    pub share: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Paths {
    /// The `tokenshare` command itself.
    pub cli: PathBuf,
    pub app: PathBuf,
    /// What T3 Code starts for a borrowed tool.
    pub connector: PathBuf,
    pub data: PathBuf,
    pub log: PathBuf,
    pub t3_settings: Option<PathBuf>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    /// Nothing that `goal` needs is failing.
    pub ok: bool,
    pub goal: Goal,
    pub ready: Ready,
    pub version: String,
    pub os: String,
    pub checked_at: chrono::DateTime<Utc>,
    pub paths: Paths,
    pub checks: Vec<Check>,
}

impl Report {
    /// The report without codes or login tokens.
    pub fn to_json(&self) -> Value {
        let mut value = json!(self);
        redact_json(&mut value);
        value
    }

    /// Adds a check made after the others.
    pub fn add(&mut self, check: Check) {
        self.ok &= matches!(check.status, Status::Ok | Status::Warn);
        self.checks.push(check);
    }
}

/// What to look at.
pub struct Exam {
    pub data_dir: PathBuf,
    /// The folder with the app, the connector and the command in it.
    pub programs: PathBuf,
    /// The app's live state, or what is saved.
    pub state: Result<PersistedState, String>,
    pub goal: Goal,
    /// Look at one borrowed tool only.
    pub grant: Option<String>,
    /// Contact friends and ask programs for their versions, which is too slow to repeat.
    pub deep: bool,
    pub start_with_computer: Option<bool>,
}

/// Reads the saved state without creating or changing anything.
pub fn saved_state(data_dir: &Path) -> Result<PersistedState, String> {
    let path = data_dir.join("state.json");
    match std::fs::read_to_string(&path) {
        Ok(raw) => serde_json::from_str(&raw).map_err(|e| format!("{} is damaged: {e}", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(PersistedState::default()),
        Err(e) => Err(format!("{} can't be read: {e}", path.display())),
    }
}

pub fn program(folder: &Path, name: &str) -> PathBuf {
    folder.join(if cfg!(windows) { format!("{name}.exe") } else { name.to_string() })
}

pub fn log_path(data_dir: &Path) -> PathBuf {
    data_dir.join("logs").join("tokenshare.log")
}

fn check(id: &str, title: &str, needed_to: Goal, status: Status, detail: impl Into<String>) -> Check {
    Check {
        id: id.into(),
        title: title.into(),
        status,
        needed_to,
        detail: detail.into(),
        evidence: Value::Null,
        fix: None,
        message_for_friend: None,
    }
}

impl Check {
    fn evidence(mut self, evidence: Value) -> Self {
        self.evidence = evidence;
        self
    }

    fn fix(mut self, what: impl Into<String>, command: Option<String>) -> Self {
        self.fix = Some(Fix { what: what.into(), command, ask_first: false });
        self
    }

    fn ask_first(mut self) -> Self {
        if let Some(fix) = &mut self.fix {
            fix.ask_first = true;
        }
        self
    }

    fn message(mut self, message: String) -> Self {
        self.message_for_friend = Some(message);
        self
    }
}

pub async fn examine(exam: Exam) -> Report {
    let paths = Paths {
        cli: program(&exam.programs, "tokenshare"),
        app: program(&exam.programs, "tokenshare-app"),
        connector: program(&exam.programs, "tokenshare-shim"),
        log: log_path(&exam.data_dir),
        t3_settings: default_t3_settings_path(),
        data: exam.data_dir.clone(),
    };
    let mut checks = Vec::new();
    let fallback = PersistedState::default();
    let state = match &exam.state {
        Ok(state) => state,
        Err(why) => {
            let fix = "Quit TokenShare, keep a copy of the file, then repair its JSON. It holds this person's codes and squads, so don't delete it.";
            checks.push(check("saved-state", "Saved codes and settings", Goal::Both, Status::Fail, why).fix(fix, None));
            &fallback
        }
    };

    let answers = who_answers(state.daemon_port).await;
    let reachable = matches!(answers, OnPort::TokenShare { version: Some(_) });
    checks.push(app_check(&exam, &paths, state.daemon_port, &answers));
    checks.push(git_check(exam.deep).await);

    if exam.goal.wants(Goal::Borrow) {
        checks.push(t3_check(&paths).await);
        let mut entries = t3_entries(state);
        if let Some(grant) = &exam.grant {
            entries.retain(|e| e.grant_id == *grant);
        }
        if t3_is_set_up() {
            checks.extend(t3_settings_check(&paths, &entries, state.daemon_port));
        }
        if exam.grant.is_some() || exam.deep {
            checks.extend(friend_checks(&exam, state, reachable).await);
        }
    }
    if exam.goal.wants(Goal::Share) && exam.grant.is_none() {
        checks.extend(tool_checks(&exam, state, &paths).await);
        checks.push(background_check(state, &paths, exam.start_with_computer));
        if !state.lending_enabled {
            let paused = "Sharing is paused, so friends can't use anything.";
            let fix = "The user switches it back on in TokenShare's top bar. Agents can't.";
            checks.push(check("sharing", "Sharing", Goal::Share, Status::Warn, paused).fix(fix, None));
        }
    }

    let ready_to = |goal: Goal| !checks.iter().any(|c| c.status == Status::Fail && c.needed_to.wants(goal));
    let ready = Ready { borrow: ready_to(Goal::Borrow), share: ready_to(Goal::Share) };
    // A friend being offline is normal, unless that friend is what was asked about.
    let friend_ok = exam.grant.is_none()
        || !checks.iter().any(|c| matches!(c.status, Status::Friend | Status::Unknown));
    let ok = friend_ok
        && match exam.goal {
            Goal::Borrow => ready.borrow,
            Goal::Share => ready.share,
            Goal::Both => ready.borrow && ready.share,
        };
    Report {
        ok,
        goal: exam.goal,
        ready,
        version: env!("CARGO_PKG_VERSION").into(),
        os: format!("{} {}", std::env::consts::OS, std::env::consts::ARCH),
        checked_at: Utc::now(),
        paths,
        checks,
    }
}

fn app_check(exam: &Exam, paths: &Paths, port: u16, answers: &OnPort) -> Check {
    let held = is_held(&exam.data_dir);
    let open = held || matches!(answers, OnPort::TokenShare { .. });
    let result = |status, detail: String| {
        check("app", "TokenShare", Goal::Both, status, detail).evidence(json!({ "port": port, "appIsOpen": open }))
    };
    let app = paths.app.to_string_lossy();
    // From the disk image, or macOS's private copy of a new download, the path in T3 Code goes stale.
    if cfg!(target_os = "macos") && (app.starts_with("/Volumes/") || app.contains("/AppTranslocation/")) {
        return result(Status::Fail, "TokenShare isn't running from Applications, so T3 Code will lose track of it.".into())
            .fix("Quit it, drag it into Applications and open it from there.", None);
    }
    match answers {
        OnPort::TokenShare { version } if version.as_deref() == Some(env!("CARGO_PKG_VERSION")) => {
            result(Status::Ok, "Open and answering".into())
        }
        OnPort::TokenShare { .. } => result(Status::Fail, "A different version of TokenShare is open.".into())
            .fix("Quit it from its tray icon, then open this one.", Some(open_command(&paths.app))),
        OnPort::SomethingElse => {
            result(Status::Fail, format!("Another program is using port {port}, which T3 Code needs to reach TokenShare."))
                .fix("Find that program and close it. TokenShare takes the port back within a few seconds.", Some(port_command(port)))
        }
        OnPort::Nothing if held => result(Status::Fail, format!("TokenShare is open but isn't answering on port {port}."))
            .fix("Read the log for the reason. Quitting and reopening TokenShare may help.", None),
        OnPort::Nothing => result(Status::Fail, "TokenShare isn't open.".into())
            .fix("Open it. Borrowed and shared tools only work while it runs.", Some(open_command(&paths.app))),
    }
}

fn open_command(app: &Path) -> String {
    if cfg!(windows) {
        format!("Start-Process \"{}\"", app.display())
    } else if cfg!(target_os = "macos") {
        "open -a TokenShare".into()
    } else {
        format!("nohup \"{}\" >/dev/null 2>&1 &", app.display())
    }
}

fn port_command(port: u16) -> String {
    if cfg!(windows) {
        format!("Get-Process -Id (Get-NetTCPConnection -LocalPort {port} -State Listen).OwningProcess")
    } else {
        format!("lsof -nP -iTCP:{port} -sTCP:LISTEN")
    }
}

/// The usual command to install something on this system, if there is one.
fn install(windows: &str, mac: &str, linux: &str) -> Option<String> {
    let command = match std::env::consts::OS {
        "windows" => windows,
        "macos" => mac,
        _ => linux,
    };
    (!command.is_empty()).then(|| command.to_string())
}

async fn git_check(deep: bool) -> Check {
    let Some(git) = tools::find_program("git") else {
        let missing = "Not on this computer. Projects travel between friends through git.";
        return check("git", "Git", Goal::Both, Status::Fail, missing)
            .fix("Install Git.", install("winget install --id Git.Git -e", "xcode-select --install", ""))
            .ask_first();
    };
    let version = if deep { tools::version_of(&git).await } else { None };
    check("git", "Git", Goal::Both, Status::Ok, "Ready").evidence(json!({ "path": git, "version": version }))
}

async fn t3_check(paths: &Paths) -> Check {
    let folder = paths.t3_settings.as_deref().and_then(Path::parent);
    if !t3_is_set_up() {
        let missing = "Not set up here. It's where you use a friend's plan.";
        return check("t3-code", "T3 Code", Goal::Borrow, Status::Fail, missing)
            .evidence(json!({ "lookedIn": folder }))
            .fix(
                "Install T3 Code from t3.codes/download, then open it once.",
                install("winget install --id T3Tools.T3Code -e", "brew install --cask t3-code", ""),
            )
            .ask_first();
    }
    let runtime = folder.and_then(|f| std::fs::read_to_string(f.join("server-runtime.json")).ok());
    let runtime: Value = runtime.and_then(|r| serde_json::from_str(&r).ok()).unwrap_or_default();
    let port = runtime["port"].as_u64().and_then(|p| u16::try_from(p).ok());
    let running = match port {
        Some(port) => {
            let connect = tokio::net::TcpStream::connect(("127.0.0.1", port));
            tokio::time::timeout(Duration::from_millis(500), connect).await.is_ok_and(|c| c.is_ok())
        }
        None => false,
    };
    check("t3-code", "T3 Code", Goal::Borrow, Status::Ok, "Ready").evidence(json!({
        "running": running,
        "lastVersion": runtime["serverVersion"],
        "port": port,
        "logs": folder.map(|f| f.join("logs")),
    }))
}

fn t3_settings_check(paths: &Paths, entries: &[T3Entry], port: u16) -> Option<Check> {
    let settings = paths.t3_settings.as_deref()?;
    let title = "Borrowed tools in T3 Code";
    let found = match inspect_t3(settings, entries, &paths.connector, port) {
        Ok(found) => found,
        Err(e) => {
            return Some(
                check("t3-settings", title, Goal::Borrow, Status::Fail, format!("{e:#}."))
                    .evidence(json!({ "settings": settings }))
                    .fix("Copy the file somewhere safe, then correct its JSON. Keep every setting the user has.", None),
            )
        }
    };
    if entries.is_empty() {
        return None;
    }
    let expected = entries.iter().map(|e| json!({ "provider": e.provider_id, "name": e.display_name, "grant": e.grant_id }));
    let evidence = json!({
        "settings": settings,
        "expected": expected.collect::<Vec<_>>(),
        "missing": found.missing,
        "wrongCommand": found.outdated,
        "switchedOff": found.switched_off,
        "usageConnected": found.usage_connected,
        "connectorExists": paths.connector.exists(),
    });
    let result = |status, detail: &str| check("t3-settings", title, Goal::Borrow, status, detail).evidence(evidence.clone());
    let repair = || Some(format!("{} repair-t3", quoted(&paths.cli)));
    Some(if !paths.connector.exists() {
        result(Status::Fail, "TokenShare's connector is missing, so T3 Code can't start borrowed tools.")
            .fix(format!("Reinstall TokenShare from {REPOSITORY}/releases/latest."), None)
            .ask_first()
    } else if !found.outdated.is_empty() || !found.missing.is_empty() {
        result(Status::Fail, "T3 Code is missing a borrowed tool, or starts it the wrong way.")
            .fix("Let TokenShare correct its own entries. It keeps a backup next to the file.", repair())
    } else if !found.usage_connected {
        result(Status::Warn, "Borrowed tools work, but T3 Code doesn't show what's left on them.")
            .fix("Let TokenShare add its usage address.", repair())
    } else if !found.switched_off.is_empty() {
        result(Status::Warn, "A borrowed tool is switched off in T3 Code.")
            .fix("If the user wants it, they can switch it on in T3 Code's settings, under Providers.", None)
    } else {
        result(Status::Ok, "Ready")
    })
}

/// A path as a command to paste into a terminal.
pub fn quoted(path: &Path) -> String {
    // PowerShell prints a quoted path instead of running it, unless `&` comes first.
    let call = if cfg!(windows) { "& " } else { "" };
    format!("{call}\"{}\"", path.display())
}

/* Friends */

async fn friend_checks(exam: &Exam, state: &PersistedState, reachable: bool) -> Vec<Check> {
    let mut wanted: Vec<(String, String, String)> = state
        .borrowed_grants
        .iter()
        .map(|b| (b.ticket.grant_id.clone(), b.ticket.display_name.clone(), b.ticket.lender_name.clone()))
        .collect();
    for squad in &state.squads {
        for tool in &squad.t3_tools {
            let name = format!("{tool} ({})", squad.name);
            wanted.push((squad.pool_id(tool), name, format!("Anyone in {}", squad.name)));
        }
    }
    if let Some(grant) = &exam.grant {
        wanted.retain(|(id, _, _)| id == grant);
        if wanted.is_empty() {
            let gone = "TokenShare has no borrowed tool with this id. It was removed here.";
            let fix = "The user enters their friend's code in TokenShare again, or removes this provider in T3 Code.";
            return vec![check(&format!("friend:{grant}"), "Borrowed tool", Goal::Borrow, Status::Fail, gone).fix(fix, None)];
        }
    }
    let asked = wanted.iter().map(|(id, name, lender)| async move {
        let unknown = |why: String| check(&format!("friend:{id}"), name, Goal::Borrow, Status::Unknown, why);
        if !reachable {
            return unknown("Can't be checked until TokenShare is open and answering here.".into());
        }
        let answer = ask_app(&exam.data_dir, state.daemon_port, &LocalRequest::AskFriend { id: id.clone() }).await;
        match answer.and_then(|a| Ok(serde_json::from_value::<FriendAnswer>(a)?)) {
            Ok(answer) => friend_check(id, name, lender, &answer),
            Err(e) => unknown(format!("{e:#}")),
        }
    });
    join_all(asked).await
}

fn friend_check(id: &str, name: &str, lender: &str, answer: &FriendAnswer) -> Check {
    let result = |status, detail: String| {
        check(&format!("friend:{id}"), name, Goal::Borrow, status, detail).evidence(json!(answer))
    };
    let Some(quota) = &answer.quota else {
        if !answer.connected_here {
            return result(Status::Fail, "This computer can't reach the network TokenShare finds friends through.".into())
                .fix("Check the internet connection, then any firewall or VPN. TokenShare needs outgoing HTTPS and UDP.", None);
        }
        return result(Status::Friend, format!("{lender} can't be reached right now.")).message(format!(
            "I can't reach your TokenShare, so \"{name}\" isn't working for me. Can you check that your computer is on and awake, TokenShare is open and sharing is switched on?"
        ));
    };
    if quota.revoked {
        return result(Status::Friend, format!("{lender} stopped sharing this."));
    }
    if quota.expires_at.is_some_and(|at| at <= Utc::now()) {
        return result(Status::Friend, "This code has expired.".into())
            .message(format!("My code for \"{name}\" has run out. Could you send me a new one?"));
    }
    if !quota.online {
        return result(Status::Friend, format!("{lender} has paused sharing.")).message(format!(
            "TokenShare says sharing is paused on your side, so \"{name}\" isn't working for me. Can you switch it back on when you're ready?"
        ));
    }
    if quota.used_percent >= 100.0 {
        let back = quota.resets_at.map_or(String::new(), |at| format!(" It refills at {}.", at.format("%Y-%m-%d %H:%M UTC")));
        return result(Status::Warn, format!("Nothing is left to use right now.{back}"));
    }
    result(Status::Ok, "Reached, and ready to use".into())
}

/// Opens a session on a friend's tool the way T3 Code does. Sends no prompt, so it uses nothing.
pub async fn try_borrowed(connector: &Path, data_dir: &Path, grant: &str, port: u16) -> Check {
    let daemon = format!("http://127.0.0.1:{port}");
    let provider = LocalProvider {
        id: "borrowed".into(),
        display_name: "Borrowed tool".into(),
        kind: ProviderKind::CustomAcp,
        command_path: connector.to_string_lossy().into(),
        command_args: vec!["--grant".into(), grant.into(), "--daemon-url".into(), daemon],
        enabled: true,
    };
    let tried = tools::check_tool(&provider, data_dir).await;
    let (status, detail) = match tried.status {
        ToolStatus::Ready => (Status::Ok, "It opened, so T3 Code can use it.".to_string()),
        ToolStatus::SignedOut => (Status::Friend, "The tool is signed out on your friend's computer.".into()),
        ToolStatus::Missing => (Status::Fail, "TokenShare's connector is missing. Reinstall TokenShare.".into()),
        ToolStatus::Failed => {
            // The connector adds how to get here, which whoever reads this already knows.
            let why = tried.detail.as_deref().unwrap_or_default().split("

").next().unwrap_or_default();
            let theirs = why.contains("on your friend's computer");
            (if theirs { Status::Friend } else { Status::Fail }, why.to_string())
        }
    };
    let title = "Opening a session like T3 Code does";
    let result = check("borrowed-session", title, Goal::Borrow, status, detail).evidence(json!(tried));
    if status == Status::Friend && tried.status == ToolStatus::Failed {
        return result.message("TokenShare can't start the tool you're sharing with me. Can you open Settings in TokenShare and press Set up and test?".into());
    }
    if tried.status == ToolStatus::SignedOut {
        return result.message("TokenShare says the tool you're sharing with me is signed out on your computer. Can you sign in again, then press Set up and test in TokenShare's settings?".into());
    }
    result
}

/* This computer's own tools */

async fn tool_checks(exam: &Exam, state: &PersistedState, paths: &Paths) -> Vec<Check> {
    let here: Vec<&LocalProvider> = state
        .local_providers
        .iter()
        .filter(|p| p.enabled && tools::is_on_this_computer(p, &exam.data_dir))
        .collect();
    if here.is_empty() {
        let looked: Vec<_> = state.local_providers.iter().map(|p| &p.command_path).collect();
        let none = "Claude Code and OpenCode aren't on this computer. You need one of them to share.";
        let unix = "curl -fsSL https://claude.ai/install.sh | bash";
        return vec![check("tools", "A tool to share", Goal::Share, Status::Fail, none)
            .evidence(json!({ "lookedFor": looked }))
            .fix(
                "Install the one you have a plan for, then sign in. This command is for Claude Code; OpenCode is at opencode.ai.",
                install("irm https://claude.ai/install.ps1 | iex", unix, unix),
            )
            .ask_first()];
    }
    let node = tools::find_program("node");
    let node_version = match &node {
        Some(node) if exam.deep => tools::version_of(node).await,
        _ => None,
    };
    let is_ready = |p: &LocalProvider| {
        !tools::needs_helper(p, &exam.data_dir)
            && state.tool_checks.get(&p.id).is_some_and(|c| c.status == ToolStatus::Ready)
    };
    // One working tool is enough to share.
    let bad = if here.iter().any(|p| is_ready(p)) { Status::Warn } else { Status::Fail };
    let cli = quoted(&paths.cli);
    let one = |p: &LocalProvider| {
        let last: Option<&ToolCheck> = state.tool_checks.get(&p.id);
        let launch = tools::find_tool(p, &exam.data_dir);
        let claude = tools::uses_claude_helper(p);
        let evidence = json!({
            "starts": launch.map(|l| l.program),
            "lastTest": last,
            "node": claude.then(|| json!({ "path": node, "version": node_version })),
        });
        let result = |status, detail: &str| {
            check(&format!("tool:{}", p.id), &p.display_name, Goal::Share, status, detail).evidence(evidence.clone())
        };
        let too_old = node_version.as_deref().is_some_and(|v| !tools::node_is_new_enough(v));
        if claude && (node.is_none() || too_old) {
            return result(bad, &format!("Sharing Claude Code needs Node.js {MIN_NODE_MAJOR} or newer."))
                .fix("Install Node.js.", install("winget install --id OpenJS.NodeJS.LTS -e", "brew install node", ""))
                .ask_first();
        }
        if tools::needs_helper(p, &exam.data_dir) {
            return result(bad, "Needs a 380 MB add-on")
                .fix("Download it into TokenShare's own folder.", Some(format!("{cli} setup --goal share --install-claude-addon")))
                .ask_first();
        }
        let test = Some(format!("{cli} setup --goal share"));
        match last.map(|c| c.status) {
            Some(ToolStatus::Ready) => result(Status::Ok, "Ready"),
            None => result(bad, "Not tested yet")
                .fix("Start it once to check. It sends no prompt and uses none of the plan.", test),
            Some(ToolStatus::SignedOut) => result(bad, "Signed out")
                .fix("Sign in yourself in a terminal, then test it again.", sign_in(p)),
            Some(ToolStatus::Missing) => {
                result(bad, "It wasn't found the last time it was tested.").fix("Test it again.", test)
            }
            Some(ToolStatus::Failed) => {
                let why = last.and_then(|c| c.detail.as_deref());
                result(bad, why.unwrap_or("It started but didn't open a session.")).fix("Test it again.", test)
            }
        }
    };
    here.into_iter().map(one).collect()
}

fn sign_in(provider: &LocalProvider) -> Option<String> {
    match provider.kind {
        ProviderKind::ClaudeCode => Some("claude auth login".into()),
        ProviderKind::OpenCode => Some("opencode auth login".into()),
        ProviderKind::CustomAcp => None,
    }
}

fn background_check(state: &PersistedState, paths: &Paths, start: Option<bool>) -> Check {
    let evidence = json!({ "keepRunning": state.keep_running, "startWithComputer": start });
    let title = "Running in the background";
    if state.keep_running {
        let on = "Stays on when you close the window";
        return check("background", title, Goal::Share, Status::Ok, on).evidence(evidence);
    }
    check("background", title, Goal::Share, Status::Warn, "Friends are cut off when you close the window.")
        .evidence(evidence)
        .fix(
            "Keep it running in the tray, and start it with the computer.",
            Some(format!("{} setup --goal share --keep-running on --start-with-computer on", quoted(&paths.cli))),
        )
        .ask_first()
}

/* The prompt */

/// A brief for whichever agent the user has. It says what is true and what to respect, and leaves
/// the how to the agent.
pub fn agent_prompt(report: &Report, problem: Option<&str>, grant: Option<&str>) -> String {
    let cli = quoted(&report.paths.cli);
    let task = match (problem, report.goal) {
        (Some(_), _) => "Find out why TokenShare isn't working on this computer and fix it.",
        (None, Goal::Borrow) => "Get this computer ready to use a friend's AI coding plan through TokenShare and T3 Code.",
        (None, Goal::Share) => "Get this computer ready to share my AI coding plan with friends through TokenShare.",
        (None, Goal::Both) => "Get this computer ready to share my AI coding plan and use friends' plans through TokenShare and T3 Code.",
    };
    let doctor = match grant {
        Some(grant) => format!("doctor --json --test --grant {grant}"),
        None => format!("doctor --json --test --goal {}", report.goal.name()),
    };
    let done = match (grant, report.goal) {
        (Some(_), _) => "Done means that command opens a real session on the borrowed tool, not only that the list looks fine.",
        (None, Goal::Borrow) => "Done means that command passes. Once I've entered a friend's code, it also means `--grant <id>` opens a real session on their tool.",
        (None, _) => "Done means that command opens a real session on at least one of my tools, not only that the list looks fine.",
    };

    let mut text = format!("{task}\n");
    if let Some(problem) = problem {
        let when = report.checked_at.format("%Y-%m-%d %H:%M UTC");
        text.push_str(&format!("\nWhat I saw ({when}):\n> {}\n", problem.trim().replace('\n', "\n> ")));
    }
    text.push_str("\nWhat TokenShare found just now:\n");
    for check in &report.checks {
        let status = match check.status {
            Status::Ok => "ok",
            Status::Warn => "works, could be better",
            Status::Fail => "problem",
            Status::Friend => "problem on my friend's side",
            Status::Unknown => "unknown",
        };
        text.push_str(&format!("- {} ({status}): {}\n", check.title, check.detail));
    }
    text.push_str(&format!(
        "
Where to look:
- `{cli} {doctor}` checks everything and returns the evidence. Its fixes are suggestions, so trust what you find over them.
- `{cli} guide` explains how the pieces connect and what each command changes.
- Log: {log}
- Source: {REPOSITORY}

{done} If the cause is on my friend's computer, say so and give me the message to send them.

Please respect these:
- Ask me before installing anything, before the 380 MB Claude Code add-on, and before changing what runs in the background or at startup.
- I sign in to tools myself. Open the sign-in for me, then test again.
- In T3 Code's settings, change only TokenShare's own entries.
- Don't turn off or bypass SmartScreen, Gatekeeper or antivirus.
- Codes, limits and switching sharing on are mine to handle in the app. Never ask me to paste a TS- or SQ- code here, and don't print identity.key, local.key or the secrets in state.json.
",
        log = report.paths.log.display(),
    ));
    crate::private::redact(&text)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokenshare_core::grant::PolicyMode;
    use tokenshare_core::quotas::BorrowedGrantQuotaState;

    fn exam(data_dir: &Path, goal: Goal, state: PersistedState) -> Exam {
        Exam {
            data_dir: data_dir.into(),
            programs: data_dir.into(),
            state: Ok(state),
            goal,
            grant: None,
            deep: false,
            start_with_computer: None,
        }
    }

    fn free_port() -> u16 {
        std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port()
    }

    fn status(report: &Report, id: &str) -> Option<Status> {
        report.checks.iter().find(|c| c.id == id).map(|c| c.status)
    }

    #[tokio::test]
    async fn each_goal_only_checks_what_it_needs() {
        let dir = tempfile::TempDir::new().unwrap();
        let state = PersistedState { daemon_port: free_port(), local_providers: vec![], ..Default::default() };
        let borrow = examine(exam(dir.path(), Goal::Borrow, state.clone())).await;
        assert!(status(&borrow, "t3-code").is_some() && status(&borrow, "tools").is_none());
        let share = examine(exam(dir.path(), Goal::Share, state)).await;
        assert!(status(&share, "t3-code").is_none());
        assert_eq!(status(&share, "tools"), Some(Status::Fail));
        assert_eq!(status(&share, "app"), Some(Status::Fail));
        assert!(!share.ok && !share.ready.share);
    }

    #[tokio::test]
    async fn tells_a_taken_port_from_a_closed_app() {
        let dir = tempfile::TempDir::new().unwrap();
        let taken = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = taken.local_addr().unwrap().port();
        // Accepts and hangs up, like a program that doesn't speak HTTP.
        tokio::spawn(async move { while taken.accept().await.is_ok() {} });
        let state = PersistedState { daemon_port: port, ..Default::default() };
        let report = examine(exam(dir.path(), Goal::Borrow, state)).await;
        assert!(report.checks[0].detail.contains("Another program"), "{:?}", report.checks[0]);

        let state = PersistedState { daemon_port: free_port(), ..Default::default() };
        let report = examine(exam(dir.path(), Goal::Borrow, state)).await;
        assert!(report.checks[0].detail.contains("isn't open"), "{:?}", report.checks[0]);
    }

    #[test]
    fn says_whose_side_a_problem_is_on() {
        let answer = |quota, connected_here| FriendAnswer { quota, error: Some("timed out".into()), connected_here };
        let away = friend_check("g", "Sam's Claude Code", "Sam", &answer(None, true));
        assert_eq!(away.status, Status::Friend);
        assert!(away.message_for_friend.unwrap().contains("Sam's Claude Code"));
        // With no connection here, Sam has nothing to fix.
        let offline = friend_check("g", "Sam's Claude Code", "Sam", &answer(None, false));
        assert_eq!(offline.status, Status::Fail);
        assert!(offline.message_for_friend.is_none());

        let mut quota = BorrowedGrantQuotaState {
            grant_id: "g".into(),
            provider_instance_id: "ts-g".into(),
            display_name: "Sam's Claude Code".into(),
            policy_mode: PolicyMode::Combined,
            used_percent: 10.0,
            lender_remaining_pct: None,
            lender_floor_pct: None,
            resets_at: None,
            online: true,
            revoked: false,
            plan_share: None,
            expires_at: None,
        };
        assert_eq!(friend_check("g", "n", "Sam", &answer(Some(quota.clone()), true)).status, Status::Ok);
        quota.online = false;
        let paused = friend_check("g", "n", "Sam", &answer(Some(quota), true));
        assert!(paused.detail.contains("paused"));
    }

    #[tokio::test]
    async fn the_prompt_carries_the_problem_but_no_code() {
        let dir = tempfile::TempDir::new().unwrap();
        let state = PersistedState { daemon_port: free_port(), ..Default::default() };
        let report = examine(exam(dir.path(), Goal::Borrow, state)).await;
        let code = format!("TS-{}", "x7Kq2mXr91Tb".repeat(20));
        let prompt = agent_prompt(&report, Some(&format!("It failed on {code}")), Some("grant-1"));
        assert!(prompt.contains("It failed on TS-[hidden]") && !prompt.contains(&code));
        assert!(prompt.contains("--test --grant grant-1"));
    }
}
