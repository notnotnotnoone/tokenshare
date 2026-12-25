# Status: TypeScript + Electron rewrite (0.4.0)

Branch `rewrite/typescript`, from `master` (= v0.3.0). `master` is left alone. The published copy of
this branch is `release/v0.4.0`: the same commits without the internal audit notes.

## Next

1. Try 0.4.0 between two real computers, ideally one Windows and one Mac.
2. Decide on the in-app update button. It was written for 0.3.0 but never shipped or ported (commit
   `c6a35cf` on `t3/t3-opus-5-6-visibility`, Tauri). Adding it before friends install 0.4.0 saves
   them a second manual install.
3. Bring `master` up to date: its front page still describes 0.3.0, though its download link now
   gives 0.4.0. Needs the owner's OK.
4. The low-priority review findings left over are in the local audit notes.

v0.4.0 is the latest release on GitHub. v0.3.0 has no auto-updater, so nothing installs by itself.

## Layout

`backend/` (no Electron imports), `electron/` (shell), `src/` (React UI), `scripts/build.mjs`,
`test/e2e` (two isolated copies of the real backend).

## Decisions

- `@number0/iroh` 2.0.0 proven across two processes, in Node and in Electron 45 (relay and direct).
- State keeps the Rust JSON shapes. First load copies it to `state.v030.json`. Unreadable state is
  set aside and reported, never wiped.
- New protocol ids `tokenshare/*/2`, so v0.3.0 codes stop working.
- Peers are identified by their connection key, never by what a message claims.
- Squad member records are signed. Gossip only accepts a friend's records about their own lending.
- The local daemon requires a key header and rejects browser origins.
- A safety floor refuses use when the lender's remaining plan is unknown.
- The connector T3 Code runs is a wrapper script that runs the app's binary as Node.

## Checked on Windows

Typecheck, unit tests, two-copy end-to-end tests (friend codes, limits, sync, restart, squad pool),
the packaged app twice side by side (share, redeem, T3 setup, connector prompt, squad, reopen,
revoke), sessions opening in real Claude Code and OpenCode, and a copy of a real v0.3.0 state
loading unchanged.

macOS is only built and tested by CI. Two different computers on different networks: not tried.

## Commands

`npm run typecheck`, `npm test`, `npm run test:e2e`, `npm run build`, `npm start`, `npm run dist`.
Use `TOKENSHARE_HOME` and `T3CODE_HOME` to try things away from the real folders. Run tests from a
`C:\` (capital) working directory: Vitest fails to start from `c:\`.
