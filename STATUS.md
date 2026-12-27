# Status: TypeScript + Electron rewrite (0.6.0)

`master` is what's released. v0.6.0 is the latest release on GitHub.

In 0.4.2 squads became the people you share with, instead of a pool (`docs/squads-redesign.md`), and
everyone in a squad sees how much the others have left. Tested on Windows with sample data and two
local copies. Not tried between two real computers or in a real T3 Code. Everyone in a squad has to
update together.

## Next: 0.7.0 (on `feat/direct-projects`, not released)

Release 3 of `docs/plans/1.0.md`. Projects go straight between the two computers, so they need no shared
repo. Both people have to update for it; with 0.4.3 to 0.6.0 on the other side the git remote is still used.

- Only what the other computer doesn't have is sent, also in a later session.
- A project on its way for more than 8 seconds says in the chat how far it is.
- The most one send may be is 4 GB, and the lender needs free disk space for it.
- Checked on Windows: all tests, two copies over the real connection with a project that has no remote, a
  real repository, a partial clone, and a real 0.6.0 copy both ways round. Not tried: two real computers, a
  Mac or a real T3 Code.
- Not done: folders that aren't git projects, and projects without a first commit.

## In 0.6.0

Release 2 of `docs/plans/1.0.md`. Both people have to update for the new parts; 0.4.3 and 0.5.0 keep
working with it.

- Friends' chats: messages, steps, commands, changes, pictures and cost, live and for 30 days.
- A notice and a choice for the friend first. No choice, or an older version, means nothing is shared.
- Stop a friend's turn, from the board, the chat or a warning.
- Warnings for unusual turns, each saying why.
- Your own turns on friends' tools, with what happened on the connection.
- Ask for more, and desktop notifications.
- Pictures an agent makes during a turn show in the friend's T3 Code before the turn ends. Before, the
  file wasn't on their computer yet, so nothing showed.

Chats are kept 30 days (`KEEP_DAYS` in `backend/chats/store.ts`). For existing friends sharing is off
until they have answered the notice, and turning it off deletes what was kept.

Checked on Windows: all tests, sample data in light and dark at both window sizes, two real windows on
separate data folders (enter a code, watch, picture, stop, own turns, ask and answer, notification
click, sharing off), and against a real 0.5.0 copy both ways round. Not tried: two real computers, a
Mac, a real T3 Code, real Claude Code pictures and diffs, a notification seen on screen, touch, a
screen reader or the packaged app.

## In 0.5.0

Release 1 of `docs/plans/1.0.md`. Only the lender has to update.

- Every friend's turn is kept: who, project name, tool, when, how long, cost, and how it ended.
- Failed and stopped turns are added up apart as wasted, each with a plain reason.
- "Where did it go?" splits the 5-hour and weekly limits by person.
- A usage chart from a year down to 2 minutes, with a small one on the board, in 3D or 2D.
- Settings has light, dark or the same as the computer.
- What friends may still use shows on your limits in their colors, with a warning before you use into it.
- Each limit says whether it will last until it resets.
- Blocked tries to leave the shared project are counted.

Checked on Windows: all tests, sample data in light and dark at both window sizes, and the real app
lending to a second local copy. Not tried: two real computers, a Mac, a real T3 Code, touch, a screen
reader or the packaged app.

## In 0.4.3

- Borrowed tools work in T3 Code on Windows again. T3 Code refused them because TokenShare's entries
  started a `.cmd` file. Opening 0.4.3 corrects existing entries.
- Git works on a borrowed tool: commits, branches and pushes land in the borrower's own repository,
  under their name and sign-in. Both computers need 0.4.3.
- A friend's session is kept to their project, without the lender's accounts, setup or connectors.
- Skills and 21st.dev can be shared per group and per friend.
- Claude turns that are stopped or cut off are charged for what they used. Before, a killed turn cost
  nothing. Prices used for estimates are up to date.
- Much more detailed logs of sessions, usage and syncing.

## Next

1. Try 0.6.0 between two real computers, ideally one Windows and one Mac.
2. Check that an installed 0.5.0 updates itself to 0.6.0. 0.4.0 and older install it by hand.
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
