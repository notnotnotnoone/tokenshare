# TokenShare v1.0.0 launch: research brief

Sourced 2026-12-28. Repo: `origin/master` at `3d27ec3`. Web sources fetched live; nothing from memory.

## 1. OAuth-token proxy tools

All four fit the test. Three copy or load an existing credential. claude-proxy obtains its own grant and copies nothing, so it fits only the "obtain" branch.

| Tool | Credential handling (README quote) | Where requests run |
|---|---|---|
| [ccproxypal](https://github.com/lngdao/ccproxypal) | "Automatically loads and refreshes Claude Code credentials from Keychain or `~/.claude/.credentials.json`" | Local proxy on the user's machine |
| [maxmux](https://github.com/gustavosbarreto/maxmux) | User pastes a `claude setup-token` token; "forwards to Anthropic injecting the real OAuth token" | Self-hosted gateway |
| [claude-proxy](https://github.com/maparham/claude-proxy) | "It never reads Claude Code's stored login." Runs its own OAuth grant | Self-hosted gateway |
| [cc-gateway](https://github.com/ibirapay/cc-gateway) | "Extract your OAuth credentials from macOS Keychain"; "the gateway manages token refresh internally" | Gateway host |

claude-proxy's README warns that Anthropic's Consumer Terms "forbid making an account available to anyone else."

## 2. Paid capacity marketplace (tokenshare.app, unrelated)

Marketing copy, not independently verified. The site's own text confirms all three traits:

- **Pays per session:** "$0.14 / session"; "Buyer pays per session."
- **Seller's machine relays on the seller's plan:** the FAQ says requests are "counted against the seller's own plan quota."
- **Fee and escrow:** "Escrow on every order"; "Token Share takes 5% on the seller side."

Do not use this site's name in category wording.

## 3. TokenShare v1.0.0 claims (origin/master)

**a. PARTLY TRUE, overstated.** Grep of `backend src electron` for oauth, credentials, keychain and refresh_token finds only an error regex (`backend/lender/outcome.ts:13`) and git-URL credential stripping (`backend/git/remote.ts:30`). Caveat: `backend/lender/extras.ts:65-90` reads the lender's `~/.claude.json` connector entries and copies their config into friends' sessions (line 135). Its comment says Claude Code "finds the saved sign-in by" that key. Say "never handles login tokens," not "no credentials."

**b. PARTLY TRUE, overstated for Claude.** Turns run on the lender's computer (`backend/lender/session.ts`). The Claude path runs `@agentclientprotocol/claude-agent-acp` (`backend/tools/types.ts:5`), an ACP adapter installed into TokenShare's own folder (`backend/tools/helper.ts:54`), not the Claude Code binary. OpenCode runs as its own CLI (`backend/lender/box.ts:84-87`).

**c. PARTLY TRUE.** Peer-to-peer over iroh with relay fallback is in code (`backend/net/iroh.ts:1`, `:124-127`). QUIC and hole punching are iroh's, not shown in this repo. "No server in the middle" is overstated: a relay carries traffic when a direct path fails, and the default relay is not identified here.

**d. VERIFIED, with caveats.** On by default when redeeming a code (`src/components/RedeemSheet.tsx:181`); the offer-accept path was not checked. Unticking works. Kept 30 days (`KEEP_DAYS = 30`, `backend/chats/store.ts:18`). Lender can view but not type (`ChatsSheet.tsx`: "Only for looking at, and for stopping one"), so the lender can stop a turn. Turning off deletes kept chats (`store.ts` header; removal around line 211).

**e. PARTLY TRUE.** The history schema (`backend/history/store.ts`, `pastTurn`) also holds model, token count, step count and a reason code. "Project" is a repo name from the remote URL (`backend/lender/outcome.ts:45-49`), not a path. No prompt, command, file or chat fields.

**f. PARTLY TRUE.** One Squad entry per tool, not one overall (README 0.8.0). "Never your own plan" is verified (`backend/domain/choice.ts:50`). It "sticks" only after the first message. Before that it tries up to five other people (`backend/shim/squad.ts`, `MAX_TRIES = 5`).

**g. VERIFIED.** README "Upgrading to 0.7.0"; `backend/git/borrower.ts:251-259` sends the pack over the channel. Both computers need 0.7.0 or later. Git-ignored files stay behind (README).

Unchecked: `package.json` version. The README calls 1.0.0 "0.8.0 with only fixes."

## 4. Show HN rules

- Title must begin "Show HN:" (showhn.html).
- Must be something people can try, "ideally without barriers such as signups or emails." If not ready, don't post (showhn.html).
- No landing pages, sign-up pages or fundraisers (showhn.html).
- Don't ask friends to upvote or comment (showhn.html; newsguidelines).
- No generated or AI-edited text in posts or comments (newsguidelines).
- Neither page states a title length limit; don't claim one.
