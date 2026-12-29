// Finds, checks, downloads and updates the Claude ACP helper in TokenShare's own folder.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { errorText, randomHex, serial, sleep } from "../util";
import { clip, findProgram, nodeIsNewEnough, pathWithFolder, versionOf } from "./find";
import { resolveOptions } from "./runner";
import { checkLaunch } from "./session";
import {
  CLAUDE_HELPER,
  FALLBACK_HELPER_VERSION,
  MIN_NODE_MAJOR,
  READY_MARKER,
  UPDATE_EVERY_MS,
  type HelperVersion,
  type ToolOptions,
} from "./types";

const packageJson = z.object({ version: z.string().max(100) }).catchall(z.unknown());
const INSTALL_LOCK = "install.lock";
const STALE_LOCK_MS = 30 * 60 * 1000;

/** A released version. Previews don't count. */
export function parseVersion(text: string): HelperVersion | null {
  const parts = text.trim().split(".");
  if (parts.length !== 3) return null;
  const numbers: number[] = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const value = Number(part);
    if (!Number.isInteger(value) || value > 0xffffffff) return null;
    numbers.push(value);
  }
  return [numbers[0], numbers[1], numbers[2]];
}

export function versionText([major, minor, patch]: HelperVersion): string {
  return `${major}.${minor}.${patch}`;
}

export function compareVersion(a: HelperVersion, b: HelperVersion): number {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

const sameVersion = (a: HelperVersion, b: HelperVersion) => compareVersion(a, b) === 0;

/** Each version has its own folder, so an update never touches one a friend's session is using. */
export function helperFolder(dataDir: string, version: HelperVersion): string {
  return join(dataDir, "tools", "claude", versionText(version));
}

export function helperPackage(folder: string): string {
  return join(folder, "node_modules", ...CLAUDE_HELPER.split("/"));
}

export function helperScript(folder: string): string | null {
  const script = join(helperPackage(folder), "dist", "index.js");
  try {
    return statSync(script).isFile() ? script : null;
  } catch {
    return null;
  }
}

function packageVersion(folder: string): string | null {
  try {
    const file = join(helperPackage(folder), "package.json");
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > 128 * 1024) return null;
    const parsed = packageJson.safeParse(JSON.parse(readFileSync(file, "utf8")));
    return parsed.success ? parsed.data.version : null;
  } catch {
    return null;
  }
}

function helperMatches(folder: string, version: HelperVersion): boolean {
  return helperScript(folder) !== null && packageVersion(folder) === versionText(version);
}

/** The helpers that can be used, newest first, with the folder each was installed into. */
export function usableHelpers(dataDir: string): Array<{ version: HelperVersion; folder: string }> {
  const tools = join(dataDir, "tools");
  const found: Array<{ version: HelperVersion; folder: string }> = [];
  // TokenShare 0.2.0 and older kept a single helper here.
  if (helperScript(tools)) {
    const version = parseVersion(packageVersion(tools) ?? "") ?? [0, 0, 0];
    found.push({ version, folder: tools });
  }
  const claudeDir = join(tools, "claude");
  let entries: string[] = [];
  try {
    entries = readdirSync(claudeDir);
  } catch {
    entries = [];
  }
  for (const name of entries) {
    const version = parseVersion(name);
    if (!version) continue;
    const folder = join(claudeDir, name);
    if (!existsSync(join(folder, READY_MARKER))) continue;
    if (!helperMatches(folder, version)) continue;
    found.push({ version, folder });
  }
  found.sort((a, b) => compareVersion(b.version, a.version));
  return found;
}

export function installedHelper(dataDir: string): string | null {
  const first = usableHelpers(dataDir)[0];
  return first ? helperScript(first.folder) : null;
}

export async function markHelperReady(dataDir: string, version: HelperVersion): Promise<void> {
  const folder = helperFolder(dataDir, version);
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(join(folder, READY_MARKER), "");
}

/** Keeps the newest helper and the one before it, which a friend's session may still be using. */
export async function removeOldHelpers(dataDir: string): Promise<void> {
  const tools = join(dataDir, "tools");
  const claudeDir = join(tools, "claude");
  const kept = new Set(usableHelpers(dataDir).slice(0, 2).map((helper) => helper.folder));
  let entries: string[] = [];
  try {
    entries = await fs.readdir(claudeDir);
  } catch {
    entries = [];
  }
  const old = entries.map((name) => join(claudeDir, name)).filter((folder) => !kept.has(folder));
  if (!kept.has(tools) && helperScript(tools)) old.push(join(tools, "node_modules"));
  for (const folder of old) {
    // Moved first because Windows refuses that while anything inside is running, where
    // deleting would leave half a helper behind.
    const trash = join(claudeDir, `old-${randomHex(16)}`);
    try {
      await fs.mkdir(claudeDir, { recursive: true });
      await fs.rename(folder, trash);
      await fs.rm(trash, { recursive: true, force: true });
    } catch {
      // Locked or already gone; the next update tries again.
    }
  }
}

