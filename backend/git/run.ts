// Runs git for project sync: it never waits for a password, never follows the caller's GIT_DIR,
// and takes its helpers down with it when it is stopped.
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, openSync, promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Log } from "../log";
import { redact } from "../redact";
import { errorText, sleep } from "../util";

export interface SyncOptions {
  env?: NodeJS.ProcessEnv;
  log?: Log;
  /** The most time one git command may take. */
  timeoutMs?: number;
  /** For tests only: accept a remote that is a folder, or a server on this computer. */
  allowLocalRemotes?: boolean;
}

/** `blocksTurn` means: don't send the prompt, or the friend's quota is spent on work that gets lost. */
export class SyncError extends Error {
  constructor(
    message: string,
    readonly blocksTurn = true,
    cause?: unknown,
  ) {
    super(message, { cause });
    this.name = "SyncError";
  }
}

export class GitError extends Error {
  constructor(
    readonly stderr: string,
    readonly why: "failed" | "timeout" | "stopped" | "tooBig" | "missing",
    command: string,
  ) {
    super(`git ${command} ${why}: ${redact(lastLine(stderr))}`);
    this.name = "GitError";
  }
}

export interface RunOptions {
  extraEnv?: Record<string, string>;
  input?: Uint8Array | string;
  /** Read as its input, and written with its output, for packs too big to hold. */
  fromFile?: string;
  toFile?: string;
  timeoutMs?: number;
}

export interface Git {
  (args: string[], more?: RunOptions): Promise<Buffer>;
  /** The output as text, without its final newline. Spaces are kept: they can be part of a path. */
  line(args: string[], more?: RunOptions): Promise<string>;
}

export const config = (settings: string[]) => settings.flatMap((setting) => ["-c", setting]);

export const NETWORK = config(["http.lowSpeedLimit=1000", "http.lowSpeedTime=120", "credential.interactive=false"]);

/** Git with `prefix` in front of every command. */
export function gitAt(prefix: string[], options: SyncOptions, signal?: AbortSignal): Git {
  const run = (args: string[], more: RunOptions = {}) => runGit([...prefix, ...args], options, more, signal);
  return Object.assign(run, {
    line: async (args: string[], more?: RunOptions) => (await run(args, more)).toString("utf8").replace(/\r?\n$/, ""),
  });
}

const REDIRECTS =
  /^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|COMMON_DIR|NAMESPACE|PREFIX|QUARANTINE_PATH|ATTR_SOURCE|EXTERNAL_DIFF|DIFF_OPTS|(GLOB|NOGLOB|ICASE|LITERAL)_PATHSPECS|TRACE\w*)$/i;

function environment(base: NodeJS.ProcessEnv, extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(base).filter(([key]) => !REDIRECTS.test(key)));
  Object.assign(env, {
    GIT_TERMINAL_PROMPT: "0",
    GCM_INTERACTIVE: "never",
    GIT_ASKPASS: "",
    SSH_ASKPASS: "",
    SSH_ASKPASS_REQUIRE: "never",
    GIT_OPTIONAL_LOCKS: "0",
    LC_ALL: "C",
    NoDefaultCurrentDirectoryInExePath: "1",
  });
  // Apps started from the Dock don't see Homebrew's git, git-lfs or credential helpers.
  if (process.platform === "darwin") env.PATH = `${env.PATH ?? "/usr/bin:/bin"}:/opt/homebrew/bin:/usr/local/bin`;
  return Object.assign(env, extra);
}

