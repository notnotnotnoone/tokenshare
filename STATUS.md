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

- [x] Preserve work, merge swarm UI fixes, shared types, storage, logging, network layer.
- [ ] Wave 1 (running): grants, codes, squads, ledger/quotas, plan readings, Git sync, T3 settings,
      ACP, tool discovery, Electron shell, UI audit check.
- [ ] Wave 2: peer node, lender, borrower codes and squads, local daemon, connector (shim).
- [ ] Wave 3: doctor, CLI, commands (`backend/backend.ts` is a stub), two-copy end-to-end test.
- [ ] Wave 4: security review and fixes, delete `crates/` `src-tauri/` `Cargo.*` and the Rust sim
      harness, docs, CI, final report.

## Commands

`npm run typecheck`, `npm test`, `npm run test:e2e`, `npm run build`, `npm start`.
Use `TOKENSHARE_HOME` and `T3CODE_HOME` to try things away from the real folders.