function npmFailureDetail(stderr: string): string {
  const lines = stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .filter((line) => !/^npm (error|warn) (A complete log|Log files were not)/i.test(line));
  if (lines.length === 0) return "npm gave no reason";
  return clip(lines.slice(-2).join(" "));
}

async function runNpm(
  args: readonly string[],
  folder: string,
  options: ToolOptions,
  nodePath?: string,
): Promise<string> {
  const s = resolveOptions(options);
  const npm = findProgram("npm", options);
  if (!npm) throw new Error("npm is missing. Install Node.js from nodejs.org.");
  const env = nodePath ? pathWithFolder(s.env, dirname(nodePath), s.platform) : s.env;
  let out;
  try {
    out = await s.runner(npm, args, { cwd: folder, env, timeoutMs: s.timeouts.installMs });
  } catch (error) {
    throw new Error(`The download failed: ${clip(errorText(error))}`);
  }
  if (out.timedOut) {
    throw new Error("The download took too long. Check your connection and try again.");
  }
  if (out.code !== 0) {
    throw new Error(`The download failed: ${npmFailureDetail(out.stderr)}`);
  }
  return out.stdout;
}

async function newestHelperVersion(options: ToolOptions, nodePath?: string): Promise<HelperVersion> {
  const packageName = `${CLAUDE_HELPER}@latest`;
  const said = await runNpm(["view", packageName, "version"], tmpdir(), options, nodePath);
  const version = parseVersion(said);
  if (!version) throw new Error(`npm gave an unexpected version: ${clip(said)}`);
  return version;
}

