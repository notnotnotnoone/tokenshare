// Finds programs on PATH and in the usual install places, and reads the PATH a login shell has.
import { statSync } from "node:fs";
import { extname, join } from "node:path";
import { resolveOptions } from "./runner";
import { MIN_NODE_MAJOR, type Launch, type ToolEnvOptions } from "./types";

const WINDOWS_EXTENSIONS = ["exe", "cmd", "bat", "com"];

/** Case-insensitive environment lookup, as Windows has. */
export function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  if (env[name] !== undefined) return env[name];
  const lower = name.toLowerCase();
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === lower) return env[key];
  }
  return undefined;
}

function setEnv(env: NodeJS.ProcessEnv, name: string, value: string): void {
  const lower = name.toLowerCase();
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === lower) {
      env[key] = value;
      return;
    }
  }
  env[name] = value;
}

export function splitPath(value: string | undefined, platform: NodeJS.Platform): string[] {
  if (!value) return [];
  const delimiter = platform === "win32" ? ";" : ":";
  return value
    .split(delimiter)
    .map((entry) => (platform === "win32" ? entry.trim().replace(/^"(.*)"$/, "$1") : entry))
    .filter((entry) => entry.length > 0);
}

/** A copy of `env` whose PATH starts with `folder`, so npm uses the same Node that was found. */
export function pathWithFolder(
  env: NodeJS.ProcessEnv,
  folder: string,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  const next = { ...env };
  const delimiter = platform === "win32" ? ";" : ":";
  const current = envValue(next, "PATH");
  setEnv(next, "PATH", current ? `${folder}${delimiter}${current}` : folder);
  return next;
}

/** The PATH in the output of `env`, after anything the shell's profile printed. */
export function pathLine(envOutput: string): string | null {
  const lines = envOutput.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].startsWith("PATH=")) return lines[i].slice("PATH=".length);
  }
  return null;
}

/** Where tools are usually installed, for when PATH doesn't say. */
export function usualFolders(options: ToolEnvOptions = {}): string[] {
  const { home, env, platform } = resolveOptions(options);
  const folders: string[] = [];
  if (home) {
    folders.push(join(home, ".local", "bin"));
    folders.push(join(home, ".claude", "local"));
    folders.push(join(home, ".opencode", "bin"));
    folders.push(join(home, ".bun", "bin"));
  }
  if (platform === "win32") {
    const appData = envValue(env, "APPDATA");
    if (appData) folders.push(join(appData, "npm"));
    const programFiles = envValue(env, "ProgramFiles");
    if (programFiles) {
      folders.push(join(programFiles, "nodejs"));
      folders.push(join(programFiles, "Git", "cmd"));
    }
    const localAppData = envValue(env, "LOCALAPPDATA");
    if (localAppData) folders.push(join(localAppData, "pnpm"));
    if (home) {
      folders.push(join(home, "scoop", "shims"));
      folders.push(join(home, ".volta", "bin"));
    }
  } else {
    folders.push("/opt/homebrew/bin");
    folders.push("/usr/local/bin");
  }
  return folders;
}

