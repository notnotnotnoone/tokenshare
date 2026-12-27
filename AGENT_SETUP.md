# Setting up TokenShare with an agent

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
- **Codes.** `TS-` and `SQ-` codes give access to someone's plan. The user enters them in the TokenShare window. Don't ask for one in chat, and don't write one to a file.
- **Creating codes, setting limits and switching sharing on.** These exist only in the window.
- **Security prompts.** The app isn't code-signed. Windows SmartScreen will warn about the installer, and macOS Gatekeeper will ask about the ad-hoc-signed `.dmg` app. Tell the user why and let them decide. Don't turn those checks off, remove the quarantine flag or add antivirus exceptions.

Before someone shares, make sure they know this: a friend's prompts run on their computer, on their plan. TokenShare keeps Claude to a copy of the friend's project and blocks files and commands that name anything outside it, but this is a guard and not a sandbox: a script the friend's tool runs could still open their files. They should only share with people they trust.

## Installing TokenShare

TokenShare 0.4.0 runs on **Windows x64** and **Apple Silicon macOS** only. There is no Linux or Intel Mac installer. The app itself is TypeScript + Electron; it needs no Rust, and the `tokenshare` command runs through the app's own binary, not a separate Node install.

Once TokenShare 0.4.0 has opened once, it writes its command and connector into the data folder:

| System | Command |
| --- | --- |
| Windows | `%USERPROFILE%\.tokenshare\bin\tokenshare.cmd` (connector: `tokenshare-connector.cmd` in the same folder) |
| macOS | `~/.tokenshare/bin/tokenshare` (connector: `tokenshare-connector` in the same folder) |

If that file exists, skip installing. If the folder is missing, the app hasn't been opened yet.

Otherwise:

1. If TokenShare 0.3.0 or older is installed, have them quit it and uninstall it. Then read the latest release: `https://api.github.com/repos/notnotnotnoone/tokenshare/releases/latest`.
2. Pick the file for this computer: `TokenShare-<version>-setup.exe` on Windows x64, or `TokenShare-<version>-arm64.dmg` on a Mac with Apple Silicon. On an Intel Mac or Linux, tell the user there is no supported build.
3. Download it from the `browser_download_url` in that answer, and nowhere else.
4. Compare its SHA-256 with the `digest` of the same file in that answer. If they differ or there is no digest, stop and tell the user.
5. Tell the user what you are about to run and that the installer isn't code-signed. After they agree, run the installer on Windows, or have them drag the app into **Applications** on macOS and open it from there. On macOS they must click **Open Anyway** in **System Settings → Privacy & Security** the first time; it is ad-hoc signed, not notarized.
6. Have them open TokenShare once.

### Updating

From 0.4.1 the window shows **Update to …** when a new release is out, and Settings has **Check for updates**. Ask the user to click it; updating closes TokenShare and stops friends' sessions, so it is theirs to decide. On Windows it installs and reopens. On macOS it only opens the release page, so follow the steps above with the new `.dmg`. 0.4.0 and older have no update button: install the new version over them with those steps, after the user quits TokenShare.

### Upgrading from 0.3.0

- The app's protocol changed to `tokenshare/*/2`. **v0.3.0 `TS-` and `SQ-` codes stop working in 0.4.0, and both friends must upgrade to 0.4.0.** After both have upgraded, the user makes new codes in the window and the friend enters them. Old borrowed providers left in T3 Code can be removed and replaced.
- Saved data is read from the existing `~/.tokenshare/state.json` and upgraded in place. The untouched pre-upgrade file is copied to `~/.tokenshare/state.v030.json`; keep it. If the user needs to go back to 0.3.0, copy `state.v030.json` over `state.json` with TokenShare closed.
- An old typed-in "100% left" becomes unknown, so a safety floor refuses to lend until there is a real plan reading or the user enters a percentage again.
- If `state.json` is unreadable, TokenShare keeps a copy as `state.unreadable-<timestamp>.json` and starts fresh; never delete that copy.

v0.3.0's `tokenshare` command sat next to the old Tauri app and speaks the old versions. Use the path in `~/.tokenshare/bin` from 0.4.0. Versions 0.2.0 and older have no `tokenshare` command; with one of those, open the app.

## The command

`tokenshare` isn't on `PATH`. Run it by its full path. In PowerShell, put `&` before a quoted path, for example:

```powershell
& "$env:USERPROFILE\.tokenshare\bin\tokenshare.cmd" doctor --json
```

On macOS: `~/.tokenshare/bin/tokenshare doctor --json`.

