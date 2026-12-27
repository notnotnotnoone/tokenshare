# TokenShare — Design Specification

## 1. Overview
**TokenShare** is a desktop app for **Windows x64** and **Apple Silicon macOS** that lets a small friend group share unused AI coding subscriptions (Claude Code, OpenCode, or any local ACP CLI) directly inside stock **T3 Code**, without forking T3 Code, without central servers, and without OAuth-token proxying. Version 0.4.0 is a strict TypeScript + Electron rewrite of the v0.3.0 Rust + Tauri app; it has no project Rust code and no Cargo build.

Each friend keeps their subscription logged into the **official, unmodified CLI** on their own machine. When a borrower prompts a friend's provider in T3 Code (e.g. `"Jeremy's Claude"`), the connector relays the Agent Client Protocol (ACP) session peer-to-peer over **Iroh**, synchronizes the repository via invisible Git shadow refs, executes the turn natively on the lender's machine in an isolated parallel git worktree copy, meters usage against configurable grant policies, and surfaces granted quota bars directly inside T3 Code's `Usage → Limits` tab.

## 2. Core Architectural Decisions

| Dimension | Decision |
| :--- | :--- |
| **Execution Model** | **Route B (Native ACP Delegation)** — OAuth tokens never leave the lender's machine. Official CLIs execute locally on the lender's box. |
| **Chat / Diff UI** | **Stock T3 Code** (unmodified). Friends appear as local ACP providers (`driver: "acpRegistry"`, `config.source: "local"`). |
| **Quota Visualization** | Local HTTP endpoint (`http://127.0.0.1:<port>/quotas`, default port 4242) serving T3 Code's `version: 1` HTTP quota schema bound via `providerInstanceId`. |
| **Networking** | **Serverless P2P via Iroh** (`@number0/iroh` 2.0.0: QUIC + hole-punching + relay fallback). Custom ALPNs are `tokenshare/acp/2` and `tokenshare/control/2`. Single `TS-...` codes contain peer address + signed grant token. Peers are identified by their connection key, never by what a message claims. |
| **Protocol Compatibility** | v0.3.0 used protocol version 1 (`tokenshare/*/1`). v0.4.0's `tokenshare/*/2` is incompatible: v0.3.0 codes stop working and both friends must upgrade and exchange new codes. |
| **Code Sync** | **Git packs sent straight over the Iroh connection**, holding only what the other side lacks. With a version before 0.7.0, invisible shadow refs (`refs/tokenshare/<session-id>`) pushed through the project's shared git remote. Commits, branches and pushes made in the copy are replayed in the borrower's repository; otherwise its branch and index are never touched. |
| **Supported CLIs** | Claude Code (via `@agentclientprotocol/claude-agent-acp` add-on), OpenCode (`opencode acp`), and arbitrary user-configured local ACP commands. |
| **Concurrency** | **Always parallel** — each active borrower session gets its own folder under `~/.tokenshare/worktrees/<session-id>` with its own ACP child process, built from a cached bare clone under `~/.tokenshare/repos/`. A thread reopened later gets the same folder, because tools look threads up by folder. |
| **Sandboxing** | None: the tool can reach anything the lender can, and the borrower answers its permission prompts. The UI says so before sharing. |
| **Grant Policies** | Composable: plan share (% of the lender's 5-hour or weekly limit), per-code estimated-USD cap, token cap, lender personal safety floor against local plan readings, refill window, and end time (`never`, after a length, or next reset). |
| **Scoreboard** | **Full group scoreboard** — peers gossip signed/scoped usage ledger records over Iroh so everyone sees a unified donor vs. freeloader leaderboard. |
| **T3 Onboarding** | **Auto-configure** `~/.t3/userdata/settings.json` when redeeming a code or via `repair-t3` (JSONC-preserving edits, lock file, backup + manual copy-paste fallback for the quota URL). |
| **Stack** | **Electron 45 + React 19 + TypeScript 7 + Vite + Tailwind UI**, with a strict TypeScript backend. `backend/` never imports Electron. `scripts/build.mjs` bundles the Electron shell, preload, connector and CLI with esbuild into `dist-app/*.cjs`; Electron runs the connector/CLI bundles with `ELECTRON_RUN_AS_NODE=1`. Validation uses zod; tests use vitest. |
| **Packaging** | `electron-builder.yml`: appId `dev.tokenshare.app`, output `release/`, unpacked (`asar: false`) so launchers can run `dist-app/*.cjs` as real files, Windows NSIS x64 installer, macOS DMG arm64 **ad-hoc signed** (`identity: "-"`, `hardenedRuntime: false`) and not notarized. |
| **Saved Data** | `~/.tokenshare/state.json` (schema 2) keeps the v0.3.0 JSON shapes. First load copies a schema-1 file to `state.v030.json` before migrating. Unreadable state is copied to `state.unreadable-<timestamp>.json` and reported, never wiped. |

## 3. System Components

```text
[Borrower Machine]                                         [Lender Machine]
┌──────────────────────────┐                               ┌────────────────────────────┐
│ Stock T3 Code            │                               │ TokenShare Electron App    │
│  ├─ Provider:            │                               │  ├─ React UI (sandboxed)   │
│  │  "Jeremy's Claude"    │                               │  ├─ Backend (main process) │
│  │  (Local ACP cmd)      │                               │  │  ├─ Iroh P2P listener │
│  └─ Usage → Limits       │                               │  │  ├─ Grant policy      │
│     GET /quotas ───────┐ │                               │  │  ├─ Gossip ledger     │
└──────────┬─────────────┼─┘                               │  │  ├─ Daemon :4242      │
           │ stdio (ACP) │ HTTP :4242                      │  │  └─ Worktree runner   │
           ▼             ▼                                 │  │       ├─ copy-1 ──────┼─► claude-agent-acp
┌──────────────────────────┐     WebSocket to local daemon │  │       └─ copy-2 ──────┼─► opencode acp
│ tokenshare-connector     │──► TokenShare app (same PC)   │  └───────────▲────────────┘
│  (launcher → app binary  │    127.0.0.1:4242, key header  └──────────────┼────────────────┘
│   as Node, dist-app/     │                                                │ encrypted, peer to
│   shim.cjs)              │◄────────────── Iroh QUIC ─────────────────────┘ peer (ACP frames,
│  ├─ ACP JSON-RPC bridge  │               (tokenshare/acp/2, control/2)     grant/usage, squads)
│  └─ Shadow-ref Git sync  │
└──────────────────────────┘
```

## 4. Detailed Subsystem Specifications

### 4.1 Workspace Layout
All source is TypeScript (ES modules, strict) except the React JSX UI and small scripts.

* `backend/` — backend with **no Electron imports**, usable in Node and Electron:
  * `types.ts`, `wire.ts`, `util.ts`, `log.ts`, `redact.ts`, `store.ts`, `host.ts`, `launcher.ts`, `backend.ts` — shared zod schemas, wire messages, storage/migration, redaction, launcher scripts and lifecycle wiring.
  * `domain/` — pure policy and data logic: `grant.ts`, `ticket.ts` (`TS-`/`SQ-` code encoding), `quotas.ts` (T3 quota payload), `squad.ts` (signed member records), `direct.ts` (shares sent to people: who may use them, when they start, T3 Code entries), `choice.ts` (the "Squad" entries and who their next chat goes to), `scoreboard.ts` (usage records, caps, leaderboard).
  * `quota/` — `readings.ts` (T3 snapshot and Claude CLI parsing, freshness), `resets.ts` (reset detection), `reader.ts` (reads T3 cache, probes `claude get_usage`, refresh backoff), `turns.ts` (charges plan-share usage from readings).
  * `history/` — `data.ts` (turns, who used what when, limit split, pace; no Node imports, so sample data runs on it too), `store.ts` (keeps it on disk), `own.ts` (your own turns on friends' tools).
  * `chats/` — `clean.ts` (makes a friend's text safe to keep and show), `turn.ts` (writes down a turn from its ACP messages), `store.ts` (friends' chats on disk, and whether they agreed).
  * `git/` — `pack.ts` (packs, their chunks and checks), `borrower.ts` (snapshot upload, apply), `lender.ts` (bare cache + worktree per thread, safe git config), `lender` copies, `apply.ts` (per-file atomic apply, conflicts, backup ref), `workspace.ts` (the git repository the tool sees in a copy), `adopt.ts` (takes its commits, branches and pushes into the borrower's repository), `remote.ts`, `run.ts`, `sync.ts`.
  * `acp/` — `messages.ts` (shared-request filtering, path mapping), `runner.ts` (spawns the local ACP tool).
  * `tools/` — `find.ts`, `locate.ts`, `check.ts`, `session.ts`, `helper.ts` (Claude add-on download/update), `runner.ts`, `types.ts`.
  * `lender/` — `admit.ts` (grant admission and policy checks), `meter.ts` (token/cost extraction), `session.ts` (one borrower session on the lender's tool: parallel worktrees, path swapping, pre/post-turn sync, usage recording), `outcome.ts` (how a turn ended and why), `box.ts` (what keeps a session to its project), `extras.ts` (the lender's skills and connectors a friend may use).
  * `guard/` — `check.ts` (is a tool call, command or `@` file inside the project?), `main.ts` (bundled to `dist-app/guard.cjs`, run by Claude Code before each tool call).
  * `peer/` — `node.ts`, `serve.ts`, `client.ts`, `direct.ts` (offers and answers), `plans.ts` (what members have left), `shares.ts`, `ledger.ts`, `sync.ts`, `guard.ts`, `context.ts` — Iroh control/ACP serving, ping/gossip/squad sync, signed own member records.
  * `net/` — `channel.ts` (`Network`, `Channel`), `iroh.ts`, `memory.ts` (tests), `lines.ts`.
  * `daemon/` — `server.ts` (HTTP/WebSocket daemon), `key.ts` (local key and `onlyThisUser`), `client.ts` (CLI side), `ask.ts` (asking the running app something, without loading the network), `relay.ts`, `local.ts` (T3 entries, local test/background helpers).
  * `t3/` — `config.ts` (JSONC-safe settings patcher, backup, lock, inspect/repair).
  * `doctor/` — `checks.ts` (all checks), `prompt.ts` (agent brief), `shared.ts`, `types.ts`, `version.ts`.
  * `cli/` — `parser.ts`, `cli.ts`, `guide.ts`, `main.ts` (bundled to `dist-app/cli.cjs` for `tokenshare`).
  * `shim/` — `main.ts` (bundled to `dist-app/shim.cjs` for `tokenshare-connector`), `squad.ts` (what runs for a "Squad" entry), `stdio.ts` (what both share).
  * `app/`, `commands/` — window actions and command routing.
* `electron/` — Electron shell: `main.ts` (one window, tray, single-instance lock, close-to-tray, start-with-computer, CSP/navigation hardening, IPC trusted-sender checks, startup/shutdown), `preload.ts` (narrow `window.tokenshare.invoke` bridge).
* `scripts/build.mjs` — esbuild bundles `electron/main.ts` → `dist-app/main.cjs`, `electron/preload.ts` → `dist-app/preload.cjs`, `backend/shim/main.ts` → `dist-app/shim.cjs`, `backend/cli/main.ts` → `dist-app/cli.cjs` (CJS, Node 22 target; `@number0/iroh` and `electron` external).
* `src/` — React + TypeScript + Vite + Tailwind UI. One board shows the people you share with (what goes each way, and offers waiting for an answer), your own quota, who is live, what you lent, upcoming resets and the squad ledger. Share, Invite, Enter a code, Setup, Settings, person, borrowed-tool, Usage, Activity and Where did my limit go sheets open over it. The usage chart is in `src/usage/` (its 3D view is plain WebGL2, with a flat fallback) the lists that look back are in `src/activity/` and friends' chats are in `src/chats/`. The visual system is in `DESIGN.md`. In `vite` dev mode without the desktop bridge the UI runs against labelled sample data.
* `test/` — vitest e2e tests (`test/e2e/`) and support harness (`test/support/`): two or three isolated copies in temporary folders over real Iroh, a real connector, a fake ACP agent, and a local git remote.
* `electron-builder.yml`, `build/` — packaging config and app icons. `release/` is the installer output (`dist/` is UI output, `dist-app/` is bundle output; all three are ignored).

### 4.2 Project Sync
The snapshot, the copy and the way results are applied are the same for both ways of travelling. The direct way is used when the lender's `ready` has `direct: true`; what follows about `origin` and shadow refs is the way for versions before 0.7.0.

**Straight between the computers (0.7.0).** The connector asks `projectAsk {id, project}`, where `project` is a hash of the repository's place, object format and shallow boundary. The lender answers `projectHave` with the commits it has of it. The connector makes a thin pack of the rest (snapshot, HEAD's history, the remote-tracking branches and tags, at most 1,000 of each, or the main branch if there is no remote) and sends it in `pack` chunks of 768 KB with at most 8 MB unanswered; `packAck` says how much arrived and `packDone` that it was unpacked. Then `syncBeforePrompt.direct` names the branches and tags.

* The lender keeps one bare repository per friend and project, `~/.tokenshare/repos/<sha256(peer id, project)[:32]>.git`. The peer id is the connection's own, so nobody can ask about or use what someone else sent. `refs/kept/last` holds the last snapshot, so the next session only gets what changed. Refs only move once `rev-list --objects` finds everything they lead to; if something is missing, the refs are dropped and the next message sends everything.
* The copy's `origin` is the same stand-in as before. Without a remote the copy has none.
* After the turn, commits come back as `pack` frames ahead of `syncAck`. The borrower unpacks them with git's strict checks, and checks that nothing is missing and that the result is built on exactly what was sent, before anything points at them.
* A pack is at most 4 GB, and the lender refuses one it has no disk space for.

**Through the shared remote (before 0.7.0).**

1. **Pre-Turn Snapshot (Borrower):**
   * Copy the repository's real index to a temporary `GIT_INDEX_FILE` in the system temp folder; never touch the real index or working tree. Hooks and prompts are disabled for TokenShare's git commands.
   * Run `git add -A` against the temporary index so tracked + untracked edits are captured, then `git write-tree`, then `git commit-tree <tree> -p HEAD -m "tokenshare snapshot"`.
   * Force-push `<commit>:refs/tokenshare/<session-id>` to `origin` (the project's shared remote).
2. **Remote Execution (Lender):**
   * Keep a cached bare clone per remote under `~/.tokenshare/repos/<sha256(url)[:16]>.git`. Bare clones are made/updated with safe settings: no hooks, no LFS filters, no symlinks, no submodule recursion, no commit/push signing, protocol restrictions. Unused caches are swept after 30 days.
   * Fetch `refs/tokenshare/<session-id>` and create/reset a worktree copy under `~/.tokenshare/worktrees/<session-id>` (one folder per thread; names validated; subfolder sessions stay inside the copy) at that commit.
   * Run the ACP turn inside that copy. Paths in ACP messages are swapped between the borrower's project folder and the lender's copy.
   * After turn completion, if the copy changed, stage and commit the changes there and force-push `HEAD:refs/tokenshare/<session-id>` back to `origin`.
3. **Post-Turn Apply (Borrower):**
   * Fetch the incoming ref into a private temporary ref (`refs/tokenshare-incoming/<session-id>-<suffix>`) rather than sharing `FETCH_HEAD`.
   * Compare the pre-turn base and incoming commit, then apply changed files one at a time with atomic writes. This step doesn't move the borrower's branch, HEAD or index.
   * Files also changed by the borrower (or not plain regular files) are left as the borrower has them. Their pre-turn versions are kept under a local `refs/tokenshare-backup` ref, and the friend's conflicting version is saved as `.git/tokenshare-<oid>.patch` for `git apply --3way`. If nothing can be applied at all, the result is kept under `refs/tokenshare-kept/`.
   * Both sides delete the snapshot ref from the remote when the session ends; the lender keeps its bare cache, and the borrower's local backup ref and patch remain.
4. **Git in the copy:**
   * `syncBeforePrompt` may carry `git` (branch, remote name, user name and email). The lender then gives the copy a repository of its own under `~/.tokenshare/gits/<copy>/repo.git`, borrowing objects from the bare cache, on the borrower's branch and HEAD, with uncommitted work showing as uncommitted. A stand-in `origin.git` next to it holds the real remote's branches and tags; `url.<stand-in>.insteadOf` sends fetches and pushes there, so no sign-in is needed. TokenShare's own worktree stays separate and still decides which files go back.
   * After the turn the lender compares refs with what it prepared, force-pushes the new tips to `refs/tokenshare-git/<session-id>/<n>`, and describes them in `syncAck.git` (`head`, `branches`, `tags`, `pushes`; at most 64). An unfinished merge or rebase sends no `head`.
   * The borrower fetches those, checks each one, and updates its refs with compare-and-swap. A branch moves only if it is as it was sent or fast-forwards, isn't open in another worktree, no `index.lock` is held, no commit has a whole file where Git LFS keeps a pointer (nothing is pushed then either), and every file of the turn went in; otherwise the commits go on `tokenshare/<branch>`. HEAD follows a branch switch, and the index is moved with `read-tree -m`. Pushes are replayed with `--force-with-lease` against what the tool saw, using the borrower's sign-in and without their hooks. Refused pushes are reported in the chat.
   * Older versions on either side leave `git` out, and only files travel.

The first sync happens when a thread opens (T3 Code gives up after 90 seconds, so the upload wait is 20 seconds; a slow upload continues in the background and the first prompt waits for it, then sends what changed since), then before every prompt that starts while no other turn is running, and after the prompt completes. If the project isn't in git, has no `origin` when one is needed, or a sync fails, the prompt still runs and the chat says so. If a pre-prompt sync fails because the friend's copy can't be fetched, the prompt is refused with a plain message.

**What crosses the connection.** The lender checks an ACP hello frame (`grantId`, secret, session id, borrower name) and admits the connection only for a valid live grant. A grant sent to people in a squad also requires that the connection's own peer id is one of its recipients, that they haven't declined, and that they still share a squad with the lender. It accepts only the shared ACP requests from `backend/acp/messages.ts`, only for threads that grant opened, and drops the borrower's MCP servers, extra folders and `_meta` options. New prompts are checked against the grant; a turn already running may finish. One prompt per grant runs at a time; a peer can hold at most 8 sessions here.

### 4.2.1 Tools and setup
`backend/tools/` finds programs on `PATH` and in the usual install folders (including npm's `.cmd` files on Windows, and Homebrew/nvm folders when an app opened from Finder has a bare `PATH`). Testing a tool starts it, opens an empty session and sends no prompt. Claude Code runs through `@agentclientprotocol/claude-agent-acp` (`claude-agent-acp`), installed into `~/.tokenshare/tools/claude/<version>` via npm with install scripts turned off, in a staging folder then renamed into place. The add-on brings its own Claude Code, which decides the models friends see, so once it is installed TokenShare looks for a new release at startup and once a day. A new one is used only after it has opened a session; the one before it is kept. Sharing Claude Code requires Node.js 22 or newer and npm; a known fallback add-on version is used if the newest doesn't work. OpenCode runs `opencode acp` and needs neither.

### 4.2.2 Checks, repair and agents
`backend/doctor/checks.ts` holds every check. The first-run screen, the `tokenshare` command and the prompt for agents all call `examine()` and receive the same results. Each check has an `id`, title, `status`, `neededTo` goal, detail, raw `evidence`, optional `fix` (with `askFirst`) and optional `messageForFriend`. The status `friend` means nothing on this computer can fix it.

The `tokenshare` command and `tokenshare-connector` are not separate binaries. On every app start, `backend/launcher.ts` writes wrapper scripts into `<dataDir>/bin/` (`.cmd` batch files on Windows, `#!/bin/sh` scripts with mode 0755 elsewhere). They set `ELECTRON_RUN_AS_NODE=1` (and `TOKENSHARE_HOME` when set) and execute the app binary on `dist-app/cli.cjs` or `dist-app/shim.cjs` with forwarded arguments, so they need no separate Node install and point at wherever the app is installed. The command is not added to `PATH`. `--data-dir`, `--port` and `--daemon-url` override the saved folder/port for one run; `TOKENSHARE_HOME` and `T3CODE_HOME` move the data and T3 Code folders.

While the app is open, the command asks it to make changes through `POST /local` on the local daemon, authenticated by the `x-tokenshare-key` header carrying the key in `<dataDir>/local.key`, so they never overwrite each other's saved state. While the app is closed, the command takes the data-folder lock (`backend/store.ts`: a named pipe on Windows, a Unix socket `app.sock` or `/tmp/tokenshare-<hash>.sock` on macOS) and edits the saved state itself for tool tests, the Claude add-on download and T3 Code repair. If the app is open but its port doesn't answer, nothing is changed. Changing start-with-the-computer, `askFriend` and opening a borrowed session need the running app; the closed-app path has no autostart provider.

A friend's prompt runs on the lender's computer behind a guard but no sandbox, so a script it runs could run the command too. The command therefore covers checks, setup and repair only. Making codes, limits and switching sharing on exist only in the window. This removes an easy route and is not a security boundary.

`backend/redact.ts` hides codes, grant/squad secrets, the local key and API keys in reports, prompts and the log. If the local port is taken, the daemon says so on the board and in `doctor` and retries every five seconds.

### 4.2.3 Saved data, upgrades and desktop shell
TokenShare's data folder is `~/.tokenshare` (or `$TOKENSHARE_HOME`). `backend/store.ts` opens `state.json` with zod (schema 3). A file written by v0.3.0 has no `schema` field and defaults to schema 1:

* Before migrating, the raw file is copied to `state.v030.json` (exclusive create, mode 0600, never overwritten). Migration sets `schema` to 2; a legacy typed-in `lenderRemainingPct` of 100 becomes `null` (unknown), so a safety floor cannot treat "100% left" as a full plan.
* A schema 2 file (0.4.x) is copied to `state.v041.json` the same way. Schema 3 ends every grant that fed a squad pool; squads, members and codes stay.
* If `state.json` can't be parsed, the original is copied to `state.unreadable-<timestamp>.json`, TokenShare starts with default state, logs the failure, and reports `stateLoadError` on the board until acknowledged. It never deletes the unreadable file.
* `identity.key` is 32 random bytes created once (`wx`, mode 0600) and reused as the Iroh secret key; sent codes point at its public peer id, so it must never be deleted or regenerated casually.
* `local.key` is a fresh random secret with owner-only permissions (mode 0600 on Unix; `icacls` strips inherited permissions on Windows) used as the daemon's `x-tokenshare-key` header. A damaged key is replaced at daemon start only.
* Other files/folders under the data folder: `logs/tokenshare.log` (redacted log), `logs/connector.log` (the borrower's connectors, same rules), `bin/` (launchers), `tools/claude/<version>/` (add-on), `worktrees/<session-id>/` (active copies), `boxes/<session-id>/` (temporary files of active sessions), `repos/<hash>.git/` (cached bare clones), and the folder lock (`app.sock` or named pipe).

The Electron shell (`electron/main.ts`) runs one instance, creates one 980x680 window (minimum 780x540), a tray icon with Open/Quit, close-to-tray when `state.keepRunning` is true, and optional start-with-the-computer (`--hidden` starts without showing the window). `TOKENSHARE_HOME` also moves Electron's own `userData` to `<dataDir>/electron` so isolated copies can run side by side. The renderer is sandboxed with context isolation, no Node integration, `webSecurity`, a strict CSP header, blocked non-app navigation/downloads and permission prompts limited to clipboard access. IPC accepts only calls from the app's own main frame page and validates command names and argument shapes. Startup failures show an error box pointing at the log. Linux and Intel macOS are not supported targets.

### 4.2.4 History
Kept on the lender's computer in `<dataDir>/history/`, apart from `state.json`, so neither can damage the other. Files are only added to, one JSON value a line; a line that can't be read is skipped and the rest is used.

* `turns-YYYY-MM.jsonl`: friends' turns. A turn is written when it starts, every minute while it runs and when it ends; its last line counts. One still running at startup was cut off by a crash. Its id is also the id of its usage record, so turns from before the history was kept can be filled in from the ledger once.
* `detail-YYYY-MM-DD.jsonl`: use in 10-second steps (`{"u": [at, ms, provider, who, usd, tokens, session points, weekly points]}`) and plan readings (`{"r": …}`). Rows only ever add up. After 31 days a day is added up by the hour into `hours.jsonl` and its file removed, or renamed to `.damaged` if some of it couldn't be read.
* `blocked.jsonl`: blocked tries to leave a project. The guard writes the time and kind to a file in the session's box, outside the folders the friend's tool may use.

Prompts, commands, file names and chat contents are never written. New lines are saved every 5 seconds and on closing; a failed save is tried again and never stops a turn.

**Who used what.** Each rise of a limit is shared among friends by what their turns cost since it last moved, at most 100 points a dollar, and the rest is the lender's. The weekly limit moves too rarely for that, so its rise is split the way the 5-hour limit was since its last move. What rose over more than 15 minutes without a reading counts as "closed". After the last weekly move, use is worked out from cost at the rate of the last 7 days, and the answer says from when.

**Will it last.** The pace over the last hour (5-hour limit) or day (weekly limit), at least 15 minutes or 6 hours of it, against the reset.

**Your own turns.** `own.jsonl` on the borrower's computer has the last 5,000 turns they ran on friends' tools: when, how long, cost, how it ended, and the connection steps (reaching the lender, being let in, sending the project, bringing changes back). Opening that fails the same way within an hour is one entry with a count. No prompts, commands or file names either.

### 4.2.5 Friends' chats
**The choice.** The borrower's `state.chatChoices` holds `{share, at, told}` per lender, written when they redeem a code, accept an offer, answer the notice on the board or use the switch. `acpHello.chats` carries `{share, at}` for every session, `{share: false, at: 0}` when the notice wasn't answered. A choice made in between goes in a `chatChoice` control message, repeated until the lender answers `noted`. The lender keeps the newest choice by the connection's own peer id. A missing choice (versions before 0.6.0) means no. `chats/store.ts` refuses to record without a yes, and a no stops recording mid-turn and deletes that friend's chats.

**What is kept.** `<dataDir>/chats/<id>/`, readable only by this user: messages, agent text, steps with command, output, diffs and pictures, the agent's plan, and how each turn ended. The lender's own folders become paths inside the project, and escape codes, hidden characters and text-direction marks are taken out. Long text is cut, a chat stops growing at 100 MB (older versions of its steps are cleared out first), and the oldest go first past 1 GB in all. Kept 30 days (`KEEP_DAYS`). None of it reaches the log or a notification.

**Showing it.** `get_chat` sends only what changed since the last look. The window draws text itself: no HTML, no links, no remote pictures. `src/chats/` has the view.

**Pictures.** Taken from the tool's result when it is there, otherwise from the file it read, only if that file is really inside the project copy (links resolved) and at most 10 MB, 8 a step. The type is read from the content. They are shown as `data:` URLs in an `img`, where an SVG can't run anything. The borrower's connector gets the same picture under `_meta["tokenshare/picture"]`, whatever they chose about sharing, saves it in `<dataDir>/pictures` and points T3 Code at that copy, because the real file only arrives when the turn ends.

**Stopping.** `stop_turn` cancels the turn in the tool and ends the tool if it doesn't give in. It is recorded as stopped by the lender, charged for what it used, and the borrower's thread says so. It works without shared chats and with older versions.

**Unusual turns.** `lender/watch.ts` checks running turns every 5 seconds: at least $2 in 5 minutes and 3 times the friend's usual pace ($5 if they have fewer than 5 turns to go by), 15 points of the 5-hour limit in one turn, 5 failed steps in a row (only with shared chats), or their last 3 turns failed. Each kind warns once a turn and can be dismissed.

**Asking for more.** `askMore {grantId, secret, askId}` is repeated until `moreAnswer` is `given` or `declined`. The lender checks that the sender may use that share, and the amount only changes in `answer_more`. A lender before 0.6.0 answers `badRequest`, shown as "has to update".

**Notifications.** `Host.notify` shows one on the desktop; clicking it opens the window at what it is about. `state.notify` turns them all off.

### 4.3 Grant Policy & T3 `/quotas` Schema
Each grant has:
* `id`: alphanumeric + `-`/`_` (max 64 chars, matches T3 Code validation)
* `providerInstanceId`: e.g. `ts-jeremy-claude-<suffix>`
* `displayName`: e.g. `Jeremy's Claude`
* `localProviderId`: which local tool it shares
* `codeId`: grants made from one code share a code id, so one `TS-...` code covers several tools and dollar/token caps cover all of them
* `squadId`: only on grants that fed a squad pool before 0.4.2; all of them are revoked
* `direct`: set when the grant was sent to people in a squad: `{ squadId, everyone, startSecs, to: [{ peerId, name, answer }] }`, where `answer` is `waiting`, `asked`, `accepted`, `declined` or `outdated`. `startSecs` turns into `expiresAt` at the first accept.
* `policy`:
  * `mode`: `perFriendBudget`, `lenderSafetyFloor` or `combined`
  * `planShare`: optional `{ window: "session" | "weekly", percent }` — a percentage of the lender's own 5-hour or weekly limit, refilled at reset
  * `maxCostUsd`: optional estimated-USD cap per window (or total)
  * `maxTokens`: optional token cap per window (or total)
  * `lenderMinRemainingPct`: optional safety floor (pause lending if the lender's own remaining quota drops below this %)
  * `windowSecs`: optional rolling refill window
  * `expiresAt`: optional ISO end time; `null` means no end. The Share sheet's `ends` (`never`, `after`, `reset`) is converted to `expiresAt` when the code is made; with several tools each tool uses its own reset.
* `revoked`: `bool`, `usage`: turns, tokens, estimated cost, rolling window start, measured `planUsedPct` and reset time.

A grant is refused when lending is paused, revoked, expired, over a budget, below the safety floor, its plan-share allowance is used up, the lender's plan is used up on a whole-plan window, or the numbers needed to judge it are unreadable/stale. Fail-closed rules: a safety floor refuses when the lender's remaining plan is unknown; a plan share refuses when its plan window can't be read.

**Where the lender's remaining quota comes from.** Each local provider has its own reading, refreshed every minute (`backend/quota/reader.ts`):
1. T3 Code's snapshot in `~/.t3/caches/<file>.json` (`usageLimits.windows`), for Claude Code (`claudeAgent` driver) and OpenCode (`opencode` driver). Only whole-plan windows count; single-model limits, extra usage and spend windows are ignored.
2. For Claude Code only, a `get_usage` control request to the official `claude` CLI when the best reading is over 5 minutes old (30 seconds when the user presses Refresh, 5 seconds for the quick post-turn check). No prompt runs, and TokenShare never sees the login token. A failed probe waits 5 minutes before trying again.
3. The percentage the lender typed in (`lenderRemainingPct`), for tools neither can read.

Remaining quota is 100 minus the most-used whole-plan window. A window past its reset counts as unused, a reading older than 15 minutes counts as unknown, and a failed check keeps the last known reading only until it is too old to trust. A plan with any whole-plan window at 100% used stops every share of it until that limit resets.

**How percent shares are counted.** Tools don't report a turn's percentage of a plan, so TokenShare watches the plan reading rise. Turns overlapping a reading are weighted by estimated turn cost; the increase in the shared window since the previous reading is split among those turns and charged to their grants (`backend/quota/turns.ts`). A turn already running is allowed to finish, so the last one can overshoot.

`GET http://127.0.0.1:<port>/quotas` returns the borrowed grants, with everything from one person's one tool as one account:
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
Windows carry labels such as `Granted quota`, `Your 20% of their 5-hour limit`, `Grant revoked`, `Code expired`, `Sharing paused`, `Peer offline`, plus an optional `lender-floor` window when a safety floor applies. Each "Squad" entry is an account of its own, with a line for everyone who can take a chat.

### 4.4 T3 Code Auto-Configuration
Patches `~/.t3/userdata/settings.json` (or `$T3CODE_HOME/userdata/settings.json`) using `jsonc-parser` edits so comments/formatting, BOM, CRLF and unrelated settings are preserved. A short-lived lock file (`settings.json.tokenshare.lock`) serialises edits, and the first pre-TokenShare contents are backed up as `settings.json.tokenshare.bak` (atomic writes). It inserts/updates `providerInstances.<provider_instance_id>` (ids starting with `ts-` or `squad-` only):
```json
{
  "driver": "acpRegistry",
  "displayName": "Jeremy's Claude",
  "enabled": true,
  "usageAccess": "allowed",
  "config": {
    "source": "local",
    "commandPath": "<path-to-tokenshare-connector>",
    "commandArgs": ["--grant", "<grant-id>", "--daemon-url", "http://127.0.0.1:4242"]
  }
}
```
T3 Code starts commands without a shell and refuses `.cmd` files, so on Windows the entry holds what the generated `tokenshare-connector.cmd` runs: `commandPath` is the app's binary, `commandArgs` starts with the path of `dist-app/shim.cjs`, and `environment` sets `ELECTRON_RUN_AS_NODE=1` (and `TOKENSHARE_HOME` when it is set). Repair keeps other `environment` entries.

`--daemon-url` is omitted when the port is the default 4242. Shares sent by people in a squad use the same shape with one id per person and tool (`ts-from-<hash>`), which is also the `--grant` value; the daemon picks the working share behind it. Two people with the same name become `Sam` and `Sam (2)`. The quota URL is added under `usageLimitSources.tokenshare` (`kind: "http"`, `label: "TokenShare"`, `enabled: true`) and removed when no borrowed entries remain. Repair keeps user-renamed display names and user-disabled switches; it removes only leftover `ts-` and `squad-` providers no longer backed by a live code or share. T3 Code watches the file, so no restart is needed. Settings shows the URL to paste by hand as a fallback. At app start, if T3 Code is already set up, TokenShare repairs its entries to the current connector path and port.

### 4.5 Gossip Scoreboard
A Claude turn that is stopped or cut off has no full total, so it is charged from Claude Code's own messages (`emitRawSDKMessages`, never sent to the borrower): each model call's tokens at published prices, with unfinished output estimated from its length. If the thread's reported cost includes it later, it isn't charged twice.

Every completed turn emits a `UsageRecord { recordId, grantId, lenderPeerId, borrowerPeerId, lenderName, borrowerName, providerLabel, inputTokens, outputTokens, cachedTokens, estimatedUsd, timestamp }`. Records are deduplicated by `recordId` (capped at 10,000; past that the oldest record of whoever lent the most goes first, so nobody can push the others out) and exchanged with friends when a session ends and with granting grants/squads over Iroh control (`gossipSync`). Incoming records are parsed with zod; only records whose `lenderPeerId` is the authenticated sender and are not self-lent are accepted, timestamps more than 24 hours in the future are rejected, and existing ids are never overwritten. Friends exchange records involving them after sessions and through control gossip; a squad receives only what that sender lent (not other members' private records). `leaderboard()` sums donated vs. consumed tokens/USD and turns per peer, sorted by highest net contribution.

### 4.6 Squads
A squad is a list of people who can send each other shares, with a shared secret distributed in its `SQ-...` invite (base64url JSON with squad id, name, secret, inviter and address hints). Members keep their own copy of `members` and sync via `squadSync`. Each member record is signed with their computer's Ed25519 key over a canonical JSON encoding of `{squadId, peerId, record}`; only the member themselves can update their record (`mergeSquad` ignores records not validly signed for that peer and squad, rejects future `updatedAt`, and sets new members subject to the 64-member cap). Unsigned leftovers from v0.3.0 are replaced by signed records. Each record holds that member's name, addresses and a `left` flag. Its `shares` list is a leftover from pools and is always empty.

**Sending a share.** `share_with` makes one grant per tool with `direct` set and offers them to each recipient over Iroh control. If someone can't be reached the offer stays `waiting` and is sent again when both are online; a peer too old to read it is marked `outdated`. The receiver only takes offers from an authenticated peer they share a squad with. A tool they have accepted from that person before is taken straight away; otherwise it waits in `state.offers` for `answer_offer`. Accepting adds a borrowed grant with `direct { tool, squadId }` and tells the sender, who starts the clock. An answer given while the sender is offline is delivered later. Stopping, cancelling and expiry reach the other side the same way.

**What members have left.** `squadSync` requests and answers carry `plans`: per tool, the percent left and reset time of the sender's own 5-hour and weekly limits, only from readings under 15 minutes old (`backend/peer/plans.ts`). It is about the sender only, tied to their connection, never passed on, and kept in memory. Older versions ignore it, and numbers that don't parse are dropped without failing the sync.

`leaveSquad` writes a signed goodbye record, sends it to present members, and ends direct shares both ways with anyone who no longer shares a squad. A leaver is refused by admission checks. Anyone with the invite can join; there is no owner and no server-side removal.

**The "Squad" entries (0.8.0).** One per tool name (`squad-tool-<hash>`, tickets can only bring `ts-` ids), named "Squad's <tool>", over every running direct share of it from all squads that aren't kept out of T3 Code. Nothing changed on the wire, so lenders on older versions can be picked.

* *Picking* (`domain/choice.ts`, `app/choice.ts`): every candidate is pinged for up to 5 seconds first, without waiting for ones already known to be offline unless nobody else is left. Then: not already on a turn of yours (or picked in the last minute), then the most room, and when that is level the most left of the share itself. Room is in percent of a 5-hour limit: the smallest of what is left of the share and of the lender's own plan (from `plans`, under 5 minutes old, minus their floor). A week counts as 10 five-hour limits, a dollar as 5%, a million tokens as a dollar. The rates are rough on purpose.
* *The connector* (`shim/squad.ts`) answers `initialize` itself, then runs an ordinary connector session per try against one grant id. T3 Code gets a chat id made here (`squad-…`), so a lender can't name another chat. Up to 5 people are tried in 45 seconds. Models and modes picked before the first message are set again for the next person.
* *The first message* moves on only when it certainly never ran: it wasn't passed on, or the lender refused it with -32029 before anything else was said. A connection lost after that is reported and never retried.
* *Staying put*: `state.squadChats` (newest 2,000) has who has each chat, noted just before the first message goes out. `session/load` only ever connects to that person's own entry. If that fails the chat opens on a stand-in that says why, because T3 Code would answer an error by starting a new chat.
* *Nobody left*: the same stand-in lists everyone with a reason.

### 4.7 Local Daemon, Connector and Session Flow
The local daemon (`backend/daemon/server.ts`) listens on `127.0.0.1:<daemonPort>` (default 4242; retries every 5 s if busy). Every request must come from this computer: `Origin` must be absent and `Host` must be `127.0.0.1:<port>` or `localhost:<port>` (rejects browser pages and DNS-rebinding). Routes:
* `GET /health` → `{ ok: true, nodeId, version }`.
* `GET /quotas` → T3 Code quota payload for borrowed grants.
* `POST /local` → authenticated by `x-tokenshare-key` matching `local.key`; body `{ do: <command>, ...args }` (`testTool`, `installClaudeAddon`, `repairT3`, `background`, `askFriend`, and for the connector `squadPick`, `squadNote` and `squadFind`), 64 KB body cap, plain-English errors.
* `WS /ws/acp/<grantId>` → authenticated by `x-tokenshare-key` and local-only host checks, grant id shape validated, capped payload (32 MB lines) and 64 concurrent sessions. Relays ACP frames and sync frames to the lender over Iroh.

The connector (`dist-app/shim.cjs`, invoked through `tokenshare-connector`) accepts `--grant <id>`, `--daemon-url <url>` and `--no-git-sync`, reads `local.key`, connects to the daemon WebSocket, and bridges ACP JSON-RPC between T3 Code's stdio and the peer session. It handles project snapshot uploads before session open/prompts and applying returned changes after prompts, emits chat notices for sync problems, and turns connection/auth/grant errors into plain messages in the thread (a stand-in session explains failures in T3 Code chats). All stdout lines are JSON-RPC; diagnostics go to stderr in redacted form.

On the lender, `admit()` checks the grant secret, the recipient and current policy, then starts (or reuses) the local ACP tool inside the thread's worktree copy. The session runner maps file paths, forwards allowed ACP messages, streams permission requests, counts tokens/cost from tool events, records grant usage and a `UsageRecord`, updates quota state for pings, and cleans up copies/temporary refs when the session closes. Dozens of hostile inputs (peer frames, files, tool output, codes, URLs) are capped and parsed with zod; remote logs are redacted.

**Keeping a session to its project** (`backend/lender/box.ts`, `backend/guard/`). Each session gets `<dataDir>/boxes/<session-id>/` for its temporary files and empty git, gh and npm settings; it is removed when the session closes, and leftovers at startup. Variables that carry logins are dropped, except the tool's own.

* Claude (`claudeCode`): opened with `settingSources: []`, strict MCP config, claude.ai connectors off, a fixed tool list and added instructions. A `PreToolUse` hook runs `guard.cjs`, which refuses paths outside the project copy and the session's temporary folder, links included. It holds in every permission mode and for subagents. Any failure in it refuses the call, and Claude isn't lent if Node or the script is missing. Slash commands and `@` files skip hooks, so prompts are rewritten before they reach Claude: only `/compact`, `/context`, `/goal`, `/init`, `/recap` and `/security-review` still work, and `@` is taken off files outside the project.
* Skills and connectors (Claude only): `state.extras` maps a peer id, `code:<name>` or `everyone:<squad id>` to chosen ids. The friend's own entry wins, then the squad's, then the recommended list in `extras.ts`. Read when a session starts. Skills from `~/.claude/skills` and enabled plugins are copied into `boxes/<session-id>/plugins/`; plugin hooks, agents and servers are not. Connectors come from a fixed list of ones that hold nothing personal (21st.dev, only `find`, `show` and `check`), with the lender's saved sign-in.
* OpenCode: `external_directory: deny`, wildcard rules that refuse shell commands naming other folders, no skills or browser, on a private background server that stops with the session. The lender's own OpenCode config still loads.
* Custom tools: the environment only.

Commands are read, not contained. A program started by an allowed command can open anything the lender's account can. Claude Code's own sandbox isn't available on Windows.

### 4.8 Release and CI
`.github/workflows/macos.yml` runs on pushes to `master`, pull requests, published releases and manual dispatch with two jobs in a matrix: `macos-15` (`macos-apple-silicon`, uploads `release/*.dmg`) and `windows-2022` (`windows`, uploads `release/*-setup.exe`, its `.blockmap` and `release/latest.yml`). Steps are `npm ci`, `npm run typecheck`, `npm test`, `npm run build`, `npm run test:e2e`, `npm run dist` (which passes `--publish never`, so electron-builder uploads nothing), artifact upload (`actions/upload-artifact@v4`), and on a published release `gh release upload "$TAG" <files> --clobber`, with `latest.yml` uploaded after the installer. There are no Rust steps.

`electron-builder.yml` sets the app id/product name, `release/` output, `asar: false`, packaged files `dist/**/*`, `dist-app/**/*` and `package.json` (so the launcher scripts can execute the real `dist-app/*.cjs` files with the app binary as Node), `extraResources` for `build/icon.png`, per-platform `@number0/iroh` native binary filters, Windows NSIS x64 (assisted, per-user, changeable install folder, artifact `TokenShare-${version}-setup.exe`), and macOS DMG arm64 (artifact `TokenShare-${version}-${arch}.dmg`) with `mac.identity: "-"` and `hardenedRuntime: false` for ad-hoc signing matching v0.3.0's `signingIdentity: "-"`. The macOS app is not notarized, and Windows installers are unsigned. Its `publish` entry (GitHub, `notnotnotnoone/tokenshare`) makes the Windows build write `latest.yml`, the blockmap and the app's `resources/app-update.yml`.

### 4.9 Updates
`electron/updates.ts`, reached through the `check_update` and `install_update` commands and `Host.updates`, which is null in unpackaged runs and tests. Neither command takes arguments, so the window can't choose what is opened or installed. The window checks when it loads and every six hours; a failed background check is silent.

* **Windows:** `electron-updater` reads `latest.yml` from the latest GitHub release, with automatic download and install-on-quit off. A click downloads the installer (verified against the SHA-512 in `latest.yml`; there is no code signature), shuts the backend down as quitting does, then runs the installer silently and reopens. A failed download leaves TokenShare running. A release without `latest.yml` counts as nothing new.
* **macOS:** the app is only ad-hoc signed, so it can't replace itself. It asks the GitHub API for the latest release, offers it once it has a `.dmg`, and on a click opens that release's page.

To release: set the version in `package.json` (and the lock file), then publish a GitHub release tagged `v<version>`. CI builds both platforms and uploads the files; Windows copies are offered the update once `latest.yml` is there. Anyone who can publish a release here can ship code to every Windows copy that accepts it.

Development commands (Node.js 22+, Git): `npm ci`, `npm run typecheck`, `npm test`, `npm run build`, `npm run test:e2e`, `npm start`, `npm run dev`, `npm run dist`. `npm run test:e2e` rebuilds `dist-app/` and runs the two-copy suite; tests use temporary folders and explicit paths, never the real `~/.tokenshare` or `~/.t3`.
