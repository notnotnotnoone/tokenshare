# Status: TypeScript + Electron rewrite (0.4.0)

Branch `rewrite/typescript`, from `master` (= v0.3.0). `master` is left alone. The published copy of
this branch is `release/v0.4.0`: the same commits without the internal audit notes.

## Next

1. Fix what the two final reviews (security, parity) report.
2. Delete `crates/`, `src-tauri/`, `Cargo.*`, `scripts/installer.mjs`, `quickstart.*`,
   `docs/PLAN.md` and `docs/port-brief.md`.
3. Push `release/v0.4.0`, run `gh workflow run macos.yml --ref release/v0.4.0` until Windows and
   macOS are green.
4. `gh release create v0.4.0 --target release/v0.4.0 --prerelease` (the build runs on publish and
   attaches the installers). Pre-release until it has been tried between two real computers.

v0.3.0 has no auto-updater, so a release installs nothing on anyone's computer by itself.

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