function isRunnable(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    const stat = statSync(filePath);
    if (!stat.isFile()) return false;
    if (platform === "win32") return true;
    return (stat.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

/**
 * Resolves a command path on Windows. A pasted `.ps1` path (what PowerShell's Get-Command shows)
 * uses its `.cmd` sibling when one exists; npm installs ship both, and only `.cmd` starts directly.
 */
function withExtension(filePath: string, platform: NodeJS.Platform): string | null {
  const runnable = (p: string) => (isRunnable(p, platform) ? p : null);
  if (platform !== "win32") return runnable(filePath);
  const extension = extname(filePath).replace(/^\./, "").toLowerCase();
  if (WINDOWS_EXTENSIONS.includes(extension)) return runnable(filePath);
  if (extension === "ps1") {
    const base = filePath.slice(0, -(extension.length + 1));
    for (const known of WINDOWS_EXTENSIONS) {
      const found = runnable(`${base}.${known}`);
      if (found) return found;
    }
    // Nothing beside it: keep the script so findTool can start it through PowerShell.
    return runnable(filePath);
  }
  // A file with no extension here is the Unix half of an npm install and won't start.
  for (const known of WINDOWS_EXTENSIONS) {
    const found = runnable(`${filePath}.${known}`);
    if (found) return found;
  }
  return null;
}

/** Finds a program by name or path. */
export function findProgram(name: string, options: ToolEnvOptions = {}): string | null {
  const { home, env, platform } = resolveOptions(options);
  if (!name.trim()) return null;
  const explicit =
    name.includes("/") || (platform === "win32" && (name.includes("\\") || /^[A-Za-z]:/.test(name)));
  if (explicit) return withExtension(name, platform);
  const envOptions = { home, env, platform };
  const folders = [...splitPath(envValue(env, "PATH"), platform), ...usualFolders(envOptions)];
  for (const folder of folders) {
    const found = withExtension(join(folder, name), platform);
    if (found) return found;
  }
  return null;
}

/**
 * Apps opened from Finder or at login get a bare PATH, so tools installed through Homebrew or nvm,
 * and the `node` their scripts ask for, would not be found. Updates `env.PATH` and returns it.
 */
export async function adoptShellPath(options: ToolEnvOptions = {}): Promise<NodeJS.ProcessEnv> {
  const s = resolveOptions(options);
  let fromShell: string | null = null;
  if (s.platform !== "win32") {
    const shell = envValue(s.env, "SHELL") || "/bin/sh";
    const ask = async (program: string): Promise<string | null> => {
      try {
        const out = await s.runner(program, ["-ilc", "/usr/bin/env"], {
          env: s.env,
          timeoutMs: s.timeouts.shellMs,
        });
        return out.timedOut ? null : pathLine(out.stdout);
      } catch {
        return null;
      }
    };
    fromShell = await ask(shell);
    // A shell that can't take -ilc (or is missing) still has a profile in /bin/sh.
    if (fromShell === null && shell !== "/bin/sh") fromShell = await ask("/bin/sh");
  }
  const folders: string[] = [];
  const seen = new Set<string>();
  const baseOptions = { home: s.home, env: s.env, platform: s.platform };
  for (const folder of [
    ...splitPath(fromShell ?? undefined, s.platform),
    ...splitPath(envValue(s.env, "PATH"), s.platform),
    ...usualFolders(baseOptions),
  ]) {
    if (!folder || seen.has(folder)) continue;
    seen.add(folder);
    folders.push(folder);
  }
  setEnv(s.env, "PATH", folders.join(s.platform === "win32" ? ";" : ":"));
  return s.env;
}

/** The first line a program prints for `--version`, if it exits cleanly. */
export async function versionOf(program: string, options: ToolEnvOptions = {}): Promise<string | null> {
  const s = resolveOptions(options);
  try {
    const out = await s.runner(program, ["--version"], {
      env: s.env,
      timeoutMs: s.timeouts.versionMs,
    });
    if (out.timedOut || out.code !== 0) return null;
    const first = out.stdout.split(/\r?\n/)[0]?.trim() ?? "";
    const clipped = clip(first);
    return clipped.length > 0 ? clipped : null;
  } catch {
    return null;
  }
}

export function clip(line: string): string {
  return Array.from(line).slice(0, 200).join("");
}

export function nodeIsNewEnough(version: string): boolean {
  const major = version.replace(/^v+/, "").split(".")[0];
  if (!/^\d+$/.test(major ?? "")) return false;
  const value = Number(major);
  return value <= 0xffffffff && value >= MIN_NODE_MAJOR;
}

/** Wraps a `.ps1` script in PowerShell on Windows, since Windows cannot start it directly. */
export function runnableLaunch(
  program: string,
  args: string[],
  options: ToolEnvOptions = {},
): Launch | null {
  const { platform } = resolveOptions(options);
  if (platform !== "win32" || !program.toLowerCase().endsWith(".ps1")) {
    return { program, args };
  }
  const shell = findProgram("pwsh", options) ?? findProgram("powershell", options);
  if (!shell) return null;
  return {
    program: shell,
    args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", program, ...args],
  };
}
