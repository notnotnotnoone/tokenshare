# Status: TypeScript + Electron rewrite (0.4.2)

`master` is what's released. v0.4.2 is the latest release on GitHub.

In 0.4.2 squads became the people you share with, instead of a pool (`docs/squads-redesign.md`), and
everyone in a squad sees how much the others have left. Tested on Windows with sample data and two
local copies. Not tried between two real computers or in a real T3 Code. Everyone in a squad has to
update together.

## Going into 0.4.3

Fixed on the `release/0.4.3` branch, not released yet. Put these in the release notes.

- Borrowed tools work in T3 Code on Windows again. T3 Code refused them because TokenShare's entries
  started a `.cmd` file. Opening 0.4.3 corrects existing entries.

## Next

1. Try 0.4.2 between two real computers, ideally one Windows and one Mac.
2. Check that an installed 0.4.1 updates itself to 0.4.2. 0.4.0 and older install it by hand.
3. The low-priority review findings left over are in the local audit notes.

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
- The connector is a wrapper script that runs the app's binary as Node. T3 Code refuses `.cmd` files, so
  on Windows its entries run the binary directly, with the same arguments and environment.

## Checked on Windows

Typecheck, unit tests, two-copy end-to-end tests (friend codes, limits, sync, restart, squad shares),
the packaged app twice side by side (share, redeem, T3 setup, connector prompt, squad, reopen,
revoke), sessions opening in real Claude Code and OpenCode, and a copy of a real v0.3.0 state
loading unchanged.

macOS is only built and tested by CI. Two different computers on different networks: not tried.

## Commands

`npm run typecheck`, `npm test`, `npm run test:e2e`, `npm run build`, `npm start`, `npm run dist`.
Use `TOKENSHARE_HOME` and `T3CODE_HOME` to try things away from the real folders. Run tests from a
`C:\` (capital) working directory: Vitest fails to start from `c:\`.
