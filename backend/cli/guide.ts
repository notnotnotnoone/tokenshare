// The guide `tokenshare guide` prints, written for a coding agent working on someone's computer.
import { VERSION } from "../doctor/version";

export const GUIDE = `# Setting up TokenShare with an agent

This is for a coding agent working on someone's computer, at their request. It explains how TokenShare fits together, what "working" means, and which decisions belong to the user. How you get there is up to you.

## The goal

The user wants one or both of these:

- **Use a friend's plan.** The friend's Claude Code or OpenCode shows up as a provider in T3 Code.
- **Share their own plan.** Friends can run prompts on this computer, through the tools the user is signed in to.

Ask which one if you don't know. They need different things.

## What stays with the user

- **Installing programs.** Ask first, then use the official source or package manager.
- **The 380 MB Claude Code add-on, running in the background and starting with the computer.** Ask first.
- **Signing in.** Open the sign-in for them, then test again. Never ask for a password or token.
- **Codes.** \`TS-\` and \`SQ-\` codes give access to someone's plan. The user enters them in the TokenShare window. Don't ask for one in chat, and don't write one to a file.
- **Creating codes, setting limits and switching sharing on.** These exist only in the window.
- **Security prompts.** The app isn't code-signed, so Windows SmartScreen or macOS Gatekeeper will ask about it. Tell the user why and let them decide. Don't turn those checks off, remove the quarantine flag or add antivirus exceptions.

Before someone shares, make sure they know this: a friend's prompts run on their computer, on their plan. TokenShare keeps Claude to a copy of the friend's project and blocks files and commands that name anything outside it, but this is a guard and not a sandbox: a script the friend's tool runs could still open their files. They should only share with people they trust.

## Installing TokenShare

Once TokenShare has opened once, its command is written to \`~/.tokenshare/bin/tokenshare\` (\`tokenshare.cmd\` on Windows).

If it isn't there, TokenShare is not installed, has never been opened, or is older than 0.4.0. To install it:

1. If an older TokenShare is installed, have them quit it and uninstall it. Then read this release: \`https://api.github.com/repos/notnotnotnoone/tokenshare/releases/tags/v${VERSION}\`.
2. Pick the file for this computer: the \`.exe\` on Windows, or the \`.dmg\` on a Mac with Apple Silicon. On an Intel Mac or Linux, build from source as the README describes.
3. Download it from the \`browser_download_url\` in that answer, and nowhere else.
4. Compare its SHA-256 with the \`digest\` of the same file in that answer. If they differ or there is no digest, stop and tell the user.
5. Tell the user what you are about to run and that it isn't signed. After they agree, run the installer on Windows, or have them drag the app into **Applications** on macOS.
6. Have them open TokenShare once.

TokenShare 0.4.0 and newer include the \`tokenshare\` command. If it is missing, the app is older than that: use the setup screen in the window instead.

## The command

\`tokenshare\` isn't on PATH. Run it by its full path. In PowerShell, put \`&\` before a quoted path.

\`TOKENSHARE_HOME\` moves TokenShare's data folder (default \`~/.tokenshare\`), and \`T3CODE_HOME\` moves T3 Code's folder (default \`~/.t3\`). The command accepts \`--data-dir <folder>\`, \`--port <port>\` and \`--daemon-url <url>\` to override those for one run.

| Command | What it does | What it changes |
| --- | --- | --- |
| \`tokenshare doctor --json [--goal borrow\\|share\\|both]\` | Checks everything the goal needs | Nothing |
| \`tokenshare doctor --json --test --goal share\` | Also starts each of the user's tools and opens an empty session | Saves the test results |
| \`tokenshare doctor --json --test --grant <id>\` | Checks one borrowed tool, then opens a real session on it the way T3 Code does | Nothing here; the friend's app may briefly show a session. Sends no prompt, so it uses none of the plan |
| \`tokenshare setup --goal <goal>\` | Tests the user's tools and corrects T3 Code | Test results, and TokenShare's own entries in T3 Code |
| \`tokenshare setup --goal share --install-claude-addon\` | Also downloads the Claude Code add-on | \`~/.tokenshare/tools\` |
| \`tokenshare setup --goal share --keep-running on --start-with-computer on\` | Also sets how it runs in the background | TokenShare's settings and the startup entry |
| \`tokenshare repair-t3 [--grant <id>]\` | Adds or corrects borrowed tools in T3 Code | TokenShare's own entries, after a backup |

No test sends a prompt, so none of them use up anyone's plan. The exit code is 0 when all is well, 1 when a check fails and 2 when the command itself couldn't run.

Each check in the JSON has a \`status\`:

- \`ok\`
- \`warn\`: works, but could be better.
- \`fail\`: needs fixing on this computer.
- \`friend\`: only the friend can fix it. \`messageForFriend\`, when there is one, is ready to send.
- \`unknown\`: couldn't be checked, usually because TokenShare isn't open.

\`evidence\` holds the raw facts. \`fix\` is a suggestion, and \`fix.askFirst\` marks the ones that need the user's yes. If the evidence points somewhere else, follow the evidence.

## How the pieces connect

\`\`\`
T3 Code ── starts ──> tokenshare-connector ── 127.0.0.1:4242 ──> TokenShare app
                                                                 │ encrypted, peer to peer (Iroh)
                                                                 ▼
                       friend's tool (ACP) <── starts ── friend's TokenShare app
\`\`\`

- **In T3 Code**, a borrowed tool is an entry under \`providerInstances\` in \`settings.json\`, with the driver \`acpRegistry\`. Its command is the full path of \`tokenshare-connector\` with \`--grant <id>\`. On Windows, where T3 Code refuses \`.cmd\` files, it is the app's own binary with \`dist-app/shim.cjs\` as the first argument and \`ELECTRON_RUN_AS_NODE=1\` under the entry's \`environment\`. T3 Code picks up changes without a restart. What's left on borrowed plans comes from an \`http\` entry under \`usageLimitSources\`.
- **The settings file** is \`~/.t3/userdata/settings.json\`, or under \`$T3CODE_HOME\` if that is set. \`repair-t3\` leaves a copy next to it, ending in \`.tokenshare.bak\`.
- **The app has to be open on both computers.** Its local port also has to be free. If another program holds it, TokenShare keeps trying and takes it once it's free.
- **Projects travel through git.** The project has to be a git repository with at least one commit. From 0.7.0 on both computers it goes straight from one to the other, so it needs no remote. If either is older, it needs an \`origin\` remote that both people can push to; without one, a session still opens, but the friend's computer can't see the files. Commits, branches and pushes made there are added to the user's repository when the turn ends, and pushed with the user's own sign-in.
- **Sharing Claude Code** needs Node.js 22 or newer and the add-on. OpenCode needs neither.

TokenShare's own files are in \`~/.tokenshare\`:

| File | What it is |
| --- | --- |
| \`logs/tokenshare.log\` | What the app did and what failed. Codes and API keys are hidden. Each borrowed turn has its own \`session\` and \`turn\`: start, tool calls, end and cost. \`Plan reading\` lines say how a plan moved and whose turns it was charged to. |
| \`logs/connector.log\` | The borrower's side: what T3 Code asked for, how long it took and what failed. |
| \`state.json\` | Saved codes, squads and settings. **It contains secrets.** The app overwrites it while open, so never edit it then. |
| \`identity.key\` | This computer's identity. Codes already sent stop working if it is lost. Never delete, print or copy it. |
| \`local.key\` | Lets the command talk to the app. Don't print it. |

## When the checks pass but it still fails

- Read the end of the log, then T3 Code's own logs (\`evidence.logs\` in the \`t3-code\` check).
- Run \`tokenshare-connector --grant <id> --daemon-url http://127.0.0.1:<port>\` by hand (add \`.cmd\` on Windows) and send it an ACP \`initialize\` request on stdin. Its error is what T3 Code sees.
- To move TokenShare off a port that another program needs, quit it, change \`daemonPort\` in \`state.json\`, open it again and run \`repair-t3\`.
- Read the source: <https://github.com/notnotnotnoone/tokenshare>. \`docs/SPEC.md\` describes the design, and \`backend/doctor/\` has every check.

## Done

- **To use a friend's plan:** \`doctor --goal borrow\` passes. Once the user has entered a code, \`doctor --test --grant <id>\` also opens a session.
- **To share:** \`doctor --test --goal share\` passes, with at least one tool that opened a session.

Then tell the user what you changed and what is left for them. That is usually entering a friend's invite or code, or pressing **Invite a friend**.
`;
