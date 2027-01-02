# TokenShare

**Share your AI coding subscriptions with friends, right inside T3 Code.**

[![Latest release](https://img.shields.io/github/v/release/notnotnotnoone/tokenshare?style=flat-square&label=release)](https://github.com/notnotnotnoone/tokenshare/releases/latest)
[![License: MIT](https://img.shields.io/github/license/notnotnotnoone/tokenshare?style=flat-square&color=blue)](LICENSE)
[![Platform: Windows x64 and Apple Silicon macOS](https://img.shields.io/badge/installer-Windows%20x64%20%7C%20Apple%20Silicon-4a4a4a?style=flat-square)](#download)

TokenShare lets a few friends share the unused part of their AI coding plans, right inside T3 Code. It doesn't touch OAuth: no login tokens are copied, refreshed or proxied. Free, MIT-licensed, and not a marketplace or reseller — nothing is bought, sold or paid for.

![The TokenShare board in dark theme, showing sample data](docs/screenshots/board-dark.png)

## What you get

- **A friend's plan in your T3 Code.** Invite someone once. When they share a slice of theirs, their Claude Code or OpenCode shows up in your T3 Code as a provider ("Sam's Claude Code"), with what's left of it in Usage → Limits. No restart, no config files to edit.
- **Your plan, on your terms.** Share a percentage of your week, shown on linked 5-hour, weekly and monthly sliders (dollars for tools whose limits can't be read), with an optional token cap or time limit — until your next reset, after a set time, or with no end. A safety floor stops lending when your own quota gets low, and one switch pauses all sharing.
- **Turns run on the lender's computer, not in a proxy.** They use the lender's own signed-in Claude Code or OpenCode, each in its own copy of the borrower's project, so several friends can use your quota at once. Commits, branches and tags made during a turn land in the borrower's repository; pushes go from their computer with their own sign-in, never yours.
- **No shared repo needed.** The project goes straight between the two computers (both on 0.7.0 or later) — any git project with at least one commit, history and uncommitted changes included, git-ignored files left behind. The first time sends everything; after that, only what's new.
- **T3 Code picks who has the most left.** One "Squad's Claude Code" entry sends each new chat to whoever is online with the most left, and keeps it with them. If the first message can't get through, the next person gets it. It never falls back to your own plan.
- **See every turn.** Every turn friends run on your plan is kept on your computer: who, which project, how long, what it cost and how it ended. Failed and stopped turns are totalled separately with a plain reason. "Where did it go?" splits your 5-hour and weekly limits by person, and the usage chart runs from a year down to two minutes. Borrowers get their own view of each turn's cost and how it ended.
- **Follow a turn, or stop it.** Read a friend's shared chat as it runs — their prompts, the agent's steps, commands, file changes and pictures — and look back for 30 days. Stop works on any turn, shared or not. Unusual turns raise a warning with the reason; nothing stops on its own, and notifications can cover them, ask-for-more and promised usage running short.
- **Let friends ask for more.** A borrower can ask for a top-up from the board; the lender answers with a new amount or "not now".
- **Lend your skills too.** Pick which of your Claude skills and the 21st.dev connector (reading and checking only) friends can use, per friend or for a whole squad. Skills are copied for each session, so yours stay untouched.
- **Squad up.** Everyone in a squad sees how much each other has left, and the ledger shows who lent and who took. One-time codes cover people outside the squad.

## Chat sharing: on and off

Each friend has a **Share my chats with Sam** switch. It is on when you accept a new share unless you untick it, and you can change it any time.

- **On:** Sam can follow your turns as they run and look back for 30 days. That means your prompts (messages) and anything the agent sends, runs, changes or looks at. It stays on Sam's computer, and Sam can't type into your chat.
- **Off:** nothing from the chat is kept or shown, and turning it off deletes what was kept. Sam still sees the turn summary: who, which project, how long, what it cost and how it ended — no prompts, commands or file names.

## TokenShare vs. the alternatives

<img src="docs/launch/comparison.png" alt="TokenShare vs. the alternatives. OAuth-token proxies: a proxy or gateway holding the account's OAuth credential; the token is copied, refreshed or proxied; you host a proxy, sometimes with a public tunnel; for your other machines, tools or team; free code. Paid capacity marketplaces: a seller's computer with requests relayed through it; the token is not copied, but requests run on the seller's account through their relay; the marketplace's relay and payments sit in the middle; for strangers buying and selling capacity; paid per session plus a fee. TokenShare: the lender's own computer, in Claude Code or OpenCode, signed in to their own account; the token is never read, copied or forwarded; no TokenShare server, encrypted peer-to-peer over Iroh; for a few friends you invite; free and MIT-licensed, no money changes hands." width="760">

OAuth-token proxy examples: [ccproxypal](https://github.com/lngdao/ccproxypal), [maxmux](https://github.com/gustavosbarreto/maxmux), [claude-proxy](https://github.com/maparham/claude-proxy), [cc-gateway](https://github.com/ibirapay/cc-gateway). Details for the other columns come from each project's own README or site, December 2026; TokenShare isn't affiliated with any of them.

## Download

**[Download the latest release](https://github.com/notnotnotnoone/tokenshare/releases/latest)** — Windows x64 (10/11) and Apple Silicon macOS.

- **Windows:** run `TokenShare-<version>-setup.exe`. It isn't code-signed yet, so SmartScreen asks: **More info → Run anyway**.
- **macOS:** open `TokenShare-<version>-arm64.dmg`, drag TokenShare into **Applications**, and launch it from there. First launch needs **System Settings → Privacy & Security → Open Anyway**.

Closing the window can leave TokenShare in the tray. Updates check themselves: Windows installs them in the app, macOS opens the release page.

## Invite, share, work

1. **Invite.** Press **Invite a friend** and send the `SQ-...` invite; they paste it into **Enter a code**. Nobody can use anything yet.
2. **Share.** Pick the tools, how much and how long — say 10% of your week for 7 days. They press **Accept**, and the tool appears in their T3 Code with what's left on it.
3. **Work.** They open a project in T3 Code and pick your provider. The turn runs on your computer, in its own copy of their project.
4. **Sync back.** Commits, branches and tags made during the turn are added to their repository, and pushes go from their computer with their own sign-in. If a returning edit conflicts with something they changed, their files are left alone and the friend's version is saved as a `.patch` in the project's `.git` folder.

For someone outside a squad, **Make a one-time code** (`TS-...`) in the **…** menu does the same.

First launch sets up Claude Code, OpenCode and T3 Code for you, or hands a ready-made prompt to your agent ([AGENT_SETUP.md](AGENT_SETUP.md)).

## Good to know

- **A guard, not a sandbox.** Claude is kept to the project copy and TokenShare blocks files and commands that name anything outside it, but a script can still do what your account can. Your own `CLAUDE.md`, plugins, hooks and connectors aren't loaded, and git, GitHub and npm are signed out. OpenCode and custom tools are held more loosely. Share with people you trust.
- **Borrowing sends the project to the lender's computer**, git history and uncommitted changes included, git-ignored files not. Their copy stays for 30 days. Don't borrow a project with secrets in it.
- **Connections are encrypted peer-to-peer** using [Iroh](https://www.iroh.computer): no TokenShare server, and a relay only forwards encrypted packets when a direct path fails.

## Build from source

You need Node.js 22+, Git and (on macOS) the command line tools. `npm ci && npm start` builds and launches the app; `npm test` runs the quick tests, `npm run test:e2e` the end-to-end suite over real Iroh and git, and `npm run dev` previews the UI with sample data. `TOKENSHARE_HOME` and `T3CODE_HOME` move the data folders. `AGENT_SETUP.md`, `DESIGN.md` and `docs/SPEC.md` go deeper.

## License

[MIT](LICENSE). Use it, change it, share it.
