# TokenShare

**Pool your AI coding subscriptions with friends, right inside T3 Code.**

[![Latest release](https://img.shields.io/github/v/release/notnotnotnoone/tokenshare?style=flat-square&label=release)](https://github.com/notnotnotnoone/tokenshare/releases/latest)
[![License: MIT](https://img.shields.io/github/license/notnotnotnoone/tokenshare?style=flat-square&color=blue)](LICENSE)
[![Platform: Windows and macOS](https://img.shields.io/badge/installer-Windows%20%7C%20macOS-4a4a4a?style=flat-square)](#download)

![The TokenShare board in dark theme, showing sample data](docs/screenshots/board-dark.png)

TokenShare lets a few friends share the unused part of their AI coding plans. You make a `TS-...` code with limits and send it to a friend. They paste it into TokenShare, and your Claude Code or OpenCode shows up in their **T3 Code** as a provider they can pick for any project.

Turns run on your computer, through the official CLI you are already signed in to. Your login never leaves your machine, and there is no TokenShare server in the middle.

## Download

**[Download the latest Windows installer](https://github.com/notnotnotnoone/tokenshare/releases/latest)** (Windows 10/11, x64, about 8 MB)

The installer isn't code-signed yet. Windows SmartScreen will ask you to confirm: click **More info**, then **Run anyway**.

### macOS

For macOS 13.3 or newer, download the `.dmg` from the [latest release](https://github.com/notnotnotnoone/tokenshare/releases/latest). It needs a Mac with Apple Silicon (M1 or later). Intel Macs can [build from source](#build-from-source).

1. Open the `.dmg` and drag TokenShare into **Applications**. Run it from there, because T3 Code is told where the app is.
2. Open it once. macOS will refuse, since the app isn't signed with an Apple developer account.
3. Go to **System Settings → Privacy & Security**, scroll down and click **Open Anyway**.

Git comes with Apple's command line tools. If you don't have it, run `xcode-select --install`.

Closing the window can leave TokenShare in the menu bar. Click its Dock icon to bring the window back.

Each person needs:

- **T3 Code**, to use a friend's tool and to see your own quota.
- **Git**, plus a shared remote. To borrow a friend's tool on a project, the project needs an `origin` remote that both of you can push to, such as a shared GitHub repo.
- **Something to share:** [OpenCode](https://opencode.ai), or Claude Code with **Node.js 22 or newer** (TokenShare downloads the add-on Claude Code needs; see below).

## First run

Say whether you want to use a friend's plan, share your own, or both. TokenShare checks this computer for what that needs and lists what's left to do. Then pick a way to finish:

- **Set up for me** gets your own tools ready to share. It asks before downloading the Claude Code add-on (about 380 MB, installed into TokenShare's own folder, nothing global), starts each tool in an empty session to make sure it works, and offers to keep TokenShare running in the background. The add-on then updates itself, so friends get new Claude models.
- **Copy prompt for agent** hands the job to your own agent, with what TokenShare found. The list updates while it works.

Only tools that pass the test can be shared. You can rerun setup, or change the background options, from **Settings** at any time.

<img src="docs/screenshots/setup.png" alt="The first screen: pick what you want to do, see what's left, and set it up yourself or with an agent" width="720">

## Set up with your agent

Any agent that can use a terminal can install TokenShare and T3 Code, set them up and find out why something stopped working. If you have nothing installed yet, paste this:

```text
Set up TokenShare on this computer so I can use a friend's AI coding plan in T3 Code. Read https://github.com/notnotnotnoone/tokenshare/blob/master/AGENT_SETUP.md first; it explains how the pieces connect and what is mine to decide. My goal is "borrow".

Ask me before you install anything. When everything is ready, tell me to open TokenShare and enter my friend's code there. Never ask me to paste the code here.
```

To share your own plan, change the goal to "share".

Once TokenShare is installed, errors an agent could fix have a **Copy prompt for agent** button, and there is one in **Settings** for everything else. If a friend's tool can't open in a T3 Code chat, the chat says why and, when it needs repair, which command to run, so you can hand that thread to your own agent. When the problem is on your friend's computer, TokenShare says so and gives you a message to send them.

Agents use the `tokenshare` command that is installed next to the app. `tokenshare doctor` checks everything, `tokenshare setup` and `tokenshare repair-t3` fix what TokenShare owns, and `tokenshare guide` prints [AGENT_SETUP.md](AGENT_SETUP.md). It can't make codes, change limits or switch sharing on. Its output, the prompts and the log in `~/.tokenshare/logs` leave out codes and API keys.

## How sharing works

1. **Share.** Pick a friend's name, one or more tools, how much, and how long the code lasts: say 20% of every 5-hour limit for 7 days, 10% of your weekly limit for 2 hours, or $15. **Create code** gives you one `TS-...` code that covers every tool you picked.
2. **Enter the code.** They paste the code into **Enter a code** (or press Ctrl+V anywhere on the board) and see what it is before adding it. TokenShare adds each tool to their T3 Code settings as a local provider (something like *"Sam's Claude Code"*) and adds TokenShare's quota feed to T3 Code's usage limits. T3 Code picks up the change without a restart.
3. **Work.** They open a project in T3 Code and pick your provider. Each turn runs on your computer, in its own copy of their project under `~/.tokenshare/worktrees/`, with its own tool process, so several friends can use your quota at once.
4. **Sync back.** Before and after each turn, changes travel through the project's git remote. Uncommitted edits are included. Nothing touches their current branch or staging area, and the temporary `refs/tokenshare/<session>` ref on the remote is removed when the session ends. If a returning edit conflicts with something they changed, the patch is kept in the project's `.git` folder.

Your T3 Code chats and history stay yours. A borrower can open only threads they started, and requests to list your other sessions, start their own MCP servers, or change your setup are refused.

## Squads

A squad is a shared pool. Start one, send its `SQ-...` invite, and everyone in it can add a slice of their own limit in one tap: **Add 2%**, **Add 5%**, up to **Add 40%** of the weekly or 5-hour limit, or some dollars.

Each tool in the pool shows up in T3 Code as one provider, named like "Claude Code (Your squad)". A session runs on whichever online member has the most left, and moves to someone else once that share runs out. A thread stays on the computer it started on, so start a new one after a move.

The squad tile lists every plan in the pool: whose it is, who is running on it right now, which one your next thread will use, and what's left. If someone uses up their own plan, their line says so, so it doesn't look like the squad took it.

A one-tap share ends when that limit resets, unless you pick something else beside it: a set time, or no end, which refills it at every reset. The squad's sheet also takes a custom length. Parts that end at different times are kept apart, so adding 5% for two hours doesn't cut short the 10% you left in. **Take back** pulls a part out early. There is no owner and no server: members keep each other up to date directly. Anyone with the invite can join and use the pool, and nobody can be removed, so only send it to people you'd trust with your computer.

## The board

| Light theme | Share a friend's tool |
| --- | --- |
| ![The board in light theme](docs/screenshots/board-light.png) | ![The Share sheet with a live preview of the friend's tile](docs/screenshots/share.png) |

Everything about your quota in one place:

- **Your plan** shows your 5-hour session limit and your weekly limit as separate bars, and the floor where friends get stopped. It warns you when your own use eats into what you promised.
- **Friends using yours** shows what each friend has spent this window; whoever is running right now is highlighted, with turns, tokens and estimated spend.
- **Used by friends** and **Next resets** show your total and when each friend's limit resets.
- **Squad ledger** ranks the group by what they lent and took. It is the one place the app lets its hair down.
- **A tile for each friend's tool you can use** shows each friend's tool you can use: their remaining quota, yours left, status, and when it resets.

Limits are set per code in the Share sheet:

- **5-hour limit** or **Weekly limit:** a percentage of your plan's own limit. It refills when that limit resets, and is counted separately for each tool.
- **Dollars:** estimated at API prices, not what your plan actually costs. Shared by every tool the code covers.
- **How long the code works:** until your next reset, 2 hours to 20 days, a length you type, or no end. With several tools on one code, each stops at its own reset.
- **More limits:** a safety floor that stops lending when your own remaining quota drops too low, how often a dollar amount refills, and a token cap.

**Pause sharing with everyone** stops every friend at once without revoking anyone. **Revoke** cuts one friend off for good; TokenShare asks first.

## Where the quota numbers come from

Your quota is measured, not typed in.

1. **T3 Code first.** TokenShare reads the provider snapshots T3 Code saves in `~/.t3/caches/` (for Claude Code and OpenCode). It refreshes its reading every minute.
2. **Claude Code backup.** If T3 Code's copy is more than five minutes old (30 seconds after you press Refresh), TokenShare asks the official `claude` CLI the same `get_usage` question T3 Code asks. No prompt runs, and TokenShare never sees your login token.
3. **Typed in by hand.** A tool neither route can read uses the percentage you enter, and the board says it was set by you.

Remaining quota is 100 minus the most-used whole-plan window. Limits for a single model are ignored, a window past its reset counts as unused, and a failed check keeps the last known reading.

A plan with nothing left on either limit stops every share of it until that limit resets, so a weekly share also waits while your 5-hour limit is used up.

The safety floor for a friend is checked against this number for the tool you are sharing with them.

**How percent shares are counted.** Tools don't report what one turn costs as a percentage of your plan, so TokenShare watches your limit move. Whatever it rises by while a friend is running counts as theirs. If you use the same tool at the same moment, some of your use is counted as theirs, so a friend can get a little less than you offered. A turn already running is allowed to finish, so the last one can go over.

## What you're agreeing to

Sharing here is generous, and it trusts people. Read this before you send a code.

- **Their prompts run on your computer, signed in as you.** The tool can read and change any file your account can, not just the project copy. There is no sandbox. The borrower answers the tool's permission prompts. Only share with people you trust.
- **Your accepted codes stay valid across restarts.** TokenShare saves a network identity in `~/.tokenshare/identity.key`, so codes you already sent keep working after you restart the app. Revoking a friend, or the **Sharing on** switch, ends access.
- **Borrowing sends your project through your git remote.** That includes uncommitted changes, to whoever controls that remote (in practice, your friend). Don't borrow on a project with secrets you don't want on that remote.
- **Connections are peer-to-peer and encrypted.** TokenShare uses [Iroh](https://www.iroh.computer) (QUIC with hole punching and relay fallback). Iroh's public relay servers only help two machines find each other and forward encrypted packets when a direct connection isn't possible.

## Build from source

To build or change TokenShare you need:

- Rust (stable, via [rustup](https://rustup.rs)) and Node.js 20+ with npm
- Git
- On Linux, Tauri's system dependencies ([listed here](https://v2.tauri.app/start/prerequisites/))

From the repo root, one command installs frontend dependencies, builds the shim, and launches the app in development mode:

```powershell
npm run quickstart          # picks quickstart.ps1 on Windows, quickstart.sh elsewhere
```

| Task | Command |
| --- | --- |
| Run all Rust tests | `cargo test --workspace` |
| Run the three opt-in live checks (real `claude` CLI, real tools, two nodes over the public relay; needs accounts and network) | `cargo test --workspace -- --ignored` |
| Type-check and build the UI | `npm run build` |
| Build an installer for this computer into `target/release/bundle/` (`nsis/` on Windows, `dmg/` on macOS) | `npm run installer` |
| Run the desktop app in dev mode | `npm run tauri dev` |

`cargo test --workspace` runs over 50 automated tests, including a full lender-and-borrower session over two local TokenShare nodes (needs Node.js and git).

### Project layout

| Path | What it is |
| --- | --- |
| `crates/tokenshare-core` | Grant policy and limits, `TS-...` codes, T3 Code quota format and `settings.json` patcher, shadow-ref git sync, shared ledger |
| `crates/tokenshare-p2p` | Iroh node, lender sessions and worktree tool runner, quota reader, local HTTP/WebSocket daemon on `127.0.0.1:4242` |
| `crates/tokenshare-cli` | The `tokenshare` command: checks, setup and repair |
| `crates/tokenshare-shim` | Small CLI that T3 Code starts for a borrowed provider; bridges ACP over stdio to the local daemon |
| `src-tauri` | Tauri v2 desktop app: tray, startup, commands, saved state in `~/.tokenshare/` |
| `src` | React + TypeScript UI: the board and its sheets |
| `AGENT_SETUP.md` | Setup and troubleshooting guide for agents, also printed by `tokenshare guide` |
| `docs/SPEC.md` | Design specification |
| `DESIGN.md` | Colors, type and layout rules |

## Status

TokenShare is **0.3.0** and early. What has been checked and what hasn't:

- **Built and tested on Windows 11, x64.** Percentage shares, multi-tool codes and squads are new in 0.2.0 and covered by automated tests, but not yet used by hand between real people.
- **Setup with an agent is new in 0.3.0.** The `tokenshare` command and the setup screen were tried on a computer that already had the tools. An agent hasn't yet done a full setup on a clean one.
- **macOS has not been tried by hand on a Mac.** A GitHub Actions job runs the tests and builds the `.dmg` for Apple Silicon.
- **Linux builds from source but is untested by us.**
- **Sharing is covered by automated two-computer tests**, including a lender restart while a code is already in use. It has not yet been tried by hand between two separate computers, and redeeming a code into T3 Code on another person's machine has not been tested end to end.
- **No sandbox**, no code signing, and no installer for Linux.

## License

[MIT](LICENSE). Use it, change it, share it.
