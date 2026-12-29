// Keeps a friend's session to their project: none of the lender's setup, accounts or logins, a
// fixed set of tools, and a check before every tool call.
import crossSpawn from "cross-spawn";
import { existsSync, promises as fs, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { withoutOutsideMentions } from "../guard/check";
import { NO_EXTRAS, type SessionExtras } from "./extras";
import type { Launch } from "../tools";
import type { LocalProvider } from "../types";

/** Everything a coding task needs. Anything that acts on the lender's own accounts or apps is left out. */
const TOOLS = [
  "Agent", "AskUserQuestion", "Bash", "Edit", "EnterPlanMode", "ExitPlanMode", "Glob", "Grep", "NotebookEdit", "Read",
  "TaskCreate", "TaskGet", "TaskList", "TaskOutput", "TaskStop", "TaskUpdate", "WebFetch", "WebSearch", "Write",
];

const RULES = `You are working on a friend's project through TokenShare, on a computer that belongs to someone else.

- The shared project is your current folder. Work only inside it. Everything else on this computer is private to its owner, and attempts to use it are blocked.
- Only changes to files inside the project folder are sent back to your friend. Anything written elsewhere, or cloned into another place, is lost to them.
- If they ask about a different project than the one in this folder, don't go looking for it. Tell them to open that project in T3 Code and ask there.
- No accounts are signed in here (GitHub, package registries and so on), so gh and publishing don't work.
- If the project has a CLAUDE.md or AGENTS.md, read it before you start.`;

const GIT_WORKS = `- Git works as usual here. This is your friend's repository, on their branch, with their name on commits. When your turn ends, your commits, branches and tags are added to their repository, and whatever you pushed is pushed for real from their computer with their own sign-in. So a push here only tells you it was queued: say it goes out when you finish, and that TokenShare will report if it is refused.
- Commit or push only when they ask. Finish any merge or rebase before you stop, because an unfinished one can't be sent back. Only the branch they are on and those on the remote are here; for another one that is only on their computer, ask them to check it out first.
- To open a pull request, push the branch and give them the link to do it on the website.`;

const GIT_SNAPSHOT = "- Only files are sent back, not commits, branches or pushes. If they want those, tell them to update TokenShare.";

/** Where the guard notes what it blocked. Outside every folder the friend's tool may use. */
export const blockedFile = (box: string) => join(box, "blocked.jsonl");

export const boxDir = (dataDir: string, sessionId: string) => join(dataDir, "boxes", sessionId);

function openCodeAuthPath(env: NodeJS.ProcessEnv): string {
  const dataHome = env.XDG_DATA_HOME?.trim() || join(env.HOME || env.USERPROFILE || homedir(), ".local", "share");
  return join(dataHome, "opencode", "auth.json");
}

function readOpenCodeAuth(env: NodeJS.ProcessEnv): string | null {
  try {
    const raw = readFileSync(openCodeAuthPath(env), "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && Object.keys(parsed).length > 0) return raw;
  } catch {
    // Missing or invalid auth.json: fall back to shared XDG_DATA_HOME for OAuth-only logins.
  }
  return null;
}
/** Names that carry a login. The tool's own are kept, or it couldn't sign in. */
const LOGIN = /TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_?KEY|ACCESS_KEY|PRIVATE_KEY|SSH_AUTH_SOCK|SSH_ASKPASS/i;
const TOOLS_OWN = /^(?:ANTHROPIC|CLAUDE|AWS|GOOGLE|VERTEX|CLOUD_ML|OPENCODE|OPENAI|OPENROUTER)_/i;

/**
 * OpenCode's folder rule covers its file tools but not its shell, which only takes wildcards. These
 * also refuse full paths into the project itself; the tool can always use short ones there.
 */
export function openCodeRules(windows = process.platform === "win32"): Record<string, unknown> {
  const drives = windows ? [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"].filter((drive) => existsSync(`${drive}:/`)) : [];
  const places = [
    ...drives.flatMap((drive) => [drive, drive.toLowerCase()].flatMap((one) => [`${one}:/`, `${one}:\\`, `/${one}/`])),
    ...(windows ? [] : ["/Users/", "/home/", "/etc/", "/var/", "/private/", "/Volumes/", "/tmp/"]),
    "~", "../",
  ];
  const starts = places.flatMap((place) => [" ", '"', "'", "=", "("].map((before) => `*${before}${place}*`));
  const names = ["$HOME", "${HOME", "USERPROFILE", "APPDATA", "HOMEPATH"].map((name) => `*${name}*`);
  const shell = Object.fromEntries([...starts, ...names, "* ..", "cd"].map((pattern) => [pattern, "deny"]));
  return { external_directory: "deny", skill: "deny", browser: "deny", bash: shell };
}

/** The environment a friend's tool runs in: no logins, and settings files of its own. */
export function boxEnv(env: NodeJS.ProcessEnv, box: string, kind: LocalProvider["kind"]): NodeJS.ProcessEnv {
  const kept = Object.entries(env).filter(([name]) => {
    if (/^(?:GIT_|GH_|GITHUB_|NPM_CONFIG_)/i.test(name)) return false;
    // A custom tool may need any of them, and only its owner knows which.
    return kind === "customAcp" || TOOLS_OWN.test(name) || !LOGIN.test(name);
  });
  const temp = join(box, "tmp");
  const own: NodeJS.ProcessEnv = {
    TEMP: temp,
    TMP: temp,
    TMPDIR: temp,
    // git, gh and npm keep logins in these, and git's system file names a program that hands them out.
    GIT_CONFIG_GLOBAL: join(box, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_SSH_COMMAND: "ssh -F none -o IdentitiesOnly=yes -o IdentityFile=none -o BatchMode=yes",
    GH_CONFIG_DIR: join(box, "gh"),
    NPM_CONFIG_USERCONFIG: join(box, "npmrc"),
  };
  if (kind === "claudeCode") {
    own.CLAUDE_CODE_TMPDIR = temp;
    own.ENABLE_CLAUDEAI_MCP_SERVERS = "false";
    own.CLAUDE_CODE_AUTO_CONNECT_IDE = "0";
    own.CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL = "1";
  }
  if (kind === "openCode") {
    own.OPENCODE_CONFIG_CONTENT = JSON.stringify({ permission: openCodeRules() });
    own.OPENCODE_DISABLE_CLAUDE_CODE = "1";
    // OpenCode hands its work to one background server, found through this folder. Without its own,
    // the session would run in the lender's server, with the lender's environment and permissions.
    own.XDG_STATE_HOME = join(box, "state");
    // Isolate config so friends don't inherit personal MCP servers, plugins or AGENTS.md (cuts startup
    // time by 10-30s and prevents leaking tools).
    own.XDG_CONFIG_HOME = join(box, "config");
    // When API-key auth lives in auth.json, give each session its own opencode.db so concurrent sessions
    // never hit SQLite "database is locked" on the lender's main DB or see OAuth tokens stored inside it.
    if (existsSync(join(box, "data", "opencode", "auth.json"))) {
      own.XDG_DATA_HOME = join(box, "data");
    }
  }
  // Windows treats Temp and TEMP as one name, and passing both leaves which one wins to chance.
  const names = new Set(Object.keys(own).map((name) => name.toUpperCase()));
  return { ...Object.fromEntries(kept.filter(([name]) => !names.has(name.toUpperCase()))), ...own };
}

export async function makeBox(box: string, friend = "", env: NodeJS.ProcessEnv = process.env): Promise<void> {
  await fs.mkdir(join(box, "tmp"), { recursive: true, mode: 0o700 });
  await fs.mkdir(join(box, "gh"), { recursive: true });
  const ocConfigDir = join(box, "config", "opencode");
  await fs.mkdir(ocConfigDir, { recursive: true, mode: 0o700 });
  // Preserve only provider `policies` from the lender's OpenCode config (no MCPs, plugins or skills).
  try {
    const configHome = env.XDG_CONFIG_HOME?.trim() || join(env.HOME || env.USERPROFILE || homedir(), ".config");
    const raw = await fs.readFile(join(configHome, "opencode", "opencode.json"), "utf8");
    const parsed = JSON.parse(raw) as { policies?: unknown };
    if (Array.isArray(parsed?.policies)) {
      await fs.writeFile(join(ocConfigDir, "opencode.json"), JSON.stringify({ policies: parsed.policies }));
    }
  } catch {
    // Missing or unreadable config: keep isolated defaults.
  }
  // Copy API-key auth.json into an isolated XDG_DATA_HOME when present so each session gets a fresh opencode.db.
  const auth = readOpenCodeAuth(env);
  if (auth) {
    const ocDataDir = join(box, "data", "opencode");
    await fs.mkdir(ocDataDir, { recursive: true, mode: 0o700 });
    await fs.writeFile(join(ocDataDir, "auth.json"), auth, { mode: 0o600 });
  }
  await fs.writeFile(join(box, "gitconfig"), `[credential]\n\thelper =\n[user]\n\tname = "${friend.replace(/[\\"\p{Cc}]/gu, " ").trim() || "TokenShare"}"\n\temail = friend@tokenshare.local\n`);
  await fs.writeFile(join(box, "npmrc"), "");
}

export async function removeBox(box: string, onLocked?: (box: string) => Promise<void>): Promise<void> {
  try {
    await fs.rm(box, { recursive: true, force: true, maxRetries: 2, retryDelay: 150 });
  } catch (error) {
    if (!onLocked) throw error;
    await onLocked(box).catch(() => {});
    await fs.rm(box, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  }
}

/** Stops the background server OpenCode started for one session, which outlives the tool itself. */
export async function stopOwnServer(launch: Launch, box: string, env: NodeJS.ProcessEnv): Promise<void> {
  if (!existsSync(join(box, "state", "opencode", "service.json"))) return;
  const acpIndex = launch.args.lastIndexOf("acp");
  if (acpIndex < 0) return;
  const before = launch.args.slice(0, acpIndex);
  await new Promise<void>((resolve, reject) => {
    const child = crossSpawn(launch.program, [...before, "service", "stop"], { env, cwd: box, windowsHide: true, stdio: "ignore" });
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // Already gone.
      }
      reject(new Error("timed out stopping OpenCode server"));
    }, 10_000);
    timer.unref?.();
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/**
 * Lists and removes what a crash left behind. Only for startup, when no session is running.
 * Snapshots existing folders first so a newly created session box is never touched.
 */
export async function listOldBoxes(dataDir: string): Promise<string[]> {
  const root = join(dataDir, "boxes");
  const entries = await fs.readdir(root).catch(() => [] as string[]);
  return entries.map((name) => join(root, name));
}

export async function clearBoxes(dataDir: string, paths?: string[], onLocked?: (box: string) => Promise<void>): Promise<void> {
  const targets = paths ?? (await listOldBoxes(dataDir));
  for (const box of targets) {
    try {
      await fs.rm(box, { recursive: true, force: true, maxRetries: 1, retryDelay: 100 });
    } catch {
      if (onLocked) await onLocked(box).catch(() => {});
      await fs.rm(box, { recursive: true, force: true, maxRetries: 2, retryDelay: 150 }).catch(() => {});
    }
  }
}

export interface Guard {
  /** Node, and the script it runs. */
  node: string;
  script: string;
}

export const guardWorks = (guard: Guard | null): guard is Guard => !!guard && existsSync(guard.node) && existsSync(guard.script);

/** What Claude's connector is told when a friend opens a thread in `root`. */
export function claudeMeta(guard: Guard, root: string, box: string, extras: SessionExtras = NO_EXTRAS, gitWorks = true): Record<string, unknown> {
  const rules = [RULES, gitWorks ? GIT_WORKS : GIT_SNAPSHOT];
  if (extras.names.length) rules.push(`- The owner lets you use: ${extras.names.join(", ")}.`);
  return {
    systemPrompt: { append: rules.join("\n") },
    claudeCode: {
      // What each call to the model used, so a turn that is cut off can still be charged (see meter.ts).
      emitRawSDKMessages: [{ type: "assistant" }, { type: "stream_event" }],
      options: {
        // Neither the lender's own setup nor hooks that came with the friend's project.
        settingSources: [],
        strictMcpConfig: true,
        mcpServers: extras.servers,
        disallowedTools: extras.deny,
        plugins: extras.plugins.map((path) => ({ type: "local", path })),
        skills: extras.plugins.length ? "all" : [],
        tools: [...TOOLS, ...(extras.plugins.length ? ["Skill"] : []), ...(extras.allow.length ? ["ToolSearch"] : [])],
        settings: {
          autoMemoryEnabled: false,
          disableBundledSkills: true,
          hooks: {
            PreToolUse: [
              {
                hooks: [
                  {
                    type: "command",
                    command: guard.node,
                    args: [guard.script, root, join(box, "tmp"), ...extras.plugins, ...extras.allow.map((tool) => `--allow=${tool}`), `--record=${blockedFile(box)}`],
                    timeout: 30,
                  },
                ],
              },
            ],
          },
        },
      },
    },
  };
}

/** Claude Code's own commands that only concern the thread. The rest change or show the lender's setup. */
const COMMANDS = new Set(["compact", "context", "goal", "init", "recap", "security-review"]);

type Json = Record<string, unknown>;
const objectOf = (value: unknown): Json | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : null;

/**
 * Rewrites what a friend typed so it can't reach past the guard: commands and `@` files skip its checks.
 * Returns whether it named a file outside the project.
 */
export function guardPrompt(params: unknown, root: string, shared: readonly string[] = []): boolean {
  const parts = objectOf(params)?.prompt;
  if (!Array.isArray(parts)) return false;
  let outside = false;
  const inside = (text: string) => {
    const safe = withoutOutsideMentions(text, root);
    if (safe !== text) outside = true;
    return safe;
  };
  const plain = (text: string) => {
    const command = /^\s*\/([^\s/]+)(?=\s|$)/.exec(text)?.[1];
    const safe = inside(text);
    return command === undefined || COMMANDS.has(command) || shared.includes(command) ? safe : `(Typed as a message. Commands like this aren't available on a shared plan.) ${safe}`;
  };
  for (const each of parts) {
    const part = objectOf(each);
    if (!part) continue;
    if (typeof part.text === "string") part.text = plain(part.text);
    if (typeof part.uri === "string") part.uri = inside(part.uri);
    const resource = objectOf(part.resource);
    if (!resource) continue;
    if (typeof resource.blob === "string" && !/^(?:image\/|application\/pdf)/i.test(String(resource.mimeType ?? ""))) {
      // The connector turns text sent this way back into text, so read it here first.
      resource.text = Buffer.from(resource.blob, "base64").toString("utf8");
      delete resource.blob;
    }
    if (typeof resource.text === "string") resource.text = inside(resource.text);
    if (typeof resource.uri === "string") resource.uri = inside(resource.uri);
  }
  return outside;
}

/** Offers the friend only the commands that will work. */
export function hideCommands(message: unknown, shared: readonly string[] = []): void {
  const update = objectOf(objectOf(objectOf(message)?.params)?.update);
  if (update?.sessionUpdate !== "available_commands_update" || !Array.isArray(update.availableCommands)) return;
  update.availableCommands = update.availableCommands.filter((one) => {
    const name = String(objectOf(one)?.name);
    return COMMANDS.has(name) || shared.includes(name);
  });
}
