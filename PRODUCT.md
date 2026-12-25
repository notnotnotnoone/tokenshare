# Product

<!-- impeccable:product-schema 1 -->

## Platform

desktop

(TypeScript + Electron desktop app on Windows x64 and Apple Silicon macOS only. React UI in one native window: default 980x680, minimum 780x540. System tray, single instance, close-to-tray when enabled, optional start with the computer. Not on Linux or Intel Macs. Version 0.4.0 replaced the v0.3.0 Rust + Tauri app.)

## Users

A small group of friends who code with AI and use stock T3 Code. Each person can be a lender and a borrower at the same time. They open TokenShare for a quick check or to share a code, then go back to T3 Code.

## Product Purpose

Let friends pool unused AI coding subscriptions. A lender shares a `TS-...` code with limits; the borrower redeems it and the lender's CLI appears as a provider in T3 Code. Success: at a glance you know who is using yours, what you can use, and that your limits hold.

## Positioning

Turns run natively on the lender's own machine through the official CLI. Login tokens never leave it, and there is no central server.

## Operating Context

- Chat and diffs happen in T3 Code, never here. TokenShare runs in the background with a tray icon if the user keeps it running when the window closes (off by default).
- Codes are passed between friends in chat, such as Discord. Squads have their own `SQ-...` invite.
- Redeeming a code adds the plan and its usage to T3 Code. The usage URL can be pasted by hand if that fails.
- Upgrading from v0.3.0 keeps saved data in place and copies the original file to `state.v030.json`. Protocol ids changed to `tokenshare/*/2`: v0.3.0 `TS-`/`SQ-` codes stop working, so both friends must upgrade to 0.4.0 and exchange new codes.
- From 0.4.1 the installed app looks for a new release when it opens and every six hours, and Settings can check by hand. Nothing is downloaded or installed without a click, because updating stops friends' sessions. Windows installs it and reopens; macOS only opens the release page. A failed background check is silent.
- Windows x64 and Apple Silicon macOS are the only targets. The macOS app is ad-hoc signed (it opens on Apple Silicon) but not notarized with an Apple Developer ID; Windows installers are unsigned.

## Capabilities and Constraints

- Backend runs in Electron's main process and stays Electron-free under `backend/`. Renderer is sandboxed with context isolation, CSP, blocked navigation/downloads, and a narrow IPC commands bridge. Local daemon listens on `127.0.0.1:<daemonPort>` (default 4242), requires the `x-tokenshare-key` header from `local.key`, and rejects browser origins.
- Commands: `get_dashboard`, `set_profile`, `set_lending_enabled`, `add_local_provider`, `remove_local_provider`, `create_grant`, `get_grant_ticket`, `revoke_grant`, `redeem_code`, `preview_code`, `create_squad`, `get_squad_code`, `contribute_to_squad`, `undo_squad_contribution`, `take_back_from_squad`, `leave_squad`, `remove_borrowed_grant`, `sync_all_peers`, `get_setup`, `install_claude_helper`, `test_tool`, `get_checks`, `get_agent_prompt`, `set_background`, `acknowledge_state_recovery`, `check_update`, `install_update`.
- Limits per grant or code: percentage of the 5-hour or weekly plan limit, dollar cap (estimated at API prices), token cap, safety floor, refill window, and an end time (never, after a length, or at the next reset). A multi-tool code is one `TS-...` code and its dollar/token caps cover all its tools.
- The safety floor compares against the lender's own remaining quota on the tool being lent. TokenShare reads it from T3 Code's provider snapshot in `~/.t3/caches/`, or asks the `claude` CLI the same `get_usage` question when T3 Code's copy is over five minutes old (30 seconds after Refresh). Tools neither can read fall back to a number the lender types in, and the UI must say which it is. A reading older than 15 minutes counts as unknown, and a safety floor refuses use while the lender's remaining plan is unknown and wasn't entered by the lender.
- Claude Code and OpenCode are always listed as local providers; any command-line ACP agent can be added as a custom tool. Setup finds and tests them, and the Share sheet only creates a code after the tool passes a test. Claude Code needs Node.js 22+ and a 380 MB add-on (from npm, installed into `~/.tokenshare/tools/claude/<version>/`), downloaded only after the user agrees and kept up to date at startup and daily, so friends get new models. OpenCode needs neither Node nor the add-on.
- The user's own agent can set up and repair TokenShare through the `tokenshare` command, written on first launch to `~/.tokenshare/bin/` (`tokenshare.cmd` / `tokenshare-connector.cmd` on Windows). It uses the installed app binary as Node, isn't on PATH, and works while the app is open (asking the running app through `POST /local`) or closed (holding the data folder lock). It covers checks, setup and repair only. Making codes, limits and switching sharing on stay in the window.
- Friends' prompts run on the lender's computer, unsandboxed and signed in as the lender. Setup and Share must say so.
- Borrowed projects travel through their git remote, including uncommitted work, without touching the user's branch or index. Conflicts are left as the user has them, with the friend's version saved as a patch in the project's `.git` folder. Setup and Redeem must say so.
- Squads are pools with one provider per tool, e.g. "Claude Code (Your squad)". Each pool list members' shares, who is using them, which share the next session will use, owner use vs. squad use, and why a share is stopped. Member records are signed by their computer's key and gossip only accepts records about the sender's own lending. There is no owner or server; members can leave, take back shares, and join from an `SQ-...` invite.
- Revoking a grant ends the whole code and cannot be undone. Pausing lending affects every friend at once; current turns can finish and codes keep.
- Issued grants know a friend only by the typed name; they cannot be reliably matched to borrowed grants or ledger members.
- `online` on a borrowed grant is false both when the peer is unreachable and when the lender has paused.
- Saved data keeps the Rust JSON shapes (schema 2). On first launch of 0.4.0 the old file is copied to `state.v030.json` before migration. An unreadable `state.json` is kept aside as `state.unreadable-<timestamp>.json` and reported, never wiped.

## Brand Commitments

- Name: TokenShare.
- Voice: calm and plain-spoken everywhere; teasing is kept to the squad ledger. Networking jargon belongs in a details view.
- The previous dark emerald look is not a commitment and is being replaced. Light and dark themes both ship and follow the OS setting.

## Evidence on Hand

No real usage data, testimonials, logo or illustrations. Sample data must be labelled as sample.

## Product Principles

1. Both directions at a glance: what others use of yours, and what you can use of theirs.
2. Limits and status are never ambiguous or overstated.
3. Actions that cut a friend off say what will happen before they happen.
4. Plain words first, technical detail on request.
5. The fun lives in the ledger.