function killTree(child: ChildProcess): void {
  if (child.pid === undefined) return;
  if (process.platform === "win32") {
    const taskkill = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
    spawn(taskkill, ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true, stdio: "ignore" }).on("error", () =>
      child.kill(),
    );
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

function runGit(args: string[], options: SyncOptions, more: RunOptions, signal?: AbortSignal): Promise<Buffer> {
  const command = args.find((arg, i) => !arg.startsWith("-") && args[i - 1] !== "-c" && args[i - 1] !== "-C") ?? "";
  const limit = more.timeoutMs ?? options.timeoutMs ?? 10 * 60_000;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new GitError("", "stopped", command));
    const files: number[] = [];
    let child: ChildProcess;
    try {
      const file = (path: string | undefined, flags: string) => {
        if (path === undefined) return "pipe" as const;
        files.push(openSync(path, flags));
        return files.at(-1)!;
      };
      child = spawn("git", args, {
        cwd: tmpdir(),
        env: environment(options.env ?? process.env, more.extraEnv ?? {}),
        windowsHide: true,
        detached: process.platform !== "win32",
        stdio: [file(more.fromFile, "r"), file(more.toFile, "w"), "pipe"],
      });
    } finally {
      for (const file of files) closeSync(file);
    }
    const out: Buffer[] = [];
    let size = 0;
    let stderr = "";
    let stopped: GitError["why"] | null = null;
    let settled = false;
    let grace: NodeJS.Timeout | undefined;
    const stop = (why: GitError["why"]) => {
      stopped ??= why;
      killTree(child);
    };
    const timer = setTimeout(() => stop("timeout"), limit);
    const onAbort = () => stop("stopped");
    signal?.addEventListener("abort", onAbort, { once: true });
    const finish = (code: number | null, failed?: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      signal?.removeEventListener("abort", onAbort);
      child.stdout?.destroy();
      child.stderr?.destroy();
      if (failed) reject(new GitError(failed.message, failed.code === "ENOENT" ? "missing" : "failed", command));
      else if (code === 0 && !stopped) resolve(Buffer.concat(out));
      else reject(new GitError(stderr, stopped ?? "failed", command));
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 256 * 1024 * 1024) stop("tooBig");
      else out.push(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 32_000) stderr += chunk.toString("utf8");
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(more.input);
    child.on("error", (error) => finish(null, error));
    child.on("close", (code) => finish(code));
    // A credential or ssh helper can outlive git and hold the pipes open.
    child.on("exit", (code) => {
      grace = setTimeout(() => finish(code), 2000);
    });
  });
}

/** Makes ssh fail instead of asking a question, unless the user chose their own ssh command. */
export async function quietSsh(git: Git, options: SyncOptions): Promise<Record<string, string>> {
  const env = options.env ?? process.env;
  if (env.GIT_SSH_COMMAND || env.GIT_SSH) return {};
  if (await git.line(["config", "--get", "core.sshCommand"]).catch(() => "")) return {};
  return { GIT_SSH_COMMAND: "ssh -o BatchMode=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=8" };
}

function lastLine(stderr: string): string {
  const lines = stderr.split("\n").map((line) => line.trim()).filter(Boolean);
  const telling = lines.filter((line) => /^(fatal|error|remote):/.test(line));
  return (telling.length ? telling : lines).at(-1)?.slice(0, 300) ?? "";
}

