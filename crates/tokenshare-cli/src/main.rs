//! `tokenshare`: checks, setup and repair for people and their agents. It can't make codes, change
//! limits or switch sharing on, because a friend's prompt running here could start it too.

use std::path::{Path, PathBuf};
use std::process::ExitCode;

use anyhow::{bail, Context, Result};
use clap::{Args, Parser, Subcommand, ValueEnum};
use serde_json::{json, Value};

use tokenshare_p2p::doctor::{self, Exam, Goal, Report, Status};
use tokenshare_p2p::local::{ask_app, perform, who_answers, LocalRequest, OnPort};
use tokenshare_p2p::private::redact;
use tokenshare_p2p::state::{default_data_dir, is_held, AppStore, PersistedState};
use tokenshare_p2p::tools;

const GUIDE: &str = include_str!("../../../AGENT_SETUP.md");

#[derive(Parser)]
#[command(name = "tokenshare", version, about = "Check, set up and repair TokenShare on this computer")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Check everything and say what is wrong. Exits with 1 when something is.
    Doctor {
        #[command(flatten)]
        about: About,
        /// One borrowed tool, by the id in its error message.
        #[arg(long)]
        grant: Option<String>,
        /// Also open a real session: on your own tools, or on the borrowed tool given with --grant.
        /// Sends no prompt, so it uses none of anyone's plan.
        #[arg(long)]
        test: bool,
    },
    /// Test your tools and correct T3 Code. Downloads and background changes only happen when asked for.
    Setup {
        #[command(flatten)]
        about: About,
        /// Download the Claude Code add-on (380 MB) into TokenShare's own folder.
        #[arg(long)]
        install_claude_addon: bool,
        /// Keep running in the tray when the window closes.
        #[arg(long)]
        keep_running: Option<Switch>,
        /// Start TokenShare with the computer.
        #[arg(long)]
        start_with_computer: Option<Switch>,
    },
    /// Add or correct TokenShare's own entries in T3 Code's settings, after a backup.
    RepairT3 {
        /// Only this borrowed tool.
        #[arg(long)]
        grant: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Print how TokenShare works and how to set it up, written for agents.
    Guide,
}

#[derive(Args)]
struct About {
    #[arg(long, value_enum, default_value = "both")]
    goal: For,
    #[arg(long)]
    json: bool,
}

#[derive(Clone, Copy, ValueEnum)]
enum For {
    Borrow,
    Share,
    Both,
}

impl From<For> for Goal {
    fn from(value: For) -> Self {
        match value {
            For::Borrow => Goal::Borrow,
            For::Share => Goal::Share,
            For::Both => Goal::Both,
        }
    }
}

#[derive(Clone, Copy, PartialEq, ValueEnum)]
enum Switch {
    On,
    Off,
}

/// Where changes go: through the app while it is open, else straight to its saved state.
enum Host {
    App { data_dir: PathBuf, port: u16 },
    Alone(AppStore),
}

impl Host {
    async fn find(data_dir: PathBuf, programs: &Path) -> Result<Self> {
        let state = doctor::saved_state(&data_dir).map_err(anyhow::Error::msg)?;
        let port = state.daemon_port;
        if matches!(who_answers(port).await, OnPort::TokenShare { .. }) {
            return Ok(Host::App { data_dir, port });
        }
        if is_held(&data_dir) {
            bail!("TokenShare is open but isn't answering on port {port}. Run `doctor` to see why. Nothing was changed.");
        }
        let store = AppStore::load(Some(data_dir))?;
        store.hold()?;
        let _ = store.shim_path.set(doctor::program(programs, "tokenshare-shim"));
        Ok(Host::Alone(store))
    }

    async fn ask(&self, request: LocalRequest) -> Result<Value> {
        match self {
            Host::App { data_dir, port } => ask_app(data_dir, *port, &request).await,
            Host::Alone(store) => perform(store, None, request).await,
        }
    }
}

struct Here {
    data_dir: PathBuf,
    programs: PathBuf,
}

impl Here {
    async fn examine(&self, goal: Goal, grant: Option<String>) -> Report {
        doctor::examine(Exam {
            data_dir: self.data_dir.clone(),
            programs: self.programs.clone(),
            state: doctor::saved_state(&self.data_dir),
            goal,
            grant,
            deep: true,
            start_with_computer: None,
        })
        .await
    }

    /// Starts every tool that is here and has what it needs. Returns what couldn't be started at all.
    async fn test_tools(&self, host: &Host) -> Result<Vec<String>> {
        let state: PersistedState = doctor::saved_state(&self.data_dir).map_err(anyhow::Error::msg)?;
        let mut problems = Vec::new();
        for tool in state.local_providers.iter().filter(|p| p.enabled) {
            if tools::find_tool(tool, &self.data_dir).is_none() {
                continue;
            }
            eprintln!("Starting {} to check it", tool.display_name);
            if let Err(e) = host.ask(LocalRequest::TestTool { id: tool.id.clone() }).await {
                problems.push(format!("{}: {e:#}", tool.display_name));
            }
        }
        Ok(problems)
    }
}

