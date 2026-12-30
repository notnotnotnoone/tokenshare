# Status: TypeScript + Electron rewrite (1.0.4)

`master` is what's released. v1.0.4 fixes the OpenCode usage chart and refreshes OpenCode Go limits directly.

## In 1.0.4

- **OpenCode usage chart works:** OpenCode Go limits are now fetched directly from its usage endpoint when T3 Code's cached snapshot is stale, using the same saved OpenCode key T3 Code uses. Readings no longer sit unchecked for hours while calls are recorded.
- **History across reading gaps:** Rises between plan readings are attributed to the friends whose recorded turns spent the money, even when the plan was not checked for a while. When past recorded spend still has no usable plan-point history, the chart shows the recorded dollar spending per person instead of `No data` / `Unknown 100%`. The 5-hour/weekly percentage view returns once recent plan readings cover the history.

## In 1.0.3

- **Remove dead/offline squad members:** Added a signed, self-healing `removed` map on squads (`backend/domain/squad.ts`, `remove_squad_member`, and a **Remove** button for offline squad members in `PersonSheet`). Removals propagate across peers without changing `MemberRecord` signatures (staying compatible with 1.0.2), and if a real friend reconnects later with a newer signed record they automatically rejoin.
- **OpenCode `database is locked` fix:** When API-key credentials live in `auth.json` (like `opencode-go`), each borrowed OpenCode session now gets its own isolated `XDG_DATA_HOME` with a copy of `auth.json` and a fresh tiny `opencode.db` instead of sharing the lender's main database. Eliminates `SQLiteError: database is locked` and stops exposing personal OAuth tokens stored inside `opencode.db`. OAuth-only installs without `auth.json` keep the existing shared `XDG_DATA_HOME` fallback.

## In 1.0.2

Fixes and logging from three reliability bug hunts across the backend, networking, sync, UI, and Electron shell.

- **Logging everywhere:** Added structured, redacted, rotated client logging (`logs/client.log` via `src/lib/log.ts`, `ErrorBoundary`, Electron `console-message` forwarding, IPC timings/errors) plus backend logging across commands, daemon, quota probing/charging, own-cost scanning, history loading, and peer failure suppression counts.
- **OpenCode isolation & usage fallback:** Isolated OpenCode borrowed sessions with their own `XDG_CONFIG_HOME` (keeping `policies` only and `XDG_DATA_HOME` for login) so personal MCP servers, plugins, and `AGENTS.md` are never inherited; fell back to dollar usage when T3 Code's OpenCode limit snapshot is stale instead of showing `"Unknown"` / `0%`; stopped scanning Claude Code's own cost on OpenCode readings; cleared old boxes in the background and stopped lingering processes holding locked box/copy folders (`EBUSY` on Windows).
- **Usage bar & chart:** Fixed `UsageStore` redraw fingerprints (per-person totals and row spans), unit/limit switches, reload loop caps, and 24-hour `#live` cap reconciliation; fixed `UsageTile` mixed-unit sorting, `Promise.allSettled` partial failure handling, display thresholds, and stacked bar clamping; fixed `UsageChart` 2D-fallback infinite loop, `COMPLETION_STATUS_KHR === null` polling loop, member identity checks, and `setPointerCapture` / empty-scene guards; paused dashboard polling while hidden in the tray; moved `App.tsx` sheet hooks above early returns and fixed stale offer-accept toast reads.
- **Lending, sync, shim & git reliability:** Fixed `#syncBefore` lock release on failed `#takeCopy()`, `#syncAfter` `sentAny` ordering and direct-sync error reporting, `session/prompt` replies bypassing `syncAfterPrompt` during `#syncWait`, superseded `#opening` subfolder mixups, `SquadFront` `output.destroy()` close hang and `#waiting` leaks, FIFO `#syncQueue` ordering, `DirectLink` close safety, `Meter` per-call fallback and reloaded-thread `#ahead` math, `locked(bare, ...)` git serialization, `addAll()` retry, SHA-256 null OID/`--object-format`, `stopProcessesIn()` path guards, and fewer git spawns per sync.
- **T3 Code, quotas, history, chats, tools & Electron:** Queued `cleanupUsageSourceIfIdle()` with `connectDirectT3()` so leaving a squad cannot wipe live T3 providers; fixed `t3Direct` marking on failed usage source upsert, `leaveSquad` ordering and clock, `createGrant`/`revokeGrant`/`redeemFriend` rollbacks, `QuotaReader` future-timestamp rejection (no longer forced into `quotaReadings`), per-provider `#dirtyReadings` flushing on save/close, `IrohChannel` close/handshake timeout cleanup, idempotent relay `fail()`, concurrent chat turn tracking and atomic `#trim()`, raw streamed terminal output buffering, `FALLBACK_HELPER_VERSION` verification and lock heartbeat, POSIX detached `openSession()` and `killTree()` guards, CLI/doctor secret/BOM/error-attribution fixes, and Electron startup-vs-quit/shutdown/update-error guards.

