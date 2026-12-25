# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

(React UI inside a Tauri v2 desktop window on Windows, macOS and Linux. Default window 980x680, minimum 780x540.)

## Users

A small group of friends who code with AI and use stock T3 Code. Each person can be a lender and a borrower at the same time. They open TokenShare for a quick check or to share a code, then go back to T3 Code.

## Product Purpose

Let friends pool unused AI coding subscriptions. A lender shares a `TS-...` code with limits; the borrower redeems it and the lender's CLI appears as a provider in T3 Code. Success: at a glance you know who is using yours, what you can use, and that your limits hold.

## Positioning

Turns run natively on the lender's own machine through the official CLI. Login tokens never leave it, and there is no central server.

## Operating Context

- Chat and diffs happen in T3 Code, never here. TokenShare runs in the background with a tray icon, if the user keeps it running when the window closes.
- Codes are passed between friends in chat, such as Discord.
- Redeeming a code adds the plan and its usage to T3 Code. The usage URL can be pasted by hand if that fails.

## Capabilities and Constraints

- Backend commands: `get_dashboard`, `set_profile`, `set_lending_enabled`, `add_local_provider`, `create_grant`, `get_grant_ticket`, `revoke_grant`, `accept_ticket`, `remove_borrowed_grant`, `sync_all_peers`, `get_setup`, `install_claude_helper`, `test_tool`, `set_background`, `get_checks`, `get_agent_prompt`.
- Limits per grant: dollar cap, token cap, safety floor, reset window. Dollar figures are estimates.
- The safety floor compares against the lender's own remaining quota on the tool being lent. TokenShare reads it from T3 Code's provider snapshot, or asks the `claude` CLI when T3 Code's copy is over five minutes old. Tools neither can read fall back to a number the lender types in, and the UI must say which it is.
- Claude Code and OpenCode are always listed as local providers. Setup finds and tests them, and a code can only be made for a tool that passed. Claude Code needs a 380 MB add-on, downloaded only after the user agrees and then kept up to date in the background, so friends get new models.
- The user's own agent can set up and repair TokenShare through the `tokenshare` command. It is a capable agent: give it evidence and limits, not scripts. Making codes, limits and switching sharing on stay in the window.
- Friends' prompts run on the lender's computer, unsandboxed and signed in as the lender. Setup and Share must say so.
- Borrowed projects travel through their git remote, including uncommitted work. Setup and Redeem must say so.
- Revoking a grant cannot be undone. Pausing lending affects every friend at once.
- Issued grants know a friend only by the typed name; they cannot be reliably matched to borrowed grants or ledger members.
- `online` on a borrowed grant is false both when the peer is unreachable and when the lender has paused.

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