export const signInProblem = (error: unknown) =>
  error instanceof GitError &&
  /authentication failed|could not read (username|password)|permission denied \(|permission to .+ denied|access denied|returned error: 40[134]|terminal prompts disabled|write access to repository not granted|repository .*not found|host key verification failed|could not read from remote repository/i.test(
    error.stderr,
  );

/** Why git failed, in plain words. Only this computer's user gets git's own message. */
export function reason(error: unknown, own: boolean): string {
  if (error instanceof SyncError) return error.message;
  if (!(error instanceof GitError)) return own ? redact(errorText(error)) : "something went wrong on their computer";
  const where = own ? "on this computer" : "on your friend's computer";
  if (error.why === "missing") return `git isn't installed ${where}`;
  if (error.why === "timeout") return "git took too long";
  if (error.why === "stopped") return "it was stopped";
  const text = error.stderr;
  if (/host key verification failed/i.test(text)) return `the git remote's SSH key isn't trusted ${where} yet`;
  if (/authentication failed|could not read (username|password)|permission denied \(|permission to .+ denied|access denied|returned error: 40[13]|terminal prompts disabled|write access to repository not granted/i.test(text)) {
    return `signing in to the git remote failed ${where}`;
  }
  if (/repository .*not found|does not appear to be a git repository|returned error: 404/i.test(text)) {
    return "the git remote wasn't found, or this account can't see it";
  }
  if (/could not resolve host|failed to connect|couldn't connect|connection (refused|timed out|reset|closed)|unable to access|network is unreachable|could not read from remote/i.test(text)) {
    return "the git remote couldn't be reached";
  }
  if (/remote rejected|pre-receive hook declined|protected branch/i.test(text)) return "the git remote refused the push";
  return own ? redact(lastLine(text)) || "git failed" : "git failed";
}

/** Copies a git index so it can be changed freely. False if the repository has none yet. */
export async function copyIndex(from: string, to: string): Promise<boolean> {
  for (let attempt = 0; ; attempt++) {
    try {
      const { atime, mtime } = await fs.stat(from);
      await fs.copyFile(from, to);
      // Git re-reads files changed since the index was written; a newer date would hide them.
      await fs.utimes(to, atime, new Date(mtime.getTime() - 1000));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      if (attempt >= 5) throw error;
      await sleep(50 * (attempt + 1));
    }
  }
}

/**
 * Clears assume-unchanged and skip-worktree flags on a throwaway index, so edits to files
 * git was told to skip are still seen. A missing skip-worktree file keeps its flag so a
 * sparse checkout doesn't turn into deletions.
 */
export async function unlockIndex(
  git: Git,
  extraEnv: Record<string, string>,
  present?: (path: string) => Promise<boolean>,
): Promise<void> {
  const listing = await git(["ls-files", "-v", "-z"], { extraEnv });
  const assume: string[] = [];
  const skip: string[] = [];
  for (const entry of listing.toString("utf8").split("\0")) {
    if (entry.length < 3 || entry[1] !== " ") continue;
    const tag = entry[0];
    if (tag === "H") continue;
    if (tag === "S" || tag === "s") {
      if (!present || (await present(entry.slice(2)))) skip.push(entry.slice(2));
    }
    if (tag >= "a" && tag <= "z") assume.push(entry.slice(2));
  }
  const clear = async (flag: string, paths: string[]) => {
    let chunk: string[] = [];
    let size = 0;
    const flush = async () => {
      if (!chunk.length) return;
      await git(["update-index", flag, "--", ...chunk], {
        extraEnv: { ...extraEnv, GIT_LITERAL_PATHSPECS: "1" },
      });
      chunk = [];
      size = 0;
    };
    for (const path of paths) {
      if (chunk.length && (chunk.length >= 100 || size + path.length > 3000)) await flush();
      chunk.push(path);
      size += path.length + 1;
    }
    await flush();
  };
  await clear("--no-assume-unchanged", assume);
  await clear("--no-skip-worktree", skip);
}

/** `git add -A`, getting past a folder someone ran `git init` in and never committed to. */
export async function addAll(git: Git, extraEnv: Record<string, string>): Promise<void> {
  const nested = "does not have a commit checked out";
  try {
    await git(["add", "-A"], { extraEnv });
  } catch (error) {
    if (!(error instanceof GitError) || !error.stderr.includes(nested)) throw error;
    await git(["add", "-A", "--ignore-errors"], { extraEnv }).catch((again: unknown) => {
      if (!(again instanceof GitError) || again.why !== "failed" || /^fatal:/m.test(again.stderr)) throw again;
      const errors = again.stderr.split(/\r?\n/).filter((line) => line.startsWith("error:"));
      if (!errors.length) throw again;
      const empty = errors.filter((line) => line.includes(nested)).map((line) => /'(.*)'/.exec(line)?.[1]);
      // Git 2.56 adds a second line about the same folder.
      const others = errors.filter(
        (line) => !line.includes(nested) && !empty.some((path) => path && line.includes(`unable to index file '${path}'`)),
      );
      if (others.length) throw again;
    });
  }
}

// The folder arrives through the environment, so nothing in it is read as script. The boundary keeps
// `sess-1` from matching `sess-1-2`, `sess-1.log`, or `sess-1 (copy)`.
const STOP_IN_FOLDER = String.raw`$inside = [regex]::Escape($env:TOKENSHARE_FOLDER.Replace('/', '\').TrimEnd('\')) + '(?=[\\/]|$|\s|"|'')'
Get-CimInstance Win32_Process -Property ProcessId,CommandLine | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -and $_.CommandLine.Replace('/', '\') -match $inside } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;

/**
 * Stops what still runs from a folder. taskkill only follows parents, so on Windows a server started
 * in the background outlives the tool.
 */
export async function stopProcessesIn(folder: string): Promise<void> {
  if (process.platform !== "win32") return;
  const trimmed = folder.trim().replace(/[/\\]+$/, "");
  if (trimmed.length < 8 || /^[A-Za-z]:$/.test(trimmed)) return;
  const shell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  await new Promise<void>((resolve) => {
    const child = spawn(shell, ["-NoProfile", "-NonInteractive", "-Command", STOP_IN_FOLDER], {
      env: { ...process.env, TOKENSHARE_FOLDER: folder },
      windowsHide: true,
      stdio: "ignore",
      timeout: 30_000,
    });
    child.on("error", () => resolve());
    child.on("close", () => resolve());
  });
}

/** Deletes a folder, waiting a little for Windows to let go of it. Links are removed, not followed. */
export async function removeFolder(path: string, retries = 10): Promise<boolean> {
  try {
    await fs.rm(path, { recursive: true, force: true, maxRetries: retries, retryDelay: 100 });
    return true;
  } catch {
    return false;
  }
}

export const exists = (path: string) =>
  fs.lstat(path).then(
    () => true,
    () => false,
  );
