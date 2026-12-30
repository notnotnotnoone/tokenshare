// Decides whether something a friend's Claude wants to do stays inside their project copy.
//
// File tools are checked exactly, links included. A shell command can only be read, not contained:
// this stops Claude wandering off, but a program it runs could still open any file this user can.
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

export interface GuardedCall {
  tool: string;
  input: Record<string, unknown>;
  cwd: string;
  /** Folders the call may use. The first is the project copy. */
  roots: readonly string[];
  /** Connector tools the lender chose to share. */
  allow?: readonly string[];
  windows?: boolean;
  home?: string;
}

/** Git Bash writes `C:\a` as `/c/a`. */
const native = (path: string, windows: boolean) =>
  windows ? path.replace(/^\/([a-z])(?=\/|$)/i, "$1:/").replace(/^([a-z]:)$/i, "$1/") : path;

/** The path with every link on the way resolved. What doesn't exist yet hangs off what does. */
function real(path: string): string {
  let at = resolve(path);
  const rest: string[] = [];
  for (;;) {
    try {
      return join(realpathSync.native(at), ...rest);
    } catch {
      const parent = dirname(at);
      if (parent === at) return resolve(path);
      rest.unshift(basename(at));
      at = parent;
    }
  }
}

const NETWORK_FOLDER = /^[\\/]{2}/;

function within(path: string, roots: readonly string[], windows: boolean): boolean {
  // Refused unseen: looking for it would already sign in to that computer with this user's name.
  if (windows && NETWORK_FOLDER.test(path) && !roots.some((root) => NETWORK_FOLDER.test(root))) return false;
  const plain = (one: string) => {
    const slashed = real(one).replace(/\\/g, "/").replace(/\/+$/, "");
    return windows || process.platform === "darwin" ? slashed.toLowerCase() : slashed;
  };
  const at = plain(path);
  return roots.some((root) => at === plain(root) || at.startsWith(`${plain(root)}/`));
}

