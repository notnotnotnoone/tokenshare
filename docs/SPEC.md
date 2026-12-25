# TokenShare — Design Specification

## 1. Overview
**TokenShare** is a cross-platform desktop app (Tauri v2) and local ACP shim that lets a small friend group pool unused AI coding subscriptions (Claude Code, OpenCode, or any local ACP CLI) directly inside stock **T3 Code**—without forking T3 Code, without central servers, and without OAuth-token proxying.

Each friend keeps their subscription logged into the **official, unmodified CLI** on their own machine. When a borrower prompts a friend's provider in T3 Code (e.g. `"Jeremy's Claude"`), TokenShare relays the Agent Client Protocol (ACP) session peer-to-peer over **Iroh**, synchronizes the repository via invisible Git shadow refs, executes the turn natively on the lender's machine in an isolated parallel git worktree, meters usage against configurable grant policies, and surfaces granted quota bars directly inside T3 Code's `Usage → Limits` tab.

## 2. Core Architectural Decisions

| Dimension | Decision |
| :--- | :--- |
| **Execution Model** | **Route B (Native ACP Delegation)** — OAuth tokens never leave the lender's machine. Official CLIs execute locally on the lender's box. |
| **Chat / Diff UI** | **Stock T3 Code** (unmodified). Friends appear as Local ACP providers (`driver: "acpRegistry"`, `config.source: "local"`). |
| **Quota Visualization** | Local HTTP endpoint (`http://127.0.0.1:4242/quotas`) serving T3 Code's `version: 1` HTTP quota schema bound via `providerInstanceId`. |
| **Networking** | **Serverless P2P via Iroh** (QUIC + hole-punching + relay fallback). Single `TS-...` share tickets contain peer NodeAddr + signed grant token. |
| **Code Sync** | **Auto-Git Sync via Invisible Shadow Refs** (`refs/tokenshare/<session-id>`) pushed through the shared GitHub remote. Never touches the borrower's active branch or staging area. |
| **Supported CLIs** | Claude Code (`claude-agent-acp` / `claude`), OpenCode (`opencode acp`), and arbitrary user-configured local ACP commands. |
| **Concurrency** | **Always parallel** — each active borrower session runs in its own `~/.tokenshare/worktrees/<session-id>` worktree with its own ACP child process. A thread reopened later gets the same folder, because tools look threads up by folder. |
| **Sandboxing** | None in v1: the tool can reach anything the lender can, and the borrower answers its permission prompts. The UI says so before sharing (opt-in Docker sandbox planned for v2). |
| **Grant Policies** | Composable: (1) per-friend token / estimated-USD budget cap, (2) lender personal safety floor (`lenderMinRemainingPct` from local usage telemetry), or (3) both. |
| **Scoreboard** | **Full group scoreboard in v1** — peers gossip signed usage ledger deltas over Iroh so everyone sees a unified donor vs. freeloader leaderboard. |
| **T3 Onboarding** | **Auto-configure** `~/.t3/userdata/settings.json` when pasting a `TS-...` invite code (with atomic backup + manual copy-paste fallback). |
| **Stack** | **Tauri v2** (Rust backend + React/TypeScript/Tailwind UI) + standalone `tokenshare-shim` Rust CLI binary. |

## 3. System Components

```
[Borrower Machine]                                      [Lender Machine]
┌─────────────────────────┐                             ┌─────────────────────────┐
│ Stock T3 Code           │                             │ TokenShare Desktop App  │
│  ├─ Provider:           │                             │  (Tauri v2 + Daemon)    │
│  │  "Jeremy's Claude"   │                             │  ├─ Iroh P2P Listener   │
│  │  (Local ACP cmd)     │                             │  ├─ Grant Policy Engine │
│  └─ Usage → Limits      │                             │  ├─ Gossip Scoreboard   │
│     GET /quotas ────────┼──┐                          │  └─ Parallel Worktree   │
└──────────┬──────────────┘  │                          │     ACP Runner          │
           │ stdio (ACP)     │ HTTP :4242               │       ├─ worktree-1 ────┼─► claude-agent-acp
           ▼                 ▼                          │       └─ worktree-2 ────┼─► opencode acp
┌─────────────────────────┐  │                          └───────────▲─────────────┘
│ tokenshare-shim (CLI)   │  │                                      │
│  ├─ Shadow-ref Git sync │  │                                      │
│  └─ Local IPC to daemon ├──┴──► TokenShare Daemon ◄── Iroh QUIC ──┘
└─────────────────────────┘       (Iroh Peer + /quotas)     (ACP frames +
                                                             Grant/Usage +
                                                             Gossip Ledger)
```

