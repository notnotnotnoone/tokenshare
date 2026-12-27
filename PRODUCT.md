# Product

<!-- impeccable:product-schema 1 -->

## Platform

desktop

(TypeScript + Electron desktop app on Windows x64 and Apple Silicon macOS only. React UI in one native window: default 980x680, minimum 780x540. System tray, single instance, close-to-tray when enabled, optional start with the computer. Not on Linux or Intel Macs. Version 0.4.0 replaced the v0.3.0 Rust + Tauri app.)

## Users

A small group of friends who code with AI and use stock T3 Code. Each person can be a lender and a borrower at the same time. They open TokenShare for a quick check or to share, then go back to T3 Code.

## Product Purpose

Let friends share unused AI coding subscriptions. You invite someone once, then share a slice of your plan straight to them; they accept and your CLI appears as a provider in T3 Code. Success: at a glance you know who is using yours, what you can use, and that your limits hold.

## Positioning

Turns run natively on the lender's own machine through the official CLI. Login tokens never leave it, and there is no central server.

## Operating Context

- Chatting happens in T3 Code, never here. The lender can follow friends' chats in TokenShare, but only watch them and stop a turn; their own chats stay in T3 Code. TokenShare runs in the background with a tray icon if the user keeps it running when the window closes (off by default).
- Squads are the way to share. Their `SQ-...` invite is passed once in chat, such as Discord. One-time `TS-...` codes are for people outside them and sit in a menu.
- Redeeming a code adds the plan and its usage to T3 Code. The usage URL can be pasted by hand if that fails.
- Upgrading from v0.3.0 keeps saved data in place and copies the original file to `state.v030.json`. Protocol ids changed to `tokenshare/*/2`: v0.3.0 `TS-`/`SQ-` codes stop working, so both friends must upgrade to 0.4.0 and exchange new codes.
- From 0.4.1 the installed app looks for a new release when it opens and every six hours, and Settings can check by hand. Nothing is downloaded or installed without a click, because updating stops friends' sessions. Windows installs it and reopens; macOS only opens the release page. A failed background check is silent.
- Windows x64 and Apple Silicon macOS are the only targets. The macOS app is ad-hoc signed (it opens on Apple Silicon) but not notarized with an Apple Developer ID; Windows installers are unsigned.

## Capabilities and Constraints