async function downloadHelper(
  dataDir: string,
  version: HelperVersion,
  options: ToolOptions,
  nodePath?: string,
): Promise<void> {
  const target = helperFolder(dataDir, version);
  if (existsSync(join(target, READY_MARKER)) && helperMatches(target, version)) return;
  const tools = join(dataDir, "tools");
  const claudeDir = join(tools, "claude");
  await fs.mkdir(claudeDir, { recursive: true });
  const staging = join(tools, `.staging-${randomHex(16)}`);
  await fs.mkdir(staging, { recursive: true });
  let moved = false;
  try {
    const packageName = `${CLAUDE_HELPER}@${versionText(version)}`;
    // "." because npm would otherwise install into the nearest parent that has a package.json.
    const args = [
      "install",
      "--no-audit",
      "--no-fund",
      "--ignore-scripts",
      "--loglevel=error",
      "--prefix",
      ".",
      packageName,
    ];
    await runNpm(args, staging, options, nodePath);
    if (!helperScript(staging) || packageVersion(staging) !== versionText(version)) {
      throw new Error("The download finished but the helper is missing.");
    }
    let targetExists = true;
    try {
      await fs.access(target);
    } catch {
      targetExists = false;
    }
    let trash: string | null = null;
    if (targetExists) {
      trash = join(claudeDir, `old-${randomHex(16)}`);
      try {
        await fs.rename(target, trash);
      } catch {
        throw new Error("TokenShare couldn't replace the old Claude helper. Close any running tools and try again.");
      }
    }
    try {
      await fs.rename(staging, target);
      moved = true;
    } catch (error) {
      if (trash) {
        try {
          await fs.rename(trash, target);
        } catch {
          // The old helper is still where it was or in trash; keep the original error.
        }
      }
      throw error;
    }
    if (trash) await fs.rm(trash, { recursive: true, force: true }).catch(() => {});
  } finally {
    if (!moved) await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}

async function checkHelper(dataDir: string, version: HelperVersion, options: ToolOptions) {
  const script = helperScript(helperFolder(dataDir, version));
  if (!script) throw new Error("the helper is missing");
  const node = findProgram("node", options);
  if (!node) throw new Error("Node.js is missing");
  return checkLaunch({ program: node, args: [script] }, options);
}

const installQueue = serial();

/** The updater and the setup screen must not download into the same folder at once. */
async function withInstallLock<T>(options: ToolOptions, work: () => Promise<T>): Promise<T> {
  return installQueue(async () => {
    const tools = join(options.dataDir, "tools");
    await fs.mkdir(tools, { recursive: true });
    const lockPath = join(tools, INSTALL_LOCK);
    const token = randomHex(16);
    const started = Date.now();
    for (;;) {
      try {
        const handle = await fs.open(lockPath, "wx");
        try {
          await handle.writeFile(`${process.pid} ${token}\n`);
        } catch (writeError) {
          await handle.close().catch(() => {});
          await fs.rm(lockPath, { force: true }).catch(() => {});
          throw writeError;
        }
        await handle.close();
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        try {
          const stat = await fs.stat(lockPath);
          if (Date.now() - stat.mtimeMs > STALE_LOCK_MS) {
            await fs.rm(lockPath, { force: true });
            continue;
          }
        } catch (statError) {
          if ((statError as NodeJS.ErrnoException).code === "ENOENT") {
            await sleep(250);
            continue;
          }
        }
        if (Date.now() - started > STALE_LOCK_MS) {
          throw new Error("Another TokenShare download is still running. Wait for it to finish and try again.");
        }
        await sleep(250);
      }
    }
    const heartbeat = setInterval(() => {
      const now = new Date();
      void fs.utimes(lockPath, now, now).catch(() => {});
    }, 60_000);
    heartbeat.unref?.();
    try {
      return await work();
    } finally {
      clearInterval(heartbeat);
      try {
        const said = await fs.readFile(lockPath, "utf8");
        if (said.includes(token)) await fs.rm(lockPath, { force: true });
      } catch {
        // Already gone.
      }
    }
  });
}

/** Downloads the Claude helper into TokenShare's own folder, so nothing is installed globally. */
export async function installClaudeHelper(options: ToolOptions): Promise<void> {
  return withInstallLock(options, async () => {
    const s = resolveOptions(options);
    const node = findProgram("node", options);
    if (!node) {
      throw new Error(
        `This needs Node.js ${MIN_NODE_MAJOR} or newer. Install it from nodejs.org, then try again.`,
      );
    }
    const version = await versionOf(node, options);
    if (!version) {
      throw new Error(
        `This needs Node.js ${MIN_NODE_MAJOR} or newer. Install it from nodejs.org, then try again.`,
      );
    }
    if (!nodeIsNewEnough(version)) {
      throw new Error(
        `This needs Node.js ${MIN_NODE_MAJOR} or newer. Found Node.js ${version}. Update it from nodejs.org, then try again.`,
      );
    }
    const newest = await newestHelperVersion(options, node).catch(() => FALLBACK_HELPER_VERSION);
    await downloadHelper(options.dataDir, newest, options, node);
    // Signed out is fine here: the setup screen says how to fix that.
    const check = await checkHelper(options.dataDir, newest, options);
    if (check.status !== "failed") {
      await markHelperReady(options.dataDir, newest);
      return;
    }
    if (sameVersion(newest, FALLBACK_HELPER_VERSION)) {
      throw new Error(`Claude helper ${versionText(newest)} doesn't work${check.detail ? `: ${check.detail}` : ""}`);
    }
    s.log.warn(`Claude helper ${versionText(newest)} doesn't work`, check.detail ?? undefined);
    await downloadHelper(options.dataDir, FALLBACK_HELPER_VERSION, options, node);
    const fallbackCheck = await checkHelper(options.dataDir, FALLBACK_HELPER_VERSION, options);
    if (fallbackCheck.status === "failed") {
      throw new Error(`Claude helper ${versionText(FALLBACK_HELPER_VERSION)} doesn't work${fallbackCheck.detail ? `: ${fallbackCheck.detail}` : ""}`);
    }
    await markHelperReady(options.dataDir, FALLBACK_HELPER_VERSION);
  });
}

/** Switches to the newest helper once it has opened a session. Until then the old one stays in use. */
export async function updateClaudeHelper(options: ToolOptions): Promise<HelperVersion | null> {
  return withInstallLock(options, async () => {
    const current = usableHelpers(options.dataDir)[0];
    if (!current) return null;
    const node = findProgram("node", options);
    const newest = await newestHelperVersion(options, node ?? undefined);
    if (compareVersion(newest, current.version) <= 0) return null;
    await downloadHelper(options.dataDir, newest, options, node ?? undefined);
    const check = await checkHelper(options.dataDir, newest, options);
    if (check.status !== "ready") {
      throw new Error(
        `${versionText(newest)} is not usable yet (${check.status}: ${check.detail ?? ""})`,
      );
    }
    await markHelperReady(options.dataDir, newest);
    await removeOldHelpers(options.dataDir);
    return newest;
  });
}

/** Keeps the Claude helper up to date at startup and once a day. Returns a stop function. */
export function spawnHelperUpdates(options: ToolOptions): () => void {
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;
  const run = async () => {
    if (stopped) return;
    try {
      const version = await updateClaudeHelper(options);
      if (version) {
        resolveOptions(options).log.info(`Updated the Claude helper to ${versionText(version)}`);
      }
    } catch (error) {
      resolveOptions(options).log.warn("could not update the Claude helper", error);
    }
    if (!stopped) {
      timer = setTimeout(run, UPDATE_EVERY_MS);
      timer.unref?.();
    }
  };
  void run();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