## 4. Detailed Subsystem Specifications

### 4.1 Workspace Layout
* `crates/tokenshare-core` — Shared domain models, Grant/Policy engine, `TS-...` ticket encoding/verification, ACP JSON-RPC framing, shadow-ref Git sync engine, T3 Code `settings.json` patcher, HTTP `/quotas` payload builder, and CRDT/gossip ledger types.
* `crates/tokenshare-p2p` — Iroh endpoint wrapper, ALPN protocol handlers (`tokenshare/acp/1`, `tokenshare/control/1`, `tokenshare/gossip/1`), peer session multiplexing, and parallel worktree ACP process runner.
* `crates/tokenshare-shim` — Lightweight CLI executable invoked by T3 Code (`tokenshare-shim --grant <grant-id> [--daemon-url http://127.0.0.1:4242]`). Bridges stdin/stdout ACP JSON-RPC to the local daemon's WebSocket/HTTP bridge and triggers pre-turn/post-turn shadow-ref Git sync.
* `crates/tokenshare-cli` — The `tokenshare` command for people and agents: `doctor`, `setup`, `repair-t3` and `guide` (see 4.2.2).
* `crates/tokenshare-p2p/src/lender.rs` — one borrower session on the lender's tool.
* `src-tauri` — Tauri v2 desktop shell, system tray, embedded daemon lifecycle, saved state (`~/.tokenshare/state.json`), a saved network identity (`~/.tokenshare/identity.key`, which keeps sent codes working), and Tauri IPC commands for the React UI.
* `src/` — React + TypeScript + Vite + Tailwind UI. One board shows your own quota, friends using yours, who is live, what you lent, upcoming resets, the squad ledger, and what you can borrow. Share, Enter a code and Settings open as sheets over it. The visual system is in `DESIGN.md`.

### 4.2 Invisible Shadow-Ref Git Sync
1. **Pre-Turn Snapshot (Borrower):**
   * Copy current `.git/index` to a temporary `GIT_INDEX_FILE` inside `std::env::temp_dir()`.
   * Run `git add -A` against the temporary index so tracked + untracked edits are captured without touching the real index or working tree.
   * Run `git write-tree` → `<tree_oid>`, then `git commit-tree <tree_oid> -p HEAD -m "tokenshare snapshot"`.
   * Force-push `<commit_oid>:refs/tokenshare/<session_id>` to `origin`.
2. **Remote Execution (Lender):**
   * Ensure cached bare/mirror repo exists in `~/.tokenshare/repos/<repo_hash>`.
   * Fetch `refs/tokenshare/<session_id>` and create/reset `~/.tokenshare/worktrees/<session_id>` at that commit.
   * Run the ACP turn inside that worktree.
   * After turn completion, if the worktree has changes, stage & commit them in the worktree and force-push `HEAD:refs/tokenshare/<session_id>` back to `origin`.
3. **Post-Turn Apply (Borrower):**
   * Fetch `refs/tokenshare/<session_id>` into `FETCH_HEAD`.
   * Compute diff between `<pre_turn_commit>` and `FETCH_HEAD` (`git diff --binary <pre> FETCH_HEAD`).
   * Apply patch cleanly onto the borrower's working tree (`git apply --3way` or `git apply`). Clean up remote shadow ref when session ends.

The first sync happens when a thread opens, then before every prompt that starts while no other turn is running. T3 Code gives up on opening after 90 seconds, so at that point the upload and the download get 20 seconds each and finish before the first prompt. If the project has no `origin`, or a sync fails, the prompt still runs and the chat says so. If the patch doesn't apply because the borrower edited the same lines, it is kept in the project's `.git` folder. Both sides delete the snapshot from the remote when the session ends. The lender keeps `~/.tokenshare/repos` as a cache.

**What crosses the connection.** The lender swaps folder paths in ACP messages between the borrower's project and its copy. It accepts only the requests in `acp::is_shared`, only for threads that grant opened, and drops the borrower's MCP servers, extra folders and `_meta` options. New prompts are checked against the grant; a turn already running may finish.