#[tokio::main]
async fn main() -> ExitCode {
    match run(Cli::parse().command).await {
        Ok(true) => ExitCode::SUCCESS,
        Ok(false) => ExitCode::from(1),
        Err(e) => {
            eprintln!("{}", redact(&format!("{e:#}")));
            ExitCode::from(2)
        }
    }
}

async fn run(command: Command) -> Result<bool> {
    let program = std::env::current_exe().context("find this program")?;
    let here = Here {
        data_dir: default_data_dir(),
        programs: program.parent().context("find this program's folder")?.to_path_buf(),
    };
    match command {
        Command::Guide => {
            print!("{GUIDE}");
            Ok(true)
        }
        Command::Doctor { about, grant, test } => {
            let goal = if grant.is_some() { Goal::Borrow } else { about.goal.into() };
            let mut problems = Vec::new();
            if test && goal != Goal::Borrow {
                // Its results show up in the report, so a failure to test must not hide the rest.
                match Host::find(here.data_dir.clone(), &here.programs).await {
                    Ok(host) => problems = here.test_tools(&host).await?,
                    Err(e) => problems.push(format!("{e:#}")),
                }
            }
            let mut report = here.examine(goal, grant.clone()).await;
            if let (Some(grant), true) = (&grant, test) {
                let port = doctor::saved_state(&here.data_dir).map_or(4242, |s| s.daemon_port);
                report.add(doctor::try_borrowed(&report.paths.connector, &here.data_dir, grant, port).await);
            }
            show(&report, about.json, &problems);
            Ok(report.ok && problems.is_empty())
        }
        Command::Setup { about, install_claude_addon, keep_running, start_with_computer } => {
            let goal = Goal::from(about.goal);
            let host = Host::find(here.data_dir.clone(), &here.programs).await?;
            let mut problems = Vec::new();
            if keep_running.is_some() || start_with_computer.is_some() {
                let on = |s: Option<Switch>| s.map(|s| s == Switch::On);
                let request = LocalRequest::Background { keep_running: on(keep_running), start_with_computer: on(start_with_computer) };
                note(&mut problems, host.ask(request).await);
            }
            if install_claude_addon {
                eprintln!("Downloading the Claude Code add-on. This takes a few minutes");
                note(&mut problems, host.ask(LocalRequest::InstallClaudeAddon).await);
            }
            if goal != Goal::Borrow {
                problems.extend(here.test_tools(&host).await?);
            }
            if goal != Goal::Share {
                note(&mut problems, host.ask(LocalRequest::RepairT3 { grant: None }).await);
            }
            // Lets go of the saved state, so the checks see it as it now is.
            drop(host);
            let report = here.examine(goal, None).await;
            show(&report, about.json, &problems);
            Ok(report.ok && problems.is_empty())
        }
        Command::RepairT3 { grant, json: as_json } => {
            let host = Host::find(here.data_dir.clone(), &here.programs).await?;
            let changed = host.ask(LocalRequest::RepairT3 { grant }).await?;
            if as_json {
                println!("{}", json!({ "changed": changed }));
            } else {
                match changed.as_array().map_or(0, Vec::len) {
                    0 => println!("Every borrowed tool was already right in T3 Code."),
                    n => println!("Corrected {n} in T3 Code. It picks this up without a restart."),
                }
            }
            Ok(true)
        }
    }
}

fn note(problems: &mut Vec<String>, done: Result<Value>) {
    if let Err(e) = done {
        problems.push(format!("{e:#}"));
    }
}

fn show(report: &Report, as_json: bool, problems: &[String]) {
    let problems: Vec<String> = problems.iter().map(|p| redact(p)).collect();
    if as_json {
        let mut value = report.to_json();
        value["problems"] = json!(problems);
        value["ok"] = json!(report.ok && problems.is_empty());
        println!("{}", serde_json::to_string_pretty(&value).unwrap_or_default());
        return;
    }
    for check in &report.checks {
        let mark = match check.status {
            Status::Ok => "ok     ",
            Status::Warn => "note   ",
            Status::Fail => "problem",
            Status::Friend => "friend ",
            Status::Unknown => "unknown",
        };
        println!("{mark}  {}: {}", redact(&check.title), redact(&check.detail));
        if let Some(fix) = &check.fix {
            println!("         {}", redact(&fix.what));
            if let Some(command) = &fix.command {
                println!("         > {command}");
            }
        }
        if let Some(message) = &check.message_for_friend {
            println!("         Send your friend: {}", redact(message));
        }
    }
    for problem in &problems {
        println!("problem  {problem}");
    }
    println!("\nLog: {}", report.paths.log.display());
}