/** Programs live here, and naming one is not reading somebody's files. */
const PROGRAMS = /^(?:\/(?:dev\/(?:null|stdin|stdout|stderr|tty|fd\/\d+)|usr\/|bin\/|opt\/homebrew\/)|[a-z]:[\\/]+Program Files(?: \(x86\))?[\\/])/i;
const HOME = /^(?:~(?=[\\/]|$)|\$\{?HOME\}?|\$\{?USERPROFILE\}?|%USERPROFILE%|\$env:USERPROFILE)/i;
/** Other names for places outside the project. */
const PLACES = /^(?:\$\{?(?:APPDATA|LOCALAPPDATA|PROGRAMDATA|SYSTEMDRIVE|OLDPWD|CLAUDE_CONFIG_DIR|HOMEPATH|HOMEDRIVE)\b|%(?:APPDATA|LOCALAPPDATA|PROGRAMDATA|SYSTEMDRIVE|HOMEPATH|HOMEDRIVE)%|\$env:(?:APPDATA|LOCALAPPDATA|PROGRAMDATA|HOME)|~[a-z+-])/i;
/** On Windows only these are places. `/api/users` is far more often a web address than a folder. */
const POSIX_PLACES = /^\/(?:Users|home|root|etc|var|tmp|private|Volumes|mnt|media|srv|proc|cygdrive)(?:\/|$)/;

const START = String.raw`(?:^|(?<=[\s"'\`=(<>|;&,:\[{]))`;
const REST = String.raw`[^\s"'\`;|&<>(){},]*`;
const ABSOLUTE = new RegExp(
  `${START}(?:[a-z]:(?=[\\\\/]|$|[\\s"'])|~|\\$\\{?[a-z_]+\\}?(?::[a-z]+)?|%[a-z]+%|/|\\\\\\\\)${REST}`,
  "gi",
);
const CLIMBS = new RegExp(`${START}(?:[^\\s"'\`;|&<>(){},$~%=]*[\\\\/])?\\.\\.(?=[\\\\/\\s"'\`;|&)]|$)${REST}`, "g");

/** `/` alone is a division sign as often as a folder, so it only counts for commands that take folders. */
const WHOLE_DISK =
  /(?:^|[;&|(\n"'])\s*(?:sudo\s+)?(?:cat|cd|chmod|chown|cp|du|fd|find|grep|ls|mv|pushd|rg|rm|rsync|tar|tree)\b[^;&|\n]*\s["']?\/["']?(?=[\s;&|)"']|$)/;

/** Text being written into a file is not a path being used, except where it names one in full. */
function withoutHeredocs(command: string): string {
  return command.replace(/<<-?\s*(["']?)([A-Za-z_]\w*)\1([^\n]*)\n[\s\S]*?\n\s*\2(?=\s|$)/g, "$3\n");
}

/** The first place outside the project that a command names, or null. */
export function outsidePath(command: string, call: Omit<GuardedCall, "tool" | "input">): string | null {
  const windows = call.windows ?? process.platform === "win32";
  const home = call.home ?? homedir();
  const allowed = (path: string) => within(path, call.roots, windows);

  if (WHOLE_DISK.test(command)) return "/";
  for (const found of command.matchAll(ABSOLUTE)) {
    let match = found[0];
    // Quotes and backslashes keep a path with spaces together.
    const quote = command[found.index - 1];
    const after = command.slice(found.index);
    if (quote === '"' || quote === "'") match = after.split(quote, 1)[0];
    else if (match.endsWith("\\")) match = (/^(?:\\ |[^\s"'`;|&<>])*/.exec(after)?.[0] ?? match).replace(/\\ /g, " ");
    if (PLACES.test(match)) return match;
    if (HOME.test(match)) {
      if (!allowed(join(home, match.replace(HOME, "")))) return match;
      continue;
    }
    if (/^[$%~]/.test(match)) continue;
    // `//` starts a comment or the end of an address, and `//c` is how Git Bash writes a switch.
    if (match.startsWith("//") || (PROGRAMS.test(match) && !match.includes(".."))) continue;
    if (match.startsWith("\\\\")) {
      if (/^\\\\[\w.?-]+\\/.test(match)) return match;
      continue;
    }
    const drive = /^[a-z]:/i.test(match) || (windows && /^\/[a-z](?:\/|$)/i.test(match));
    if (!drive && !POSIX_PLACES.test(match)) continue;
    if (!allowed(native(match, windows))) return match;
  }

  // `cd src && cat ../a` stays inside, so follow the folder as the command moves.
  let at = call.cwd;
  for (const step of withoutHeredocs(command).split(/&&|\|\||[;\n|]/)) {
    const moved = /^\s*\(?\s*(?:cd|pushd)(?:\s+(?:--\s+)?(?:"([^"]*)"|'([^']*)'|([^\s)]+)))?\s*\)?\s*$/.exec(step);
    if (moved) {
      const to = moved[1] ?? moved[2] ?? moved[3];
      if (to === undefined || to === "-") return "cd";
      if (/^[$%]/.test(to)) continue;
      const next = native(to, windows);
      at = isAbsolute(next) ? next : resolve(at, HOME.test(next) ? home : next);
      if (!allowed(at)) return to;
      continue;
    }
    for (const [match] of step.matchAll(CLIMBS)) {
      if (!allowed(resolve(at, native(match, windows)))) return match;
    }
  }
  return null;
}

const PATHS: Record<string, string[]> = {
  Read: ["file_path"],
  Edit: ["file_path"],
  MultiEdit: ["file_path"],
  Write: ["file_path"],
  NotebookEdit: ["notebook_path"],
  Glob: ["path", "pattern"],
  Grep: ["path"],
};

/** Tools that touch no files here themselves. What an agent or workflow does is checked call by call. */
const HARMLESS = new Set([
  "Agent", "Task", "AskUserQuestion", "EnterPlanMode", "ExitPlanMode", "TaskCreate", "TaskGet", "TaskList",
  "TaskOutput", "TaskStop", "TaskUpdate", "TodoWrite", "WebFetch", "WebSearch", "ToolSearch", "Skill",
]);

/** What kind of call was refused, for the lender's record. Never what was in it. */
export function kindOf(tool: string): "file" | "command" | "mention" | "tool" {
  if (tool === "Bash" || tool === "Monitor") return "command";
  if (tool === "Agent" || tool === "Task") return "mention";
  return Object.hasOwn(PATHS, tool) ? "file" : "tool";
}

/** Why a call may not go ahead, or null if it may. Anything unknown is refused. */
export function refusal(call: GuardedCall): string | null {
  const { tool, input, cwd, roots } = call;
  const windows = call.windows ?? process.platform === "win32";
  const outside = (what: string) =>
    `Blocked by TokenShare: ${what} is outside the shared project. You are working on a friend's project and can only use ` +
    `files inside ${roots[0]}. Don't look for another way around this. If the person wants work on a different project, ` +
    "tell them to open that project in T3 Code and ask there.";
  if ((tool === "Agent" || tool === "Task") && typeof input.prompt === "string") {
    const { prompt } = input;
    if (withoutOutsideMentions(prompt, roots[0], { windows, home: call.home }) !== prompt) return outside("a file that prompt attaches with @");
  }
  if (HARMLESS.has(tool) || call.allow?.includes(tool)) return null;
  if (tool === "Bash" || tool === "Monitor") {
    if (typeof input.command !== "string") return "Blocked by TokenShare: that command couldn't be read.";
    const found = outsidePath(input.command, call);
    return found === null ? null : outside(`"${found}"`);
  }
  const keys = PATHS[tool];
  if (!keys) return `Blocked by TokenShare: ${tool} isn't available on a shared plan.`;
  for (const key of keys) {
    const value = input[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== "string") return "Blocked by TokenShare: that path couldn't be read.";
    let path = value;
    let from = cwd;
    if (tool === "Glob" && key === "pattern") {
      // Only the part before the first wildcard is a place. Climbing after one could go anywhere.
      if (/[*?[{].*\.\./s.test(path)) return outside(`"${value}"`);
      path = path.replace(/[*?[{].*$/s, "");
      if (typeof input.path === "string") from = resolve(cwd, native(input.path, windows));
    }
    path = native(path, windows);
    if (HOME.test(path)) path = join(call.home ?? homedir(), path.replace(HOME, ""));
    if (!within(isAbsolute(path) ? path : resolve(from, path), roots, windows)) return outside(`"${value}"`);
  }
  return null;
}

/**
 * Claude Code attaches a file a prompt names with `@`, without a tool call the guard could check.
 * This takes the `@` off whatever exists outside the project, and leaves the rest as it was typed.
 */
export function withoutOutsideMentions(text: string, root: string, options: { windows?: boolean; home?: string } = {}): string {
  const windows = options.windows ?? process.platform === "win32";
  const home = options.home ?? homedir();
  const reaches = (named: string) => {
    const path = native(named, windows);
    const full = HOME.test(path) ? join(home, path.replace(HOME, "")) : isAbsolute(path) ? path : resolve(root, path);
    // A network folder is refused unseen, as looking for it would already contact that computer.
    if (NETWORK_FOLDER.test(path)) return true;
    return !within(full, [root], windows) && existsSync(full);
  };
  return text.replace(/@(?=(["'`]?)([^\r\n]*))/g, (at: string, quote: string, rest: string) => {
    const end = quote ? rest.indexOf(quote) : rest.search(/\s/);
    const named = (end < 0 ? rest : rest.slice(0, end)).slice(0, 1000);
    if (/^[\w-]*$/.test(named)) return at;
    // `@/lib/x` is how many projects write their own imports, so its first slash alone isn't the disk.
    const alias = /^\/./.test(named);
    // Where Claude Code thinks the name ends isn't known here, so every place it could end is tried.
    // The folders above the project are part of its own full path, so those don't count.
    const slashed = (path: string) => native(path, windows).replaceAll("\\", "/").toLowerCase();
    const own = slashed(named).startsWith(`${slashed(root)}/`) ? root.length : 1;
    const ends = [...named.matchAll(/[^\w-]/g)].flatMap(({ index }) => [index, index + 1]);
    return [...new Set([...ends, named.length])].some((length) => length >= (alias ? Math.max(own, 2) : own) && reaches(named.slice(0, length))) ? "(at) " : at;
  });
}