### 4.2.1 Tools and setup
`tools.rs` finds programs on `PATH` and in the usual install folders (including npm's `.cmd` files on Windows). Testing a tool starts it, opens an empty session and sends no prompt. Claude Code runs through `@agentclientprotocol/claude-agent-acp`, installed into `~/.tokenshare/tools/claude/<version>` with install scripts turned off. The helper brings its own Claude Code, which decides the models friends see, so once it is installed TokenShare looks for a new release at startup and once a day. A new one is used only after it has opened a session; the one before it is kept.

### 4.2.2 Checks, repair and agents
`doctor.rs` holds every check. The first-run screen, the `tokenshare` command and the prompt for agents all use it. Each check has a status, raw evidence and a suggested fix. The status `friend` means nothing on this computer can fix it.

While the app is open, the command asks it to make changes through `POST /local`, so they never overwrite each other's saved state. The request needs the key in `~/.tokenshare/local.key`, which web pages can't read. While the app is closed, the command takes the lock on `~/.tokenshare/app.lock` and edits the saved state itself. If the app is open but its port doesn't answer, nothing is changed.

A friend's prompt runs unsandboxed on the lender's computer, so it could run the command too. The command therefore covers checks, setup and repair only. Making codes, limits and switching sharing on exist only in the window. This removes an easy route and is not a security boundary.

`private.rs` hides codes and API keys in reports, prompts and the log. If the local port is taken, the daemon says so on the board and retries every five seconds.

### 4.3 Grant Policy & T3 `/quotas` Schema
Each grant has:
* `id`: alphanumeric + `-`/`_` (max 64 chars, matches T3 Code validation)
* `provider_instance_id`: e.g. `ts-jeremy-claude`
* `display_name`: e.g. `Jeremy's Claude`
* `policy`:
  * `budget_usd`: optional `f64` cap per window (or total)
  * `budget_tokens`: optional `u64` cap per window (or total)
  * `lender_safety_floor_pct`: optional `f64` (pause lending if lender's own remaining quota drops below this %)
  * `window_duration_secs`: optional rolling/reset window (e.g., 5h or 24h)
* `revoked`: `bool`

**Where the lender's remaining quota comes from.** Each local provider has its own reading, checked every minute (`quota_reader.rs`):
1. T3 Code's snapshot in `~/.t3/caches/<instance>.json` (`usageLimits.windows`), for Claude Code and OpenCode.
2. For Claude Code only, a `get_usage` control request to the official `claude` CLI when the best reading is over 5 minutes old (30 seconds when the user presses Refresh). No prompt runs, and TokenShare never sees the login token.
3. The percentage the lender typed in, for tools neither can read.

Remaining quota is 100 minus the most used whole-plan window. Limits for a single model are ignored, a window past its reset counts as unused, and a failed check keeps the last known reading.

`GET http://127.0.0.1:4242/quotas` returns:
```json
{
  "version": 1,
  "accounts": [
    {
      "id": "ts-jeremy-claude",
      "label": "Jeremy's Claude",
      "providerInstanceId": "ts-jeremy-claude",
      "windows": [
        {
          "id": "grant",
          "kind": "session",
          "label": "Granted quota",
          "usedPercent": 35,
          "resetsAt": "2026-12-24T05:00:00Z"
        }
      ]
    }
  ]
}
```

**When a share ends.** `Ends` is `never`, `after` some seconds, or the next `reset` of one of the lender's plan limits, and is turned into `expires_at` when the share is made. A code with several tools can hold a different end for each.

**What a squad sees.** Each `SharedSlice` also says who is running on it (`users`), why it can't be used (`stopped`), and how much of it went on the owner's own use (`owner_used_percent`). The lender sends this out when a session starts or ends, and every 20 seconds.

### 4.4 T3 Code Auto-Configuration
Patches `~/.t3/userdata/settings.json` atomically (creating a `.bak` backup first) to insert/update `providerInstances.<provider_instance_id>`:
```json
{
  "driver": "acpRegistry",
  "displayName": "Jeremy's Claude",
  "enabled": true,
  "usageAccess": "allowed",
  "config": {
    "source": "local",
    "commandPath": "<path-to-tokenshare-shim>",
    "commandArgs": ["--grant", "<grant-id>"]
  }
}
```
It also adds the quotas URL under `usageLimitSources.tokenshare`, unless a source with that URL is already there. T3 Code watches the file, so no restart is needed. Settings shows the URL to paste by hand as a fallback.

### 4.5 Gossip Scoreboard
Every completed turn emits a `UsageRecord { record_id, lender_peer_id, borrower_peer_id, lender_name, borrower_name, provider_label, input_tokens, output_tokens, cached_tokens, estimated_usd, timestamp_ms }`. Records are deduplicated by `record_id` (grow-only set CRDT) and exchanged whenever peers connect or finish turns over Iroh, computing net contributed vs. consumed compute per squad member.