**Still open (not fixed in 1.0.2):**
- OpenCode SQLite `database is locked` errors on the shared 1.7 GB `opencode.db` (`OPENCODE_DB` also moves login credentials).
- Slow provider starts when the PC is CPU-saturated (isolating OpenCode config removes personal MCP startup overhead, but overall CPU-bound spawn latency remains).
- Occasional `session/set_config_option` `"Internal error"` retries right after `session/new` on concurrent borrowed Claude Code sessions (passed straight through from Claude Agent ACP).

In 0.4.2 squads became the people you share with, instead of a pool (`docs/squads-redesign.md`), and
everyone in a squad sees how much the others have left. Tested on Windows with sample data and two
local copies. Not tried between two real computers or in a real T3 Code. Everyone in a squad has to
update together.

## In 1.0.1

Fixes only, from the first real session between two computers.

- **Turns end when they end.** Claude's add-on 0.120 answers a prompt as soon as it has read it, unless it is asked for
  version 1 of the protocol. TokenShare took that for the end, so cost, live status and sending changes back all broke.
  It now always asks for version 1, and an add-on that can't speak it is never switched to.
- **Fair splitting.** `backend/quota/mine.ts` adds up what the lender spent from Claude Code's own token counts. Each
  rise is split by cost between everyone, for the share and for the chart. The current week's history is split again once.
- **"Can't read your plan" is rare, and isn't "used up".** The check gets a minute instead of 20 seconds, is tried again
  after a minute, and a reading counts for an hour while there is plenty left. A friend sees what they really used.
- **OpenCode's 5-hour limit** can be shared from an older T3 Code snapshot while that window is still running.
- **Chart:** opens flat and on the 5-hour limit, with a switch to the weekly one.

Checked on Windows: all tests, a copy of real history before and after, and the real add-on answering T3 Code's own
greeting. Not tried: a whole real session between two computers on this version.

## In 1.0.0

Fixes only, from a bug hunt through the whole app.

- **Privacy:** a share can't pass itself off as another person's entry in T3 Code, which could have sent that person's
  chats to someone else. An offer's "Share my chats" box follows the last choice instead of switching sharing back on.
- **Lending:** quitting ends friends' sessions first, so their last turn is charged and its changes are sent. Windows
  network paths are refused without being looked at. A usage figure that dips a little and comes back isn't charged twice.
- **Squad:** stopping the first message stops it, instead of moving on to the next person. The newest files always go
  with the first message.
- **Syncing:** waits for another program's git lock, checks that Git LFS files are whole, brings over changes that only
  touch the executable bit, and keeps a result it couldn't apply at `refs/tokenshare-kept/`.
- **Setup:** `repair-t3 --grant` leaves the other borrowed tools alone. Doctor and setup deal with old entries. Repair
  keeps a usage source the user switched off. If Windows refuses to start an update, TokenShare opens again.
- **History:** a turn that began after a reading isn't blamed for it, and a new week's points aren't split by last week's use.
- **Room:** one chat can't grow past 100 MB by changing the same step, and a full ledger still takes friends' records.
- A tool that takes too long to answer is stopped along with whatever it started.

## In 0.8.0

Release 4 of `docs/plans/1.0.md`, the last feature before 1.0.0. Only the borrower has to update.

- One "Squad" entry in T3 Code for each tool people in your squads share with you, like "Squad's Claude Code".
  Each new chat goes to whoever is online with the most left for you.
- The chat stays with that person, also when it is opened again later. It says who has it.
- If the first message is refused or can't get there, the next person gets it. Once someone may have started
  on it, it is never sent to anyone else.
- When nobody can take it, it stops and says why for each person. It never uses your own plan.
- The board shows who gets the next chat and who got the last one.
- The usage chart's bottom row shows each share as a bar under the words, so its end no longer cuts through a name.

"Most left" is a rough comparison: `backend/domain/choice.ts` has the rates. Not done: moving a running chat to
someone else.

Checked on Windows: all tests, three copies over the real connection (picking, moving on, a restart, everyone
off), and sample data in light and dark at both window sizes. Not tried: two real computers, a Mac, a real T3 Code,
real Claude Code and OpenCode behind the entry, or a friend on an older version.

## In 0.7.0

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

1. Use 1.0.1 between two real computers for a few days, ideally one Windows and one Mac.
2. Check that an installed 0.6.0, 0.7.0 or 0.8.0 updates itself. 0.4.0 and older install it by hand.
3. The low-priority review findings left over are in the local audit notes.

## Layout

`backend/` (no Electron imports), `electron/` (shell), `src/` (React UI), `scripts/build.mjs`,
`test/e2e` (two or three isolated copies of the real backend).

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
