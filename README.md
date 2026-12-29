# TokenShare

**Share your AI coding subscriptions with friends, right inside T3 Code.**

[![Latest release](https://img.shields.io/github/v/release/notnotnotnoone/tokenshare?style=flat-square&label=release)](https://github.com/notnotnotnoone/tokenshare/releases/latest)
[![License: MIT](https://img.shields.io/github/license/notnotnotnoone/tokenshare?style=flat-square&color=blue)](LICENSE)
[![Platform: Windows x64 and Apple Silicon macOS](https://img.shields.io/badge/installer-Windows%20x64%20%7C%20Apple%20Silicon-4a4a4a?style=flat-square)](#download)

![The TokenShare board in dark theme, showing sample data](docs/screenshots/board-dark.png)

TokenShare lets a few friends share the unused part of their AI coding plans. You invite a friend once, then share as much as you like, for as long as you like. They accept, and your Claude Code or OpenCode shows up in their **T3 Code** as a provider they can pick for any project.

Turns run on your computer, through the official CLI you are already signed in to. Your login never leaves your machine, and there is no TokenShare server in the middle.

Version 0.4.0 is the TypeScript + Electron rewrite. It replaces the Rust + Tauri app and ships only for **Windows x64** and **Apple Silicon macOS**.

## Download

**[Download the latest release](https://github.com/notnotnotnoone/tokenshare/releases/latest)**

Each release has two installers:

- Windows: `TokenShare-<version>-setup.exe` (Windows 10/11, x64)
- macOS: `TokenShare-<version>-arm64.dmg` (Apple Silicon: M1 or later)

### Windows

Run the installer. It installs for the current user. The installer isn't code-signed yet, so Windows SmartScreen will ask you to confirm: click **More info**, then **Run anyway**.

### macOS

Download the `.dmg` and open it. It is for Apple Silicon Macs only; there is no Intel Mac or Linux build.

1. Drag TokenShare into **Applications** and run it from there. T3 Code is told where the app is, and running from the disk image or a translocated copy breaks that. `tokenshare doctor` checks this.
2. The first time, macOS Gatekeeper will refuse it because it is ad-hoc signed, not signed with an Apple Developer ID or notarized. The ad-hoc signature is what lets an Apple Silicon Mac run the app at all.
3. Go to **System Settings → Privacy & Security**, scroll down and click **Open Anyway**.

Don't disable Gatekeeper or remove the quarantine flag. Git comes with Apple's command line tools; if you don't have it, run `xcode-select --install`.

Closing the window leaves TokenShare running in the tray when **Keep running when I close the window** is on (off by default; setup offers to turn it on). Click its Dock or tray icon to bring the window back.

## Updates

From 0.4.1, the installed app looks for a new release when it opens and every six hours, and shows **Update to …** at the top of the board when there is one. Settings has **Check for updates**. Nothing is downloaded or installed until you click, because updating closes TokenShare and stops friends' sessions.

- **Windows:** TokenShare downloads the installer from this repository's releases, checks it against the hash in the release, closes, installs and reopens. The installer isn't code-signed, so that hash and GitHub are what the update is trusted on.
- **macOS:** the app is only ad-hoc signed and can't replace itself. **Open download page** takes you to the release; download the new `.dmg` and replace the app in Applications.

0.4.0 and older can't update themselves: install the latest version by hand once, over the old version.

## Upgrading to 1.0.1

- **Whoever shares their plan should update.** With the newest Claude add-on, 1.0.0 thinks a friend's turn is over the moment it starts, so its cost and its changes can go missing.
- **Friends are charged fairly.** What you spent yourself is now counted too, so your own use no longer lands on whoever was working at the same time. This week's chart is split again that way the first time it can be. What a friend was already charged stays until that limit resets.
- How the two computers talk hasn't changed, so nobody needs a new code.

## Upgrading to 1.0.0

- **Everyone should update.** It is 0.8.0 with only fixes, and one of them keeps your chats from going to the wrong person in a squad.
- How the two computers talk hasn't changed, so nobody needs a new code.

## Upgrading to 0.8.0

- **T3 Code gets one "Squad" entry per tool,** next to everyone's own. Pick it and each new chat goes to whoever is online with the most left for you.
- **Only the person borrowing has to update.** Nothing changed in how the two computers talk, so friends on 0.4.3 to 0.7.0 should work as they are.

## Upgrading to 0.7.0

- **Projects no longer need a shared repo.** Once both people have 0.7.0, a project goes straight from one computer to the other, and what changed comes back the same way. It still has to be a git project with at least one commit.
- **Your friend's computer gets the project's git history too:** the branch you are on, the branches and tags of its remote as you last fetched them, and your main branch if there is no remote. Files git ignores stay with you.
- **0.4.3 to 0.6.0 keep working with 0.7.0,** through the shared repo as before.

## Upgrading to 0.6.0

- **Both people have to update** for the new parts. 0.4.3 and 0.5.0 still work with 0.6.0, but a friend on them can't share chats or answer when asked for more.
- **Friends can share their chats with the person whose plan they use.** Then that person can follow messages, steps, commands, changes and pictures while a turn runs, and look back for 30 days. It is on by default when you accept a new share, with a box to turn it off.
- **For shares you already have, nothing is shared until you say so.** The board asks once for each friend.
- **You can stop a friend's turn** in every case, even one whose chat isn't shared or who is on an older version.

## Upgrading to 0.5.0

- **Only the person lending has to update.** How the two computers talk hasn't changed since 0.4.3.
- **It keeps a history of friends' turns on the lender's computer:** who, the project's name, the tool, when, how long, cost and how it ended. Prompts, commands, file names and chats aren't in it. It starts when you update, so earlier turns are missing.

## Upgrading to 0.4.3

- **Update both computers.** 0.4.2 and 0.4.3 work together, but commits and pushes only come back when both have 0.4.3, and what a friend can reach on your computer depends on *your* version.
- **Borrowed tools on Windows are repaired when you open the app.** T3 Code had stopped accepting how they were started.

## Upgrading to 0.4.2

- **Everyone in a squad has to update** before you can share with each other. Someone still on 0.4.1 or older shows as needing an update.
- **Squads, their members and one-time codes carry over.** What was in a squad's pool ends, and "Claude Code (Your squad)" leaves T3 Code. Threads that used it can't continue; start a new one on the person's own entry.
- The file from before is kept next to `state.json` as `state.v041.json`.

## Upgrading from 0.3.0

v0.4.0 is a new app under the same name, but it keeps your saved data. Before you upgrade, read this:

- **Quit 0.3.0 and uninstall it first.** The two can't share a data folder: on Windows, quit it from its tray icon and remove it in Settings, Apps. On a Mac, quit it from the menu bar and replace it in Applications. 0.4.0 refuses to start while 0.3.0 is running.
- **Both friends must upgrade to 0.4.0.** v0.4.0 speaks a new protocol (`tokenshare/*/2`). Codes made by v0.3.0 stop working with v0.4.0, and v0.4.0 codes don't work with v0.3.0. After both of you have opened v0.4.0, make new codes and enter them again. Old borrowed tools left in T3 Code can be removed from TokenShare or replaced by entering a new code.
- **Saved data carries over.** On first launch v0.4.0 reads the existing `~/.tokenshare/state.json` and upgrades it in place: your name, settings, tools, codes, squads, borrowed tools and ledger stay. The untouched pre-upgrade file is kept next to it as `~/.tokenshare/state.v030.json`, so you can recover old data or copy it back (with TokenShare closed) if you need to return to v0.3.0.
- **Safety floors need a known plan reading.** v0.3.0 treated a typed-in "100% left" as the whole plan. v0.4.0 treats that old value as unknown, and a safety floor refuses to lend while the lender's remaining plan is unknown. Share a real reading from T3 Code or the `claude` CLI, or enter the percentage again.
- **An unreadable `state.json` is never wiped.** If the file can't be read, TokenShare copies it to `state.unreadable-<timestamp>.json` in the same folder, starts with fresh settings, and says so on the board where you can dismiss the warning.

Your `identity.key` is kept. It keeps this computer's network identity stable, though old codes still have to be replaced because the protocol changed.

## What each person needs

- **T3 Code**, to use a friend's tool and to see your own quota.
- **Git.** To borrow a friend's tool on a project, the project has to be a git repository with at least one commit. It doesn't need to be online anywhere. If one of you has TokenShare 0.6.0 or older, it does need an `origin` remote that both of you can push to, such as a shared GitHub repo.
- **Something to share:** [OpenCode](https://opencode.ai), or Claude Code with **Node.js 22 or newer** (including npm). TokenShare downloads the Claude Code add-on itself; see below.

TokenShare runs on Windows x64 and Apple Silicon macOS only. There are no Linux or Intel Mac builds.

## First run

Say whether you want to use a friend's plan, share your own, or both. TokenShare checks this computer for what that needs and lists what's left to do. Then pick a way to finish:

- **Set up for me** gets your own tools ready to share. It asks before downloading the Claude Code add-on (about 380 MB, installed into TokenShare's own folder, nothing global), starts each tool in an empty session to make sure it works, and offers to keep TokenShare running in the background and start it with the computer. The add-on updates itself, so friends get new Claude models.
- **Copy prompt for agent** hands the job to your own agent, with what TokenShare found. The list updates while it works.

Only tools that pass the test can be shared. You can rerun tests, add or remove custom ACP tools, or change the background options from **Settings** at any time.

<img src="docs/screenshots/setup.png" alt="The first screen: pick what you want to do, see what's left, and set it up yourself or with an agent" width="720">

## Set up with your agent

Any agent that can use a terminal can install TokenShare and T3 Code, set them up and find out why something stopped working. If you have nothing installed yet, paste this:

```text
Set up TokenShare on this computer so I can use a friend's AI coding plan in T3 Code. Read https://github.com/notnotnotnoone/tokenshare/blob/v1.0.1/AGENT_SETUP.md first; it explains how the pieces connect and what is mine to decide. My goal is "borrow".

Ask me before you install anything. When everything is ready, tell me to open TokenShare and enter my friend's code there. Never ask me to paste the code here.
```

To share your own plan, change the goal to "share".

Once TokenShare has opened once, errors an agent could fix have a **Copy prompt for agent** button, and there is one in **Settings** for everything else. If a friend's tool can't open in a T3 Code chat, the chat says why and, when it needs repair, which command to run, so you can hand that thread to your own agent. When the problem is on your friend's computer, TokenShare says so and gives you a message to send them.

### The `tokenshare` command

The app writes two small launcher scripts when it starts:

- Windows: `%USERPROFILE%\.tokenshare\bin\tokenshare.cmd` and `tokenshare-connector.cmd`
- macOS: `~/.tokenshare/bin/tokenshare` and `tokenshare-connector`

They aren't on `PATH`. Run them by their full path (in PowerShell, put `&` before a quoted path). They run the installed app's own binary as Node, so they need no separate Node install. They use the same data folder as the app; `TOKENSHARE_HOME` moves it, and `T3CODE_HOME` moves T3 Code's folder.

| Command | What it does |
| --- | --- |
| `tokenshare doctor [--json] [--goal borrow\|share\|both]` | Checks everything the goal needs and prints what is wrong. Changes nothing. |
| `tokenshare doctor --json --test --goal share` | Also starts each of your tools and opens an empty session. Sends no prompt. |
| `tokenshare doctor --json --test --grant <id>` | Checks one borrowed tool, then opens a session on it the way T3 Code does. Sends no prompt. |
| `tokenshare setup [--goal <goal>] [--install-claude-addon] [--keep-running on\|off] [--start-with-computer on\|off]` | Tests your tools and corrects T3 Code's TokenShare entries. Downloads and background changes only happen when asked for. |
| `tokenshare repair-t3 [--grant <id>] [--json]` | Adds or corrects TokenShare's own entries in T3 Code's settings, after a backup. |
| `tokenshare guide` | Prints the setup and troubleshooting guide for agents. |

While the app is open, commands that change things ask it to do the work, so they never overwrite each other's saved state. While it is closed, `setup` and `repair-t3` can still test tools, download the add-on, fix T3 Code's settings and change keep-running by taking the data-folder lock; `doctor` only reads. Changing **start with the computer** needs TokenShare open. Opening a borrowed session (`doctor --test --grant <id>`) also needs the app open. The command covers checks, setup and repair only. It can't make codes, change limits or switch sharing on. Its output, the prompts and the log in `~/.tokenshare/logs` leave out codes and API keys.

## How sharing works

1. **Invite.** Press **Invite a friend** and send them the `SQ-...` invite. They paste it into **Enter a code** (or press Ctrl+V / Cmd+V anywhere on the board). You do this once per friend, and nobody can use anything yet.
2. **Share.** Press **Share** next to their name and pick the tools, how much and how long: say 20% of every 5-hour limit for 7 days, 10% of your weekly limit for 2 hours, or $15. They press **Accept**, and TokenShare adds each tool to their T3 Code (something like *"Sam's Claude Code"*) together with what's left on it. T3 Code picks up the change without a restart.
3. **Work.** They open a project in T3 Code and pick your provider. Each turn runs on your computer, in its own copy of their project under `~/.tokenshare/worktrees/`, with its own tool process, so several friends can use your quota at once. A thread reopened later gets the same folder, because tools look threads up by folder.
4. **Sync back.** Before and after each turn, changes go straight between the two computers. The first time, all of the project is sent; after that, only what is new. Uncommitted edits are included, and files git ignores aren't. Git works in the copy too: it has their branch, history and name. Commits, branches and tags made during a turn are added to their repository when it ends, and pushes are then made from their computer with their own sign-in, so yours is never used. A branch that changed on their side in the meantime isn't moved; the new commits go on `tokenshare/<branch>` instead. Without new commits, their branch and staging area aren't touched. This needs 0.4.3 or newer on both computers; opening pull requests with `gh` doesn't work, because nobody is signed in to it. With a version before 0.7.0 on either side, changes travel through the project's git remote instead, in temporary `refs/tokenshare/<session>` refs that are removed when the session ends. If a returning edit conflicts with something they changed, their files are left as they are, the friend's version is kept as a `.patch` file in the project's `.git` folder, and files as they were before the turn are kept under `refs/tokenshare-backup`.

Your T3 Code chats and history stay yours. A borrower can open only threads they started, and requests to list your other sessions, start their own MCP servers, or change your setup are refused.

## Squads

A squad is the people you share with. Two of you are a duo, and it becomes a squad when a third person joins with the same invite. You can be in several, and naming them is optional.

- **Joining lets nobody use your plan** until you share it.
- **You see how much each other has left.** Everyone in the squad sees everyone's 5-hour and weekly limits, and the ledger shows who gave and took what. Anyone who joins with the invite sees them too.
- **Share with one person or with Everyone.** Everyone draws from one amount, first come, first served, and it covers the people in the squad at that moment, not whoever joins later.
- **The first share has to be accepted,** once per person and tool. More from the same person on the same tool goes straight in. A length of time starts when they accept.
- **It waits if they're offline.** The board shows what hasn't arrived or been accepted yet, and you can cancel it.
- **One entry per person and tool in T3 Code,** which always runs on that person's plan and goes away when the share ends.

### Let the squad decide

If you don't mind whose plan a chat runs on, pick **Squad's Claude Code** (or whichever tool it is) in T3 Code. There is one for each tool people in your squads share with you.

- **Each new chat goes to whoever is online with the most left for you.** Shares can be a percentage or dollars, so this is a rough comparison. Someone already working on another chat of yours comes after the rest.
- **It stays with that person.** The first answer says who has the chat, and opening it again later goes back to them. If they are offline or stopped sharing, it says so instead of handing the chat to someone else.
- **If the first message can't get through,** the next person gets it. Once someone may have started on it, it isn't sent to anyone else.
- **When nobody can take it, it stops** and tells you why for each person. Your own plan is never used.
- **Your choice about sharing chats still counts** for each person. The chat says so when they can read it.

The board's **Squad** row shows who gets the next chat. Click it for the whole order.

There is no owner and no server: members keep each other up to date directly, and each member's record is signed with their computer's key, so nobody else can speak for them. Anyone with the invite can join and nobody can be removed, so if someone shouldn't be there, leave and start a new one.

### One-time codes

For someone you don't want to invite, the **…** menu on the board has **Make a one-time code**. It takes the same limits and gives you one `TS-...` code for every tool you picked. Whoever has the code can use it. People you've swapped codes with are listed under **Not in a squad**.

## The board

| Light theme | Share with someone |
| --- | --- |
| ![The board in light theme](docs/screenshots/board-light.png) | ![The Share sheet with a live preview of what they get](docs/screenshots/share.png) |

Everything about your quota in one place:

- **Your plan** shows your 5-hour session limit and your weekly limit as separate bars, and the floor where friends get stopped. What each friend may still use is marked in their color. It isn't set aside, so TokenShare warns you before your own use runs into it, and shows stripes once it has. Under each limit it says whether it will last until it resets at the current pace. **Where did it go?** splits both limits by person.
- **The people tile** lists everyone in your squad: how much they have left on their own plan, what you get from them, what they get from you, and anything waiting for an answer. Click someone for the details, or to stop sharing.
- **Live** shows who is running on your plan right now, with turns, tokens and estimated spend.
- **Used by friends** and **Next resets** show your total and when each friend's limit resets.
- **Usage** shows who used your 5-hour or weekly limit over time, from a year down to 2 minutes. Click a bar for the turns behind it.
- **Activity** lists every turn friends ran on your computer, also after TokenShare was closed: who, which project, when, how long, what it cost and how it ended. Failed and stopped turns are added up apart, with a plain reason for each. It also shows when something tried to leave the shared project and was blocked.
- **Squad ledger** ranks the group by what they lent and took. It is the one place the app lets its hair down.

Limits are set per share in the Share sheet:

- **5-hour limit** or **Weekly limit:** a percentage of your plan's own limit. It refills when that limit resets, and is counted separately for each tool.
- **Dollars:** estimated at API prices, not what your plan actually costs. Shared by every tool you picked.
- **How long:** until your next reset, 2 hours to 20 days, a length you type, or no end. With several tools, each stops at its own reset.
- **More limits:** a safety floor that stops lending when your own remaining quota drops too low, how often a dollar amount refills, and a token cap.

**Sharing on** / **Sharing paused** in the top bar stops every friend at once without ending anything; current turns can finish. **Stop** ends one share, and TokenShare asks first.

## Where the quota numbers come from

Your quota is measured, not typed in.

1. **T3 Code first.** TokenShare reads the provider snapshots T3 Code saves in `~/.t3/caches/` (or `$T3CODE_HOME/caches/`) for Claude Code and OpenCode. It refreshes its reading every minute.
2. **Claude Code backup.** If T3 Code's copy is more than five minutes old (30 seconds after you press Refresh), TokenShare asks the official `claude` CLI the same `get_usage` question T3 Code asks. No prompt runs, and TokenShare never sees your login token. A failed check waits a minute before asking again.
3. **Typed in by hand.** A tool neither route can read uses the percentage you enter, and the board says it was set by you.

Remaining quota is 100 minus the most-used whole-plan window. Limits for a single model are ignored, a window past its reset counts as unused, and a failed check keeps the last known reading until it is too old to trust: 15 minutes, or an hour while at least a quarter of every limit is left.

A plan with nothing left on either limit stops every share of it until that limit resets, so a weekly share also waits while your 5-hour limit is used up.

The safety floor for a friend is checked against this number for the tool you are sharing with them. If the remaining plan can't be read and you haven't typed one in, the safety floor refuses use rather than guess.

**How percent shares are counted.** Tools don't report what one turn costs as a percentage of your plan, so TokenShare watches your limit move. In Claude Code, each rise is split between you and your friends by what everyone spent since the last one. What you spent comes from the token counts Claude Code keeps in `~/.claude/projects`, the same ones its own `/cost` adds up. TokenShare reads only those, the model and the time, and sends none of it anywhere. Use on another device or on claude.ai isn't in there, and neither is your own use of OpenCode, so while a friend is running that can still count as theirs. A turn already running is allowed to finish, so the last one can go over.

**Who used what is partly worked out.** TokenShare knows what each friend's turn cost, and sees your limits move. "You" is what is left over, so it is an estimate. What was used while TokenShare wasn't watching is worked out the same way in Claude Code. For other tools it is shown as "Unknown", because nobody can tell whose it was.

## What you're agreeing to

Sharing here is generous, and it trusts people. Read this before you send a code.

- **Their prompts run on your computer, using your plan.** Claude is told to stay in the copy of their project, and TokenShare checks each file and command before it runs and blocks what names anything outside it. Your own Claude setup (`CLAUDE.md`, plugins, hooks, claude.ai connectors such as Gmail) isn't loaded, and git, GitHub and npm are signed out.
- **The lender sees which projects you use their plan for.** TokenShare keeps the name of the project, when each turn ran, how long it took, what it cost, how it ended, and that something was blocked. This stays on the lender's computer, in `~/.tokenshare/history`, without messages, commands or file names.
- **The lender can follow your chats, if you let them.** Sharing them is on when you accept a new share unless you untick it, and you can change it any time in that friend's tool. They then see your messages, what the agent says and does, its commands, changes to files, and pictures it looked at. It is kept for 30 days in `~/.tokenshare/chats` on their computer only, as plain files anyone using that computer can open. Turning sharing off deletes what was kept there, as soon as their TokenShare is online. Nobody can type into your chat. Sharing or not, the work itself runs on their computer.
- **They can use some of your skills.** A few well-known design and coding skills, and 21st.dev if you have it connected, are on to begin with. Open a friend, or **Everyone** in a squad, to pick which. Skills are copied for each session, so a friend can read the ones you share but can't change yours. 21st.dev uses your account, without the parts that spend credits or publish.
- **That is a guard, not a sandbox.** It reads commands before they run, but can't see what a script does once it is running, and that script can open any file your account can. The borrower answers the tool's permission prompts. Only share with people you trust.
- **Other tools are held less tightly.** OpenCode is set to refuse files and shell commands that name folders outside the project, but its rules are simpler and it still loads your own OpenCode config. A custom tool is only signed out of git, GitHub and npm.
- **Your accepted codes stay valid across restarts.** TokenShare saves a network identity in `~/.tokenshare/identity.key`, so codes you already sent keep working after you restart the app. Revoking a friend, or the **Sharing on** switch, ends access. Upgrading from v0.3.0 still requires new codes because the protocol changed.
- **Borrowing sends your project to your friend's computer.** That includes its git history, the branches and tags of its remote, and uncommitted changes, but not files git ignores. Their TokenShare keeps a copy in `~/.tokenshare/repos` until it hasn't been used for 30 days, so the next time only what changed is sent. Don't borrow on a project with secrets in it. With a version before 0.7.0 on either side, it goes through the project's git remote.
- **Connections are peer-to-peer and encrypted.** TokenShare uses [Iroh](https://www.iroh.computer) (QUIC with hole punching and relay fallback). Iroh's public relay servers only help two machines find each other and forward encrypted packets when a direct connection isn't possible.
- **The local helper port is locked down.** The local daemon listens only on `127.0.0.1` and requires the secret in `~/.tokenshare/local.key`; web pages can't use it. The window is sandboxed and talks to the backend only through a narrow preload bridge.

## Troubleshooting

Start with the log and the checks:

- **Log:** `~/.tokenshare/logs/tokenshare.log` on macOS, `%USERPROFILE%\.tokenshare\logs\tokenshare.log` on Windows. It says when each friend's turn started, which kinds of tools ran, why it ended and what it was charged, and how your plan moved between readings. On the borrower's computer, `connector.log` beside it has their side. Codes, API keys, prompts, commands and everything else from a chat are left out. Error messages are kept, and can name files.
- **Checks:** run `tokenshare doctor --json` by its full path (see above), or press **Copy prompt for agent** in TokenShare or in an error message.
- **Everything else:** `tokenshare guide` explains the pieces and every command.

Common problems:

- **"This code came from a different version of TokenShare."** One of you is on v0.3.0 and the other on v0.4.0. Both update to v0.4.0, then make a new code. v0.3.0 codes can't be carried across.
- **"This page only works inside the TokenShare desktop app."** You opened the UI in a browser, or the app's files are missing. Run TokenShare from its installed app (`npm run build` first if running from source).
- **A borrowed tool doesn't appear in T3 Code.** Make sure T3 Code has been opened once on that computer, then run `tokenshare repair-t3`. It edits only TokenShare's entries in `~/.t3/userdata/settings.json` and keeps the first backup as `settings.json.tokenshare.bak`. In T3 Code's settings, open Providers → Usage providers and check TokenShare's HTTP source is on; the address is on the board's Settings sheet.
- **Borrowed tools or shared quotas aren't updating.** TokenShare must be open on both computers and **Sharing on** must be on for the lender. Check both are online; Iroh needs outgoing HTTPS and UDP. `tokenshare doctor --goal borrow` asks the friend's computer through the running app.
- **TokenShare says its port is busy.** The local daemon uses port `4242` by default (`daemonPort` in `state.json`), and retries every five seconds while another program holds it. Close that program, or quit TokenShare, change `daemonPort` in `state.json`, open it again and run `tokenshare repair-t3`. On Windows an excluded port range can block it; `netsh interface ipv4 show excludedportrange protocol=tcp` shows it.
- **macOS won't open the app.** Make sure it's in **Applications** and open it from there, then allow it once in **System Settings → Privacy & Security → Open Anyway**. It is ad-hoc signed, not notarized.
- **Claude Code can't be shared.** Claude Code sharing needs Node.js 22 or newer (with npm, which Node includes) and the 380 MB add-on in `~/.tokenshare/tools/claude/<version>/`. Download it from Settings or with `tokenshare setup --goal share --install-claude-addon`. Sign in by running `claude` once; OpenCode uses `opencode auth login`.
- **TokenShare shows a saved-data warning.** `state.json` couldn't be read, so the old file was copied to `state.unreadable-<timestamp>.json` and a fresh state loaded. Don't delete that copy: it still has your codes and squads. Fix its JSON or restore it with TokenShare closed; `tokenshare doctor` reports the same warning.
- **You want to go back to v0.3.0.** Quit TokenShare, keep a copy of `state.json`, then copy `state.v030.json` to `state.json` (the old app expects its original file). Remember both friends must be on the same version to share codes.

## Build from source

To build or change TokenShare you need:

- **Node.js 22 or newer** (with npm) and Git
- On macOS: Apple's command line tools (`xcode-select --install`)

There is no Rust toolchain and no Cargo build. The Electron shell and the scripts bundled into `dist-app/` are built by `scripts/build.mjs` with esbuild; the UI is built by Vite.

From the repo root:

```powershell
npm ci
npm start          # build the UI and app bundles, then launch Electron
```

| Task | Command |
| --- | --- |
| Install dependencies exactly from the lockfile | `npm ci` |
| Type-check everything (UI, Electron, backend, tests) | `npm run typecheck` |
| Run the automated unit and component tests | `npm test` |
| Build the UI (`dist/`) and app bundles (`dist-app/`) | `npm run build` |
| Build the app bundles only (connector and command) | `npm run build:app` |
| Build the UI only | `npm run build:ui` |
| Run the two-computer end-to-end tests over real Iroh and real git | `npm run test:e2e` |
| Run the desktop app in development after building | `npm start` |
| Preview the UI in a browser with sample data | `npm run dev` |
| Build installers into `release/` (dmg arm64 on macOS, NSIS setup exe on Windows) | `npm run dist` |

`npm run test:e2e` rebuilds `dist-app/` itself, needs network access for Iroh, uses temporary folders, and runs one test file at a time. `npm run dist` runs the full `npm run build` and then electron-builder from `electron-builder.yml`; pass `-- --publish never` to `npm run dist` to build without any chance of uploading. The macOS build uses ad-hoc signing (`mac.identity: "-"` in `electron-builder.yml`) and disabled hardened runtime, matching how v0.3.0 signed its `.dmg`.

To try things without touching your real data, set `TOKENSHARE_HOME` to a temporary folder; `T3CODE_HOME` moves T3 Code's folder the same way. Tests and isolated copies use temporary directories.

### Project layout

| Path | What it is |
| --- | --- |
| `backend/` | Backend in strict TypeScript with no Electron imports: grant policy, share codes, squads, usage ledger, quota readings, git sync, ACP runner, tool discovery/setup, Iroh peer layer, local daemon, T3 Code settings, doctor checks, CLI and connector |
| `electron/` | Electron shell: window, tray, single instance, close-to-tray, start-with-computer, narrow preload bridge (`main.ts`, `preload.ts`) |
| `src/` | React + TypeScript + Vite + Tailwind UI: the board and its sheets |
| `scripts/build.mjs` | Bundles `electron/main.ts`, `electron/preload.ts`, `backend/shim/main.ts` and `backend/cli/main.ts` into `dist-app/*.cjs` with esbuild |
| `test/` | End-to-end tests for two isolated TokenShare copies over real Iroh, with a fake ACP tool and a real git remote |
| `electron-builder.yml` | Packaging config: app id, files, icons, Windows NSIS x64, macOS DMG arm64 with ad-hoc signing |
| `build/` | App icons used by the tray and installers |
| `AGENT_SETUP.md` | Setup and troubleshooting guide for agents; `tokenshare guide` prints the same guidance |
| `docs/SPEC.md` | Design specification |
| `DESIGN.md` | Colors, type and layout rules |

## Status

TokenShare is **1.0.1** and still early. What has been checked and what hasn't:

- **In-app updating hasn't yet installed a real published release.** It is covered by tests and by the packaged Windows app finding a stand-in release.

- **Windows x64 and Apple Silicon macOS are the only targets.** The TypeScript + Electron rewrite is covered by unit tests and by automated two-computer end-to-end tests over real Iroh and git. The GitHub Actions workflow builds and tests both platforms.
- **macOS is built by CI but not yet tried by hand on a Mac.** The `.dmg` is ad-hoc signed, not notarized.
- **No sandbox, no Apple Developer ID or Windows code signing, and no Linux or Intel Mac build.**

## License

[MIT](LICENSE). Use it, change it, share it.