- Backend runs in Electron's main process and stays Electron-free under `backend/`. Renderer is sandboxed with context isolation, CSP, blocked navigation/downloads, and a narrow IPC commands bridge. Local daemon listens on `127.0.0.1:<daemonPort>` (default 4242), requires the `x-tokenshare-key` header from `local.key`, and rejects browser origins.
- Commands: `get_dashboard`, `set_profile`, `set_lending_enabled`, `add_local_provider`, `remove_local_provider`, `create_grant`, `get_grant_ticket`, `revoke_grant`, `redeem_code`, `preview_code`, `create_squad`, `get_squad_code`, `share_with`, `answer_offer`, `leave_squad`, `remove_borrowed_grant`, `sync_all_peers`, `get_setup`, `install_claude_helper`, `test_tool`, `get_checks`, `get_agent_prompt`, `set_background`, `acknowledge_state_recovery`, `check_update`, `install_update`, `get_turns`, `get_blocked`, `get_split`, `get_usage`, `get_chats`, `get_chat`, `get_chat_picture`, `stop_turn`, `dismiss_warning`, `get_own_turns`, `set_chat_sharing`, `ask_more`, `answer_more`, `set_notify`.
- Limits per grant or code: percentage of the 5-hour or weekly plan limit, dollar cap (estimated at API prices), token cap, safety floor, refill window, and an end time (never, after a length, or at the next reset). A multi-tool code is one `TS-...` code and its dollar/token caps cover all its tools.
- The safety floor compares against the lender's own remaining quota on the tool being lent. TokenShare reads it from T3 Code's provider snapshot in `~/.t3/caches/`, or asks the `claude` CLI the same `get_usage` question when T3 Code's copy is over five minutes old (30 seconds after Refresh). Tools neither can read fall back to a number the lender types in, and the UI must say which it is. A reading older than 15 minutes counts as unknown, and a safety floor refuses use while the lender's remaining plan is unknown and wasn't entered by the lender.
- Claude Code and OpenCode are always listed as local providers; any command-line ACP agent can be added as a custom tool. Setup finds and tests them, and the Share sheet only creates a code after the tool passes a test. Claude Code needs Node.js 22+ and a 380 MB add-on (from npm, installed into `~/.tokenshare/tools/claude/<version>/`), downloaded only after the user agrees and kept up to date at startup and daily, so friends get new models. OpenCode needs neither Node nor the add-on.
- The user's own agent can set up and repair TokenShare through the `tokenshare` command, written on first launch to `~/.tokenshare/bin/` (`tokenshare.cmd` / `tokenshare-connector.cmd` on Windows). It uses the installed app binary as Node, isn't on PATH, and works while the app is open (asking the running app through `POST /local`) or closed (holding the data folder lock). It covers checks, setup and repair only. Making codes, limits and switching sharing on stay in the window.
- Friends' prompts run on the lender's computer, on the lender's plan, kept to the project copy by a guard that is not a sandbox. Setup and Share must say so.
- Borrowed projects go straight from one computer to the other, with their git history and uncommitted work but without files git ignores. They have to be git repositories, but need no remote. If either side is older than 0.7.0 they travel through their git remote. What one friend sent is never visible to another. Commits, branches and pushes the tool makes land in the user's own repository, under their name and sign-in; otherwise their branch and index aren't touched. Conflicts are left as the user has them, with the friend's version saved as a patch in the project's `.git` folder. Setup and Redeem must say so.
- A squad is the people you share with, not a pool. A share goes to one person, or to everyone in the squad when it is sent, who then draw from one amount. The first share per person and tool has to be accepted, and a length of time starts then; top-ups go straight in. T3 Code gets one entry per person and tool, which goes away when the share ends. A group of two is labelled a duo, names are optional, and the same person in two squads counts once. Member records are signed by their computer's key and gossip only accepts records about the sender's own lending. People in a squad always see how much each other has left on their 5-hour and weekly limits. There is no owner, server or way to ask for a share.
- People's shares of the same tool also have one "Squad" entry in T3 Code, across all your squads. Each new chat goes to whoever is online with the most left for this user, and stays with them for good. It only moves on while it is certain that nothing was started. When nobody can take it, it stops and says why for each person; it never falls back to the user's own plan. The chat says who has it, and each person's own chat-sharing choice still counts. "Most left" compares different kinds of limits roughly, so the app shows an order, never a made-up amount.
- The lender can look back on every turn friends ran: who, project name, tool, when, how long, cost, and how it ended with a plain reason. Failed and stopped turns are totalled apart as wasted. This history never has prompts, commands, file names or chat contents in it, and Redeem, an offer and the README must say that the lender sees the project's name.
- Friends share their chats with the lender by default and can turn it off. They are told, in the same words everywhere, before their first message: with the code or the offer, or on the board for shares they already had. Until then, and with versions before 0.6.0, nothing from a chat is kept or shown. The lender's computer enforces the choice too. Turning it off deletes what was kept.
- Shared chats are kept 30 days, on the lender's computer only, and never reach a log or a notification. Everything in them comes from someone else and is only ever shown as text and plain pictures.
- The lender can stop any running turn, shared or not. The friend is told in their chat.
- Unusual activity only warns, with the reason in a sentence. The rules: at least $2 in 5 minutes and three times the friend's usual pace ($5 when there is no usual yet), 15 points of the 5-hour limit in one turn, 5 failed steps in a row (shared chats only), or the friend's last 3 turns failed. It never stops anything by itself.
- Borrowers see their own turns: cost, how each ended from their side, and what happened between the two computers.
- A borrower can ask for more. The lender answers on the board with a new amount or "not now". Asking again within 10 minutes of a no gets the same no.
- Desktop notifications cover unusual turns, asking and answers, and promised usage running short. They never say anything from a chat, and one switch in Settings turns them off.
- Limits and use over time are split by person. Friends' parts follow what their turns cost; "you" is what is left over and must be called an estimate. Use while TokenShare was closed, or before it kept a record, is its own part, and time without readings is never shown as zero use.
- A share is a cap, not a reservation. What friends may still use is drawn on the lender's limits in their colors, and the lender is warned before their own use runs into it.
- Tries to leave the shared project that were blocked are counted with who, when and what kind. What they were after is never noted.
- Stopping a share ends everything sent with it and cannot be undone, but it can be shared again. Pausing lending affects every friend at once; current turns can finish.
- A one-time code knows its friend only by the typed name, which cannot be reliably matched to borrowed grants or ledger members. Shares sent in a squad know exactly who they are for.
- `online` on a borrowed grant is false both when the peer is unreachable and when the lender has paused.
- Saved data keeps the Rust JSON shapes (schema 3). The file from before an upgrade is copied first: `state.v030.json` from 0.3.0, `state.v041.json` from 0.4.x. An unreadable `state.json` is kept aside as `state.unreadable-<timestamp>.json` and reported, never wiped.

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
