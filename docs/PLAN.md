# TokenShare — Implementation Plan

Following an incremental, test-driven vertical-slice approach:

## Slice 1: Workspace & Tooling Foundation
- [ ] Verify Rust (`rustc`, `cargo`) and Node (`node`, `npm`) toolchains.
- [ ] Initialize Cargo workspace (`Cargo.toml`) with crates:
  - `crates/tokenshare-core`
  - `crates/tokenshare-p2p`
  - `crates/tokenshare-shim`
  - `src-tauri`
- [ ] Initialize React + TypeScript + Vite + Tailwind frontend (`package.json`, `vite.config.ts`, `src/`).

## Slice 2: Core Domain, Grant Policy Engine & `/quotas` API (`tokenshare-core`)
- [ ] Define `Grant`, `GrantPolicy` (budget USD, budget tokens, lender safety floor, combined), `GrantTicket` (`TS-...` base64url + ed25519/HMAC or peer key verification), `UsageRecord`, and `ScoreboardLedger` (G-Set CRDT merge).
- [ ] Implement policy evaluator (`evaluate_grant`) with TDD unit tests covering all 3 policy modes, window resets, and instant revocation.
- [ ] Implement T3 Code `/quotas` JSON payload generator with strict validation (`id` <= 64 chars alphanumeric/`-`/`_`, `usedPercent` clamped 0..100).
- [ ] Implement T3 Code `settings.json` atomic patcher (read, backup, upsert/remove `providerInstances.<id>`, preserve all unrelated keys) with TDD tests on realistic T3 v2 `settings.json`.

## Slice 3: Invisible Shadow-Ref Auto-Git Sync (`tokenshare-core`)
- [ ] Implement `ShadowGitSync`:
  - `snapshot_and_push(repo_path, remote, session_id)` using temp `GIT_INDEX_FILE` + `git write-tree` + `git commit-tree` + `git push --force`.
  - `prepare_lender_worktree(cache_dir, remote_url, session_id)` for parallel isolated worktrees.
  - `commit_and_push_worktree(worktree_path, session_id)` after turn completion.
  - `fetch_and_apply_diff(repo_path, remote, base_commit, session_id)` to apply returning edits cleanly onto borrower's working tree.
- [ ] Write end-to-end integration tests using real temporary bare git repos (simulating GitHub remote + borrower repo + lender worktree) verifying uncommitted files are preserved and edits round-trip cleanly.

## Slice 4: Iroh P2P Transport, Parallel ACP Runner & Local Daemon (`tokenshare-p2p`)
- [ ] Build `TokenShareNode` wrapping `iroh::Endpoint` with custom ALPNs for ACP turn streaming, grant status/revocation, and scoreboard gossip sync.
- [ ] Build `AcpProcessRunner` that spawns any configured local ACP command (`claude-agent-acp`, `opencode acp`, custom) inside a session's parallel worktree, streams JSON-RPC lines back over the Iroh bi-directional stream, and extracts turn token usage.
- [ ] Build local HTTP + WebSocket daemon (`axum`) on `127.0.0.1:4242`:
  - `GET /quotas` (T3 Code HTTP quota source)
  - `GET /health`
  - `WS /acp/:grant_id` (local bridge for `tokenshare-shim`)
- [ ] Write integration test: two local `TokenShareNode` instances connect over Iroh loopback, exchange a grant ticket, run a mock ACP echo command in parallel worktrees, update `/quotas`, and gossip scoreboard records.

## Slice 5: `tokenshare-shim` Binary (`crates/tokenshare-shim`)
- [ ] CLI accepting `--grant <id> [--daemon-url http://127.0.0.1:4242]`.
- [ ] Intercepts ACP `session/prompt` (triggers pre-turn shadow-ref snapshot) and prompt completion (triggers post-turn diff apply), forwarding all JSON-RPC frames seamlessly between T3 Code stdin/stdout and the local daemon WebSocket.
- [ ] Unit/integration test with mock daemon WebSocket.

## Slice 6: Tauri v2 Desktop Tray App & React UI (`src-tauri` + `src/`)
- [ ] Wire `src-tauri` with system tray (Lending ON/OFF toggle, Show Window, Quit), embedded daemon startup, SQLite/JSON persistence in `~/.tokenshare`, and Tauri commands.
- [ ] Build clean, dark-mode desktop UI with 3 tabs:
  - **Lending:** Local ACP providers setup, master Lending toggle, Create Grant modal (all 3 policy modes) → `TS-...` ticket copy, Active Grants & live Kill/Revoke.
  - **Borrowing:** Paste `TS-...` ticket → auto-register in T3 Code, peer online status, live granted usage bars, copy `/quotas` URL helper.
  - **Scoreboard:** Live squad donor vs. freeloader leaderboard synced via Iroh gossip.
- [ ] Run full `cargo test --workspace`, `npm run build`, and `cargo check` verification.
