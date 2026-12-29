# TokenShare

**Share your AI coding subscriptions with friends, right inside T3 Code.**

[![Latest release](https://img.shields.io/github/v/release/notnotnotnoone/tokenshare?style=flat-square&label=release)](https://github.com/notnotnotnoone/tokenshare/releases/latest)
[![License: MIT](https://img.shields.io/github/license/notnotnotnoone/tokenshare?style=flat-square&color=blue)](LICENSE)
[![Platform: Windows x64 and Apple Silicon macOS](https://img.shields.io/badge/installer-Windows%20x64%20%7C%20Apple%20Silicon-4a4a4a?style=flat-square)](#download)

TokenShare lets a few friends share the unused part of their AI coding plans, right inside T3 Code. It doesn't touch OAuth: no login tokens are copied, refreshed or proxied. Free, MIT-licensed, and not a marketplace or reseller — nothing is bought, sold or paid for.

![The TokenShare board in dark theme, showing sample data](docs/screenshots/board-dark.png)

## What it does

- **Use a friend's plan in T3 Code.** Invite someone once. When they share a slice of theirs, their Claude Code or OpenCode shows up in your T3 Code as a provider ("Sam's Claude Code"), with what's left of it in Usage → Limits. No restart and no config files to edit.
- **Share only what you mean to.** Each share can be a percentage of the 5-hour or weekly limit, a dollar amount (estimated at API prices), a token cap, and an end time — at your next reset, after a set time, or never. A safety floor stops lending when your own remaining quota gets low, and one switch pauses all sharing at once.
- **Turns run on the lender's computer, not in a proxy.** They use the lender's own signed-in Claude Code or OpenCode, each in a separate copy of the borrower's project, so several friends can use your quota at once. Commits, branches and tags made during a turn are added to the borrower's repository; pushes go out from their computer with their own sign-in, never yours.
- **No shared repo needed.** The project travels straight between the two computers (both on 0.7.0 or later) — a git project with at least one commit, history and uncommitted changes included, git-ignored files left behind. The first time sends everything; after that, only what's new.
- **Let T3 Code pick who has the most left.** One "Squad's Claude Code" entry picks whoever is online with the most left for each new chat, and stays with that person. If the first message can't get through, the next person gets it. It never falls back to your own plan.
- **See where your plan goes.** Every turn friends run is kept on your computer: who, which project, how long, what it cost and how it ended — never the prompts. Failed and stopped turns are totalled apart with a plain reason. "Where did it go?" splits the 5-hour and weekly limits by person, and the usage chart runs from a year down to two minutes. Borrowers get their own view of each turn's cost and how it ended.
- **Follow a turn, or stop it.** The lender can read a friend's shared chat while it runs — messages, steps, commands, diffs, pictures — and look back for 30 days. Stop works on any turn, shared or not. Unusual turns raise a warning with the reason; nothing stops on its own. Desktop notifications cover unusual turns, ask-for-more and its answers, and promised usage running short, with one switch in Settings to turn them off.
- **Let friends ask for more.** A borrower can ask for a top-up from the board; the lender answers with a new amount or "not now".
- **Lend your skills too.** Pick which of your Claude skills and the 21st.dev connector (reading and checking only) friends can use, per friend or for a whole squad. Skills are copied for each session, so yours stay untouched.
- **Squad up.** A squad is your people. Everyone sees how much each other has left, and the ledger shows who lent and who took. One-time codes cover people outside the squad.

## How quota is read

Your quota is measured, not typed in.

1. **T3 Code first.** TokenShare reads the provider snapshots T3 Code saves in `~/.t3/caches/` (or `$T3CODE_HOME/caches/`) and refreshes every minute.
2. **Claude Code backup.** If T3 Code's copy is over five minutes old (30 seconds after Refresh), TokenShare asks the official `claude` CLI the same `get_usage` question T3 Code asks. No prompt runs, and TokenShare never sees your login token.
3. **Typed in by hand** only when neither route can read a tool, and the board says so.

A failed check keeps the last reading while it is fresh enough to trust: 15 minutes, or an hour while at least a quarter of every limit is left. A plan with nothing left stops its shares until the limit resets. The safety floor refuses to lend while the remaining plan is unknown.

**How percent shares are counted.** Tools don't report what a turn costs as a percentage of your plan, so TokenShare watches your limit move. In Claude Code each rise is split between you and your friends by what each spent since the last reading; your part comes from the token counts Claude Code already keeps in `~/.claude/projects` (only the counts, model and time — nothing is sent anywhere). Other tools and other devices aren't counted on your side, so a friend's share is an estimate, and a turn already running is allowed to finish.

## TokenShare vs. the alternatives

<img src="docs/launch/comparison.png" alt="TokenShare vs. the alternatives. OAuth-token proxies: a proxy or gateway holding the account's OAuth credential; the token is copied, refreshed or proxied; you host a proxy, sometimes with a public tunnel; for your other machines, tools or team; free code. Paid capacity marketplaces: a seller's computer with requests relayed through it; the token is not copied, but requests run on the seller's account through their relay; the marketplace's relay and payments sit in the middle; for strangers buying and selling capacity; paid per session plus a fee. TokenShare: the lender's own computer, in Claude Code or OpenCode, signed in to their own account; the token is never read, copied or forwarded; no TokenShare server, encrypted peer-to-peer over Iroh; for a few friends you invite; free and MIT-licensed, no money changes hands." width="760">

OAuth-token proxy examples: [ccproxypal](https://github.com/lngdao/ccproxypal), [maxmux](https://github.com/gustavosbarreto/maxmux), [claude-proxy](https://github.com/maparham/claude-proxy), [cc-gateway](https://github.com/ibirapay/cc-gateway). Details for the other columns come from each project's own README or site, December 2026; TokenShare isn't affiliated with any of them.

## Download

**[Download the latest release](https://github.com/notnotnotnoone/tokenshare/releases/latest)** — Windows x64 (10/11) and Apple Silicon macOS.

- **Windows:** run `TokenShare-<version>-setup.exe`. It installs for the current user. It isn't code-signed yet, so SmartScreen asks: **More info → Run anyway**.
- **macOS:** open `TokenShare-<version>-arm64.dmg`, drag TokenShare into **Applications**, and launch it from there. It is ad-hoc signed, not notarized, so the first launch needs **System Settings → Privacy & Security → Open Anyway**. Don't disable Gatekeeper. Git comes with `xcode-select --install`.

Closing the window keeps TokenShare running in the tray if **Keep running when I close the window** is on (off by default; setup offers it). Updates check themselves and show **Update to …** at the top of the board; Windows installs them from the app, macOS opens the release page. There are no Linux or Intel Mac builds.

## First run

Pick what you want to do — use a friend's plan, share your own, or both — and TokenShare checks what's missing.

- **Set up for me** readies your tools: tests Claude Code and OpenCode, downloads the Claude Code add-on (about 380 MB, into TokenShare's own folder, only after asking), and offers background and start-with-computer options. Only tools that pass the test can be shared.
- **Copy prompt for agent** hands setup to your own agent. Paste this into any agent that can use a terminal:

```text
Set up TokenShare on this computer so I can use a friend's AI coding plan in T3 Code. Read https://github.com/notnotnotnoone/tokenshare/blob/master/AGENT_SETUP.md first; it explains how the pieces connect and what is mine to decide. My goal is "borrow".

Ask me before you install anything. When everything is ready, tell me to open TokenShare and enter my friend's code there. Never ask me to paste the code here.
```

Change the goal to "share" to share your own plan. Once TokenShare has opened once, an agent can also check or repair it with the `tokenshare` command (run it by its full path under `~/.tokenshare/bin/`; it isn't on `PATH`):

| Command | What it does |
| --- | --- |
| `tokenshare doctor [--json]` | Checks everything and prints what is wrong. Changes nothing. |
| `tokenshare setup` | Tests your tools and corrects T3 Code's TokenShare entries. |
| `tokenshare repair-t3` | Re-adds or fixes TokenShare's entries in T3 Code's settings, after a backup. |
| `tokenshare guide` | Prints the setup and troubleshooting guide for agents. |

Making codes, changing limits and switching sharing on stay in the app window.

## Invite, share, work

1. **Invite.** Press **Invite a friend** and send the `SQ-...` invite. They paste it into **Enter a code**. Nobody can use anything yet.
2. **Share.** Next to their name, pick the tools, how much and how long — say 20% of every 5-hour limit for 7 days, or $15. They press **Accept**, and the tool appears in their T3 Code with what's left on it.
3. **Work.** They open a project in T3 Code and pick your provider. The turn runs on your computer, in its own copy of their project.
4. **Sync back.** Changes return straight to the borrower's computer: commits, branches and tags made during the turn are added to their repository, and pushes go from their computer with their own sign-in. If a returning edit conflicts with something they changed, their files are left alone and the friend's version is saved as a `.patch` in the project's `.git` folder. Opening pull requests with `gh` doesn't work — nobody is signed in to it.

Or use **Make a one-time code** (`TS-...`) in the **…** menu for someone outside a squad.

## What you're agreeing to

Sharing here is generous and trusts people. The short version:

- **Their prompts run on your computer, on your plan.** Claude is told to stay in the project copy, and TokenShare checks each file and command and blocks what names anything outside it. That is a guard, not a sandbox: a script can still do what your account can. Your own `CLAUDE.md`, plugins, hooks and connectors such as Gmail aren't loaded, and git, GitHub and npm are signed out. OpenCode and custom tools are held more loosely. Only share with people you trust.
- **Your login stays yours.** TokenShare never reads, copies, refreshes or forwards your login or OAuth tokens. A friend's turn runs on your computer, inside Claude Code or OpenCode, signed in to your own account.
- **The lender sees which projects you use their plan for.** Project name, when each turn ran, how long it took, what it cost, how it ended, and blocked attempts — kept on their computer, without messages, commands or file names.
- **The lender can follow a chat if you share it.** Sharing is on when you accept a new share unless you untick it, and you can change it any time. They see messages, steps, commands, diffs and pictures, kept 30 days on their computer only; turning it off deletes what was kept. They can't type into your chat.
- **Borrowing sends your project to your friend's computer**, including its git history and uncommitted changes but not git-ignored files. Their TokenShare keeps a copy for 30 days. Don't borrow a project with secrets in it.
- **Connections are encrypted peer-to-peer** using [Iroh](https://www.iroh.computer) (QUIC; a relay only forwards encrypted packets when a direct path fails). The local helper listens on `127.0.0.1` and requires a key; the window is sandboxed and talks to the backend through a narrow bridge.
- **Skills and connectors.** A few well-known design and coding skills, and 21st.dev if it's connected, are on to begin with; open a friend or **Everyone** to change which. Skills are copied per session, so yours stay untouched. 21st.dev uses your account, without the tools that spend credits or publish.

## If something goes wrong

- **Log:** `~/.tokenshare/logs/tokenshare.log` (`%USERPROFILE%\.tokenshare\logs\tokenshare.log` on Windows). Codes, API keys and chat contents stay out of it.
- **Checks:** run `tokenshare doctor --json` by its full path, or press **Copy prompt for agent** in the app or an error message.
- **A borrowed tool doesn't appear in T3 Code:** make sure T3 Code has opened once on that computer, then run `tokenshare repair-t3`. In T3 Code, check Providers → Usage providers for TokenShare's HTTP source.
- **Things aren't updating:** TokenShare must be open on both computers and **Sharing on** for the lender. Iroh needs outgoing HTTPS and UDP.
- **"Port is busy":** the local daemon uses port `4242` (`daemonPort` in `state.json`) and retries every five seconds. Close whatever holds it, or change the port in `state.json`, reopen TokenShare and run `tokenshare repair-t3`.
- **Saved-data warning:** an unreadable `state.json` is copied to `state.unreadable-<timestamp>.json` and a fresh state is loaded. Keep that copy — it still has your codes and squads.

## Upgrading

- **Already on 0.7.0 or later:** update to 1.0.1 and you're done — no new codes. Whoever lends should update: 1.0.0 with the newest Claude add-on could end a friend's turn right at the start, losing its cost and changes, and 1.0.1 also splits percent charges fairly between you and your friends.
- **On 0.4.3–0.6.0:** it still works with 1.0.1, through the project's git remote. Update both sides for chats, Squad picks and direct project transfer.
- **On 0.4.2 or older:** everyone in a squad has to update together before sharing with each other. Codes from 0.4.x carry over; codes from 0.3.0 don't — uninstall 0.3.0, install 1.0.1 on both computers, and swap new codes (saved data carries over, with `state.v030.json` kept as a copy).

## Build from source

You need Node.js 22 or newer, Git, and on macOS the command line tools (`xcode-select --install`). There is no Rust toolchain.

```
npm ci
npm start          # build the UI and app bundles, then launch Electron
```

| Task | Command |
| --- | --- |
| Type-check everything | `npm run typecheck` |
| Run unit and component tests | `npm test` |
| Run end-to-end tests over real Iroh and git | `npm run test:e2e` |
| Preview the UI in a browser with sample data | `npm run dev` |
| Build installers into `release/` | `npm run dist` |

Set `TOKENSHARE_HOME` or `T3CODE_HOME` to move the data folders (tests use temporary directories). `backend/` is the backend with no Electron imports, `electron/` is the window and tray, and `src/` is the React UI. `AGENT_SETUP.md`, `DESIGN.md` and `docs/SPEC.md` go deeper.

## Status

TokenShare is **1.0.1** and still early. Windows x64 and Apple Silicon macOS only; neither installer is code-signed, and the macOS build is ad-hoc signed rather than notarized. Automated end-to-end tests run several copies of the real backend over real Iroh and git, but it hasn't yet been tried by hand between two separate computers, and macOS hasn't been tried by hand.

## License

[MIT](LICENSE). Use it, change it, share it.
