# Status: TypeScript + Electron rewrite

Branch `rewrite/typescript` (from `master` = v0.3.0). Don't touch `master`, publish, or change the
real `~/.tokenshare` / `~/.t3`. One heavy build at a time (16 GB laptop).

## Where the old work is

- Audit reports and the two-laptop harness: `docs/audit/`.
- The interrupted swarm's fixes, committed as found: branches `swarm-fix-p2p-squads-f20b9cca`,
  `swarm-fix-sync-shim-503dc46d`, `swarm-fix-ui-ux-f479ad26`. Its UI fixes are merged here.
- No TypeScript port existed anywhere before this branch.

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

Committed and tested: shared types, storage, logging, redaction, network layer, merged UI,
grants, usage ledger, quota payloads, T3 Code settings, fake AI tool (`test/fixtures`).

Agents started 2026-12-24 ~23:00, writing into this checkout (uncommitted files are theirs; run the
tests, then commit what passes):

- Ports: codes (`domain/ticket`), squad membership, plan readings (`quota/`), Git sync (`git/`),
  ACP (`acp/`), tool discovery (`tools/`), Electron shell + packaging, UI audit check.
- Lender (`lender/`), peer control (`peer/`), daemon + connector (`daemon/`, `shim/`),
  codes and squad actions (`app/`), backend wiring (`backend.ts`, `commands/`), doctor + CLI.
- Two-copy end-to-end tests (`test/e2e`), security red team (`test/security`), v0.3.0 parity
  inventory (`docs/port-parity.md`), hardening review, docs + CI.

Then: fix what the reviews and e2e find, delete `crates/` `src-tauri/` `Cargo.*` and the Rust sim
harness, run the built app twice, final report (verified / not verified / test with a friend).

## Commands

`npm run typecheck`, `npm test`, `npm run test:e2e`, `npm run build`, `npm start`.
Use `TOKENSHARE_HOME` and `T3CODE_HOME` to try things away from the real folders.
