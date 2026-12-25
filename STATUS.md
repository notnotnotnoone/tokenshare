# Status: TypeScript + Electron rewrite

Branch `rewrite/typescript` (from `master` = v0.3.0). Don't touch `master`, publish, or change the
real `~/.tokenshare` / `~/.t3`. One heavy build at a time (16 GB laptop).

## If you are picking this up

The Claude 5-hour limit ran out about 23:05 on 2026-12-24 (resets 03:10 Pacific). All remaining
work was handed to DeepSeek V4.1 Flash agents, which write into this checkout. Uncommitted files
are theirs: run `npm run typecheck` and `npm test`, fix, then commit what passes. From here the
user wants frugal Claude use: Sonnet for most tasks, DeepSeek for the rest, no Opus.

## Asked on 2026-12-25 at 00:55: finish and release overnight

The user now wants this released today (this replaces "don't publish a release"; `master` still
stays untouched). Order:

1. Integrate: typecheck, all tests, build, two-copy end-to-end, run the built app twice.
2. One final adversarial review of everything on Claude Opus 5.6 at high effort; fix findings.
3. Delete the Rust code, set version 0.4.0, push `rewrite/typescript`, run the workflow on it
   (`gh workflow run macos.yml --ref rewrite/typescript`) until Windows and macOS are green.
4. `gh release create v0.4.0 --target rewrite/typescript --prerelease` (the build runs on publish
   and attaches installers). Pre-release until it has been tried between two real computers.

v0.3.0 has no auto-updater, so a release installs nothing on anyone's computer by itself.

## Where the old work is

- Audit reports and the two-laptop harness: `docs/audit/`.
- The interrupted swarm's fixes, committed as found: branches `swarm-fix-p2p-squads-f20b9cca`,
  `swarm-fix-sync-shim-503dc46d`, `swarm-fix-ui-ux-f479ad26`. Its UI fixes are merged here.

## Layout

`backend/` (no Electron imports), `electron/` (shell), `src/` (React UI), `scripts/build.mjs`.
`docs/port-brief.md` is the brief every porting agent follows.

## Decisions

- `@number0/iroh` 2.0.0 proven across two processes, in Node and in Electron 45 (relay and direct).
- State keeps the Rust JSON shapes. First load copies it to `state.v030.json`. Unreadable state is
  set aside and reported, never wiped.
- New protocol ids `tokenshare/*/2`, so v0.3.0 codes stop working (allowed).
- Peers are identified by their connection key, never by what a message claims.
- Squad member records are signed. Gossip only accepts a friend's records about their own lending.
- The local daemon requires a key header and rejects browser origins.
- A safety floor refuses use when the lender's remaining plan is unknown.
- The connector T3 Code runs is a wrapper script that runs the app's binary as Node.

## Progress

Committed and tested: shared types, storage, logging, redaction, network layer, UI (audit fixes),
grants, share codes, squad membership, usage ledger, quota payloads, T3 Code settings, fake AI tool.

Being written by DeepSeek agents: plan readings (`quota/`), Git sync (`git/`), ACP (`acp/`), tool
discovery (`tools/`), Electron shell and packaging, lender, peer networking, daemon and connector,
codes and squad actions (`app/`), backend wiring (`backend.ts`, `commands/`), doctor and CLI,
two-copy end-to-end tests (`test/e2e`).

Not started: security review, v0.3.0 parity check, docs and CI for Electron, deleting `crates/`
`src-tauri/` `Cargo.*` and the Rust sim harness, running the built app twice, final report.

## Commands

`npm run typecheck`, `npm test`, `npm run test:e2e`, `npm run build`, `npm start`.
Use `TOKENSHARE_HOME` and `T3CODE_HOME` to try things away from the real folders.