| Command | What it does | What it changes |
| --- | --- | --- |
| `tokenshare doctor --json [--goal borrow\|share\|both]` | Checks everything the goal needs | Nothing |
| `tokenshare doctor --json --test --goal share` | Also starts each of the user's tools and opens an empty session | Saves the test results |
| `tokenshare doctor --json --test --grant <id>` | Checks one borrowed tool, then opens a session on it the way T3 Code does | Nothing here; the friend's app may briefly show a session. Sends no prompt, so it uses none of the plan |
| `tokenshare setup --goal <goal> [--json]` | Tests the user's tools and corrects T3 Code | Test results, and TokenShare's own entries in T3 Code |
| `tokenshare setup --goal share --install-claude-addon` | Also downloads the Claude Code add-on | `~/.tokenshare/tools/claude/<version>` |
| `tokenshare setup --goal share --keep-running on --start-with-computer on` | Also sets how it runs in the background (needs TokenShare open) | TokenShare's settings and the startup entry |
| `tokenshare repair-t3 [--grant <id>] [--json]` | Adds or corrects borrowed tools in T3 Code | TokenShare's own entries, after a backup |
| `tokenshare guide` | Prints this guidance from inside the app | Nothing |
| `tokenshare --help` / `--version` | Print help or version | Nothing |

Global options: `--data-dir <DIR>` (default `~/.tokenshare`, or `$TOKENSHARE_HOME`), `--port <PORT>`, `--daemon-url http://127.0.0.1:<port>`. `T3CODE_HOME` moves T3 Code's folder (default `~/.t3`).

No test sends a prompt, so none of them use up anyone's plan. The exit code is 0 when all is well, 1 when a check fails and 2 when the command itself couldn't run.

While TokenShare is open, commands that change state ask the running app through its local daemon (`POST /local`, authenticated with `~/.tokenshare/local.key`), so they never overwrite each other's saved state. While it is closed, `setup` and `repair-t3` take the data folder's lock and edit the saved state themselves. If the app is open but its local port doesn't answer, nothing is changed and the command says so. `askFriend`-style checks and opening a borrowed session need the app open.

Each check in the JSON has a `status`:

- `ok`
- `warn`: works, but could be better.
- `fail`: needs fixing on this computer.
- `friend`: only the friend can fix it. `messageForFriend`, when there is one, is ready to send.
- `unknown`: couldn't be checked, usually because TokenShare isn't open.

`evidence` holds the raw facts. `fix` is a suggestion, and `fix.askFirst` marks the ones that need the user's yes. If the evidence points somewhere else, follow the evidence.

## How the pieces connect

```text
T3 Code ── starts ──> tokenshare-connector ── 127.0.0.1:4242 ──> TokenShare app
 (ACP stdio)          (runs app binary                              │ encrypted, peer to peer (Iroh)
                       as Node, dist-app/shim.cjs)                   ▼
                                         friend's tool (ACP) <── starts ── friend's TokenShare app
```

