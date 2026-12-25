# TokenShare

Peer-to-peer AI subscription sharing for friend groups—natively inside stock **T3 Code**, with zero OAuth-token proxying and zero central servers.

## Install

`npm run installer` builds a Windows installer in `target/release/bundle/nsis`. Send that file to friends; they need neither Rust nor this repo. It isn't code-signed, so Windows SmartScreen asks them to confirm.

On first launch, **Set up for me** finds Claude Code and OpenCode, downloads the add-on Claude Code needs, tests each tool, and keeps TokenShare running in the tray. Sharing Claude Code needs Node.js 22 or newer.

Borrowed projects need a git remote named `origin` that both people can access.

## Run from source

Run one command from the repo root (installs deps if needed, builds `tokenshare-shim`, and launches the Tauri tray app):

```powershell
# Cross-platform (Windows / macOS / Linux)
npm run quickstart

# Or directly:
.\quickstart.ps1   # Windows
./quickstart.sh    # macOS / Linux
```

Then use **Share with a friend** to make a `TS-...` code, or **Redeem a code** to paste a friend's. Redeeming adds their plan and its limits to T3 Code.

## How It Works
- **Native ACP Delegation (Route B):** Every friend stays logged into their own official CLI (`claude-agent-acp`, `opencode acp`, or any local ACP command) on their own machine.
- **Serverless P2P (Iroh):** Lenders mint a single `TS-...` invite code. Borrowers paste it into TokenShare to connect over QUIC P2P (with automatic NAT hole-punching and relay fallback).
- **Stock T3 Code UI:** TokenShare auto-registers `"Jeremy's Claude"` as a Local ACP provider in `~/.t3/userdata/settings.json` and exposes `http://127.0.0.1:4242/quotas` for T3 Code's `Usage → Limits` tab.
- **Invisible Shadow-Ref Auto-Git Sync:** Uncommitted edits are snapshotted via a temporary Git index into `refs/tokenshare/<session>` before each turn and applied back cleanly after each turn—never touching your branch or staging area.
- **Separate Project Copies:** Every thread gets its own `~/.tokenshare/worktrees/<session>` copy, removed when the session ends. This is not a sandbox: a friend can have the tool read and change other files on your computer, so share only with people you trust.
- **Your Chats Stay Yours:** Borrowers can open only threads they started. Requests to list your other sessions, start their own MCP servers or change your setup are refused.
- **Composable Grant Policies:** Enforce per-friend USD/token budgets, lender personal safety floors (`lenderMinRemainingPct`), or both, plus instant revoke.
- **Measured Safety Floors:** Your own remaining quota comes from T3 Code's local provider snapshots (`~/.t3/caches`). For Claude Code, TokenShare asks the official `claude` CLI when that copy is over five minutes old. No prompt is run and no login token is read. Tools neither can read use a number you set by hand.
- **Group Scoreboard:** Peers gossip usage ledger deltas over Iroh CRDT so everyone sees a live donor vs. freeloader leaderboard.

## Workspace Layout
- `crates/tokenshare-core` — Grant policy engine, `TS-...` tickets, T3 `/quotas` schema, T3 `settings.json` patcher, shadow-ref Git sync, CRDT scoreboard.
- `crates/tokenshare-p2p` — Iroh P2P node, parallel worktree ACP runner, local HTTP/WS daemon (`127.0.0.1:4242`).
- `crates/tokenshare-shim` — Lightweight CLI spawned by T3 Code as a Local ACP command.
- `src-tauri` + `src/` — Tauri v2 desktop tray app (React + TypeScript + Tailwind).

## Development
```bash
# Run all Rust tests, including a borrower and lender connected end to end (needs Node.js and git)
cargo test --workspace

# Build the React frontend
npm run build

# Run the Tauri desktop app in dev mode
npm run tauri dev
```