- **In T3 Code**, a borrowed tool is an entry under `providerInstances` in `settings.json`, with the driver `acpRegistry`. Its command is the full path of `~/.tokenshare/bin/tokenshare-connector` with `--grant <id>`, plus `--daemon-url http://127.0.0.1:<port>` when TokenShare isn't on port 4242. On Windows, where T3 Code refuses `.cmd` files, it is the app's own binary with `dist-app/shim.cjs` as the first argument and `ELECTRON_RUN_AS_NODE=1` under the entry's `environment`. A tool shared by someone in a squad uses one `ts-from-...` id per person and tool, and `squad-tool-...` is the "Squad" entry that picks one of them for each new chat. T3 Code picks up changes without a restart. What's left on borrowed plans comes from an `http` entry under `usageLimitSources`, pointing at `http://127.0.0.1:<port>/quotas`.
- **The connector** is a launcher script the app writes. It runs the installed app binary with `ELECTRON_RUN_AS_NODE=1` on the app's own `dist-app/shim.cjs`, reads `local.key`, opens a WebSocket to the local daemon, and carries ACP JSON-RPC and git sync between T3 Code and the running app. The app must be installed and open.
- **The settings file** is `~/.t3/userdata/settings.json`, or under `$T3CODE_HOME` if that is set. `repair-t3` keeps the first pre-TokenShare backup next to it as `settings.json.tokenshare.bak` and only edits entries whose ids start with `ts-`.
- **The app has to be open on both computers.** Its local port `4242` also has to be free. If another program holds it, TokenShare keeps trying every five seconds and takes it once it's free; the board and `doctor` say when it can't. Change `daemonPort` in `state.json` (with the app closed), reopen, then run `repair-t3` to move it.
- **Projects travel through git.** The project needs an `origin` remote that both people can push to. Without one, a session still opens, but the friend's computer can't see the files; the chat says so. Uncommitted changes are included, but the user's branch and staging area only change when the tool made commits. Those, with any branches and tags, are added to the user's repository after the turn, and pushes are made from the user's own computer with their own sign-in. If a branch changed in the meantime, the commits go on `tokenshare/<branch>`. Conflicts are left as the user has them; the friend's version is saved as a patch in the project's `.git` folder.
- **Sharing Claude Code** needs Node.js 22 or newer (with npm) and the 380 MB add-on, kept under `~/.tokenshare/tools/claude/<version>/`; the app updates it at startup and once a day. OpenCode needs neither.
- **Local tools** are found on `PATH` and in usual install folders (including npm's `.cmd` shims on Windows). Only tools that passed a test (started, opened an empty session, sent no prompt) can be shared. A custom ACP command can be added under Settings.

TokenShare's own files are in `~/.tokenshare` (or the `TOKENSHARE_HOME` folder):

| File | What it is |
| --- | --- |
| `logs/tokenshare.log` | What the app did and what failed. Codes and API keys are redacted. |
| `state.json` | Saved codes, squads, settings and ledger, schema 3. **It contains secrets.** The app overwrites it while open, so never edit it then. |
| `state.v030.json`, `state.v041.json` | Untouched copies of `state.json` from before 0.4.0 and 0.4.2, made on first upgrade. Keep them. |
| `state.unreadable-<timestamp>.json` | A saved state that couldn't be parsed, kept aside instead of being wiped. |
| `identity.key` | This computer's network identity. Codes already sent stop working if it is lost. Never delete, print or copy it. |
| `local.key` | Lets the connector and command talk to the running app (`x-tokenshare-key` header). Don't print it. |
| `bin/` | Generated `tokenshare` and `tokenshare-connector` launchers (`.cmd` on Windows). |
| `tools/claude/<version>/` | Downloaded Claude Code ACP add-on versions. |
| `worktrees/<session-id>/` | Throwaway project copies used while friends run turns on this computer. |
| `repos/<hash>.git/` | Cached bare clones of shared projects used to make those copies; safe to keep, unused ones are swept after 30 days. |

On Windows the app/folder lock is a named pipe; on macOS it is `app.sock` in the data folder (or in the temp folder when the path is too long). Never delete either while TokenShare is running.

## When the checks pass but it still fails

- Read the end of `~/.tokenshare/logs/tokenshare.log`, then T3 Code's own logs (`evidence.logs` in the `t3-code` check).
- Run `tokenshare doctor --json --test --grant <id>` for one borrowed tool. It opens a real session through the connector and reports what T3 Code would see.
- Run the connector by hand with `--grant <id> --daemon-url http://127.0.0.1:<port>` and send it an ACP `initialize` request on stdin (one JSON object per line). Its error is what T3 Code sees. Use `tokenshare-connector` on macOS and `tokenshare-connector.cmd` on Windows.
- If the app opens but T3 Code can't reach it, check `state.json`'s `daemonPort` is free (`lsof -nP -iTCP:<port> -sTCP:LISTEN` on macOS, `Get-NetTCPConnection -LocalPort <port> -State Listen` in PowerShell on Windows). On Windows also check `netsh interface ipv4 show excludedportrange protocol=tcp`.
- If a borrowed tool won't open and the error mentions the friend, send the user the `messageForFriend` from `doctor --grant <id>`. If it mentions "This code came from a different version of TokenShare", both computers need 0.4.0 and a new code.
- If macOS says TokenShare can't be opened or the app path looks like `/Volumes/...` or `AppTranslocation`, quit it, move it to **Applications**, open it from there, allow it once in **Privacy & Security**, then run `repair-t3`.
- If a command changes failed because TokenShare is open on a different build or its port doesn't answer, quit it from the tray and reopen the installed app. Nothing is changed while it's unreachable.
- Read the source: <https://github.com/notnotnotnoone/tokenshare>. `docs/SPEC.md` describes the design, and `backend/doctor/checks.ts` has every check.

## Done

- **To use a friend's plan:** `doctor --goal borrow` passes. Once the user has entered a code, `doctor --test --grant <id>` also opens a session.
- **To share:** `doctor --test --goal share` passes, with at least one tool that opened a session.
- **After upgrading from 0.3.0:** both computers are on 0.4.0 and the user has replaced old codes with new ones.

Then tell the user what you changed and what is left for them. That is usually entering a friend's invite or code, replacing old codes after an upgrade, or pressing **Invite a friend**.
