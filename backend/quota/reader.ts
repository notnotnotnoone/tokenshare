// Keeps the lender's own plan limits up to date, so safety floors act on real numbers.
import crossSpawn from "cross-spawn";
import { promises as fs, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { ChildProcess } from "node:child_process";
import type { LocalProvider, QuotaReading } from "../types";
import { details, silentLog, type Log } from "../log";
import { LineBuffer } from "../net/lines";
import { errorText, randomHex, serial } from "../util";
import { coversWholePlan, MAX_CLOCK_SKEW_MS, parseClaudeUsage, parseMs, parseOpenCodeUsage, parseT3Snapshot, startedOver, t3Driver } from "./readings";

export const REFRESH_EVERY_MS = 60_000;
/** Past this age, ask the CLI instead of waiting for T3 Code to refresh its own snapshot. */
export const STALE_AFTER_MS = 5 * 60_000;
/** Between readings taken because a friend finished a turn. */
export const AFTER_TURN_GAP_MS = 30_000;
/** How soon after a finished turn to check the plan again. */
export const REFRESH_SOON_MS = 2_000;
/** A post-turn check only waits this long for a fresh snapshot before asking the CLI. */
export const REFRESH_SOON_STALE_MS = 5_000;
/** A busy computer can take most of a minute to start the CLI, and giving up stops friends from working. */
export const PROBE_TIMEOUT_MS = 60_000;
/** After it failed, the CLI is not asked again for this long. */
export const PROBE_BACKOFF_MS = 60_000;

/** The settings T3 Code's own get_usage request passes to the CLI. */
const SETTINGS_JSON = JSON.stringify({ disableAllHooks: true });
const REQUEST_ID = "tokenshare-usage";
const CLAUDE_HELPER_COMMAND = "claude-agent-acp";
const OPENCODE_USAGE_URL = "https://opencode.ai/zen/go/v1/usage";
const OPENCODE_PROBE_TIMEOUT_MS = 15_000;
const MAX_CACHE_FILES = 200;
const MAX_CACHE_FILE_BYTES = 1_000_000;
const MAX_PROBE_LINE_BYTES = 256 * 1024;
const MAX_STDERR_CHARS = 8_192;

export type FetchLimitUsage = (
  url: string,
  init: { headers: Record<string, string>; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

const defaultFetchLimitUsage: FetchLimitUsage = (url, init) => fetch(url, init);

export interface CommandSpec {
  program: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
}

export interface RunRequest {
  spec: CommandSpec;
  /** Written to stdin and kept open until the command answers or is stopped. */
  input: string;
  timeoutMs: number;
  /** Receives each stdout line; return true once the answer has arrived. */
  onLine: (line: string) => boolean | void;
}

export interface RunResult {
  code: number | null;
  stopped: boolean;
  timedOut: boolean;
  stderr: string;
}

export type RunCommand = (request: RunRequest) => Promise<RunResult>;

export interface QuotaFileLocations {
  /** T3 Code's provider cache folder (`~/.t3/caches`), or null when there is none. */
  cacheDir: string | null;
  /** Where the temporary settings file for a Claude CLI probe is written. */
  tempDir: string;
}

export interface QuotaSink {
  /** The last readings, by local provider id. */
  readings: Map<string, QuotaReading>;
  /** Stores a reading if newer and charges friends; returns whether any friend's count changed. */
  take(providerId: string, reading: QuotaReading): boolean | Promise<boolean>;
}

export interface ProberHealth {
  lastAttemptAt: number | null;
  lastSuccessAt: number | null;
  lastError: string | null;
}

export interface QuotaReaderOptions {
  run: RunCommand;
  locations: QuotaFileLocations;
  env?: Record<string, string | undefined>;
  findProgram?: (name: string) => string | null;
  log?: Log;
  now?: () => number;
  staleAfterMs?: number;
  probeTimeoutMs?: number;
  probeBackoffMs?: number;
  refreshSoonDelayMs?: number;
  afterTurnGapMs?: number;
  refreshSoonStaleMs?: number;
  /** Tests replace the request OpenCode Go's usage endpoint receives. */
  fetchOpenCodeUsage?: FetchLimitUsage;
}

export interface RefreshOptions {
  staleAfterMs?: number;
  mayProbe?: boolean;
  now?: number;
}

export interface RefreshResult {
  /** Whether the CLI had to be asked to get numbers. */
  probed: boolean;
  /** Whether any friend's count changed. */
  changed: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function withExtension(path: string): string | null {
  if (process.platform !== "win32") return isFile(path) ? path : null;
  const base = path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
  const dot = base.lastIndexOf(".");
  const extension = dot >= 0 ? base.slice(dot + 1).toLowerCase() : "";
  const known = ["exe", "cmd", "bat", "com"];
  if (known.includes(extension)) return isFile(path) ? path : null;
  // A file with no extension here is the Unix half of an npm install and won't start.
  for (const ext of known) {
    const full = `${path}.${ext}`;
    if (isFile(full)) return full;
  }
  return null;
}

/** Finds a program by name or path. npm installs are `.cmd` files on Windows. */
export function findProgram(
  name: string,
  env: Record<string, string | undefined> = process.env,
): string | null {
  const trimmed = name.trim();
  if (!trimmed) return null;
  if (/[\\/]/.test(trimmed) || /^[A-Za-z]:/.test(trimmed)) return withExtension(trimmed);
  const folders: string[] = [];
  for (const folder of (env.PATH ?? env.Path ?? "").split(delimiter)) {
    if (folder.trim()) folders.push(folder);
  }
  const home = env.HOME || env.USERPROFILE;
  if (home) {
    folders.push(
      join(home, ".local", "bin"),
      join(home, ".claude", "local"),
      join(home, ".opencode", "bin"),
      join(home, ".bun", "bin"),
    );
  }
  if (process.platform === "win32") {
    if (env.APPDATA) folders.push(join(env.APPDATA, "npm"));
    if (env.ProgramFiles) folders.push(join(env.ProgramFiles, "nodejs"));
  } else {
    folders.push("/opt/homebrew/bin", "/usr/local/bin");
  }
  for (const folder of folders) {
    const found = withExtension(join(folder, trimmed));
    if (found) return found;
  }
  return null;
}

function killTree(child: ChildProcess): void {
  if (child.exitCode !== null) return;
  if (process.platform === "win32") {
    if (child.pid) {
      // Killing cmd.exe alone leaves its node.exe child running.
      const killer = crossSpawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
      killer.on("error", () => {
        try {
          child.kill();
        } catch {
          // Already gone.
        }
      });
    } else {
      try {
        child.kill();
      } catch {
        // Already gone.
      }
    }
    return;
  }
  try {
    child.kill("SIGTERM");
  } catch {
    // Already gone.
  }
  const hard = setTimeout(() => {
    try {
      child.kill("SIGKILL");
    } catch {
      // Already gone.
    }
  }, 500);
  hard.unref?.();
}

/** Runs a program with no window, bounded stderr, and a real process-tree kill on Windows. */
export const defaultRun: RunCommand = (request) =>
  new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = crossSpawn(request.spec.program, request.spec.args, {
        cwd: request.spec.cwd,
        env: request.spec.env,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      reject(error);
      return;
    }
    const lines = new LineBuffer(MAX_PROBE_LINE_BYTES);
    let stderr = "";
    let stopped = false;
    let timedOut = false;
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;
    let forceTimer: NodeJS.Timeout | undefined;
    const clearTimers = () => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (forceTimer) clearTimeout(forceTimer);
    };
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimers();
      resolve({ code, stopped, timedOut, stderr });
    };
    const stop = (timeout: boolean) => {
      if (settled || stopped || timedOut) return;
      if (timeout) timedOut = true;
      else stopped = true;
      // Let the CLI close on its own briefly, then end its whole process tree.
      try {
        child.stdin?.end();
      } catch {
        // Already closed.
      }
      killTimer = setTimeout(() => killTree(child), 200);
      killTimer.unref?.();
      forceTimer = setTimeout(() => finish(null), 2_000);
      forceTimer.unref?.();
    };
    const timer = setTimeout(() => stop(true), request.timeoutMs);
    timer.unref?.();
    child.stdout?.on("data", (chunk: Buffer) => {
      if (settled) return;
      try {
        lines.push(chunk);
      } catch {
        stop(false);
        return;
      }
      for (let line = lines.next(); line !== undefined; line = lines.next()) {
        let done = false;
        try {
          done = Boolean(request.onLine(line));
        } catch {
          done = true;
        }
        if (done) {
          stop(false);
          return;
        }
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      if (stderr.length > MAX_STDERR_CHARS) stderr = stderr.slice(-MAX_STDERR_CHARS);
    });
    child.stdin?.on("error", () => {});
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimers();
      reject(error);
    });
    child.on("close", (code) => finish(code));
    try {
      child.stdin?.write(request.input);
    } catch {
      // The error event reports a dead pipe.
    }
  });

function errorReason(error: unknown): string {
  if (typeof error === "string") return error.slice(0, 300);
  if (isRecord(error)) {
    if (typeof error.message === "string") return error.message.slice(0, 300);
    try {
      return JSON.stringify(error).slice(0, 300);
    } catch {
      // Fall through to the generic text.
    }
  }
  return "the CLI reported an error";
}

function newerReading(
  known: QuotaReading | undefined,
  fresh: QuotaReading | null | undefined,
  nowMs: number,
): QuotaReading | undefined {
  const valid = (r: QuotaReading | null | undefined): r is QuotaReading => {
    if (!r) return false;
    const at = parseMs(r.checkedAt);
    return at !== null && at - nowMs <= MAX_CLOCK_SKEW_MS;
  };
  if (!valid(known)) return valid(fresh) ? fresh : undefined;
  if (!valid(fresh)) return known;
  const knownAt = parseMs(known.checkedAt) ?? -Infinity;
  const freshAt = parseMs(fresh.checkedAt) ?? -Infinity;
  if (freshAt < knownAt) return known;
  // Avoid t3Code's rounded cache bouncing a fresh cli reading backwards within the same window.
  if (known.source === "cli" && fresh.source === "t3Code" && freshAt - knownAt < STALE_AFTER_MS) {
    const dipped = fresh.windows.some((w) => {
      const prev = known.windows.find((one) => one.id === w.id);
      return prev && !startedOver(prev, w, freshAt) && w.usedPercent < prev.usedPercent;
    });
    if (dipped) return known;
  }
  return fresh;
}

export class QuotaReader {
  readonly #run: RunCommand;
  readonly #locations: QuotaFileLocations;
  readonly #env: Record<string, string | undefined>;
  readonly #findProgram: (name: string) => string | null;
  readonly #log: Log;
  readonly #now: () => number;
  readonly #staleAfterMs: number;
  readonly #probeTimeoutMs: number;
  readonly #probeBackoffMs: number;
  readonly #refreshSoonDelayMs: number;
  readonly #afterTurnGapMs: number;
  readonly #refreshSoonStaleMs: number;
  readonly #fetchOpenCodeUsage: FetchLimitUsage;
  readonly #health = new Map<string, ProberHealth>();
  readonly #failedProbeAt = new Map<string, number>();
  readonly #queue = serial();
  #nextRefreshAt: number | null = null;

  constructor(options: QuotaReaderOptions) {
    this.#run = options.run;
    this.#locations = options.locations;
    this.#env = { ...(options.env ?? process.env) };
    this.#findProgram = options.findProgram ?? ((name) => findProgram(name, this.#env));
    this.#log = options.log ?? silentLog;
    this.#now = options.now ?? Date.now;
    this.#staleAfterMs = options.staleAfterMs ?? STALE_AFTER_MS;
    this.#probeTimeoutMs = options.probeTimeoutMs ?? PROBE_TIMEOUT_MS;
    this.#probeBackoffMs = options.probeBackoffMs ?? PROBE_BACKOFF_MS;
    this.#refreshSoonDelayMs = options.refreshSoonDelayMs ?? REFRESH_SOON_MS;
    this.#afterTurnGapMs = options.afterTurnGapMs ?? AFTER_TURN_GAP_MS;
    this.#refreshSoonStaleMs = options.refreshSoonStaleMs ?? REFRESH_SOON_STALE_MS;
    this.#fetchOpenCodeUsage = options.fetchOpenCodeUsage ?? defaultFetchLimitUsage;
  }

  get refreshSoonStaleMs(): number {
    return this.#refreshSoonStaleMs;
  }

  health(providerId: string): ProberHealth {
    const health = this.#health.get(providerId);
    return health
      ? { ...health }
      : { lastAttemptAt: null, lastSuccessAt: null, lastError: null };
  }

  /**
   * Reads the plan again shortly, so a share counts the turn that just ended. Returns when it
   * should run, or null if a reading is already on its way.
   */
  refreshSoon(now = this.#now()): number | null {
    // If the wall clock stepped backward past any scheduled window, discard the stale target.
    if (
      this.#nextRefreshAt !== null &&
      this.#nextRefreshAt - now > this.#afterTurnGapMs + this.#refreshSoonDelayMs
    ) {
      this.#nextRefreshAt = null;
    }
    if (this.#nextRefreshAt !== null && this.#nextRefreshAt > now) return null;
    const soon = now + this.#refreshSoonDelayMs;
    const at =
      this.#nextRefreshAt === null
        ? soon
        : Math.max(soon, this.#nextRefreshAt + this.#afterTurnGapMs);
    this.#nextRefreshAt = at;
    return at;
  }

  /** Updates every provider's reading. Returns whether a CLI had to be asked, and what changed. */
  refresh(
    providers: LocalProvider[],
    sink: QuotaSink,
    options: RefreshOptions = {},
  ): Promise<RefreshResult> {
    return this.#queue(() => this.#refresh(providers, sink, options));
  }

  async #refresh(
    providers: LocalProvider[],
    sink: QuotaSink,
    options: RefreshOptions,
  ): Promise<RefreshResult> {
    const now = options.now ?? this.#now();
    const staleAfterMs = options.staleAfterMs ?? this.#staleAfterMs;
    const mayProbe = options.mayProbe ?? true;
    let probed = false;
    let changed = false;
    for (const provider of providers) {
      if (!provider.enabled) continue;
      const driver = t3Driver(provider.kind);
      if (!driver) continue;
      const known = sink.readings.get(provider.id);
      const fromT3 = await this.readT3Snapshot(driver);
      let best = newerReading(known, fromT3, now);
      const bestAt = best ? parseMs(best.checkedAt) : null;
      const hasReset = best
        ? best.windows.some((w) => {
            if (!coversWholePlan(w.id)) return false;
            const reset = parseMs(w.resetsAt);
            return reset !== null && reset <= now;
          })
        : false;
      const stale = bestAt === null || now - bestAt > staleAfterMs || hasReset;
      if (!stale && fromT3 && best === fromT3) {
        const previous = this.#health.get(provider.id);
        if (previous?.lastError) {
          this.#failedProbeAt.delete(provider.id);
          this.#health.set(provider.id, {
            lastAttemptAt: previous.lastAttemptAt,
            lastSuccessAt: bestAt ?? now,
            lastError: null,
          });
        }
      }
      if (stale && mayProbe && provider.kind === "claudeCode") {
        const failedAt = this.#failedProbeAt.get(provider.id);
        if (failedAt === undefined || now < failedAt || now - failedAt >= this.#probeBackoffMs) {
          probed = true;
          const started = this.#now();
          this.#log.info("Probing claude for plan limits" + details({ provider: provider.id, reason: bestAt === null ? "no-reading" : hasReset ? "reset" : "stale", ageMs: bestAt === null ? undefined : now - bestAt }));
          try {
            best = await this.probeClaude(provider, now);
            this.#log.info("Claude plan probe succeeded" + details({ provider: provider.id, ms: this.#now() - started, windows: best.windows.map((w) => `${w.id}:${w.usedPercent}%`).join(",") }));
          } catch (error) {
            // Keep the last known reading; staleness checks make it unknown when too old.
            this.#log.warn(`could not ask claude for its limits for ${provider.displayName}`, error);
          }
        }
      } else if (stale && mayProbe && provider.kind === "openCode") {
        const failedAt = this.#failedProbeAt.get(provider.id);
        if (failedAt === undefined || now < failedAt || now - failedAt >= this.#probeBackoffMs) {
          const key = await this.#openCodeKey();
          // Without an OpenCode Go key there is nothing to ask; other OpenCode providers have no plan limits.
          if (key) {
            probed = true;
            const started = this.#now();
            this.#log.info("Probing OpenCode for plan limits" + details({ provider: provider.id, reason: bestAt === null ? "no-reading" : hasReset ? "reset" : "stale", ageMs: bestAt === null ? undefined : now - bestAt }));
            try {
              best = await this.#probeOpenCode(provider, key, now);
              this.#log.info("OpenCode plan probe succeeded" + details({ provider: provider.id, ms: this.#now() - started, windows: best.windows.map((w) => `${w.id}:${w.usedPercent}%`).join(",") }));
            } catch (error) {
              // Keep the last known reading; staleness checks make it unknown when too old.
              this.#log.warn(`could not ask OpenCode for its limits for ${provider.displayName}`, error);
            }
          }
        }
      }
      if (!best) continue;
      const bestTime = parseMs(best.checkedAt);
      if (bestTime === null) continue;
      const knownTime = known ? parseMs(known.checkedAt) : null;
      if (knownTime !== null && bestTime <= knownTime) {
        if (stale && fromT3) {
          this.#log.info("T3 snapshot still stale" + details({ provider: provider.id, ageMs: now - knownTime, staleAfterMs }));
        }
        continue;
      }
      if (await sink.take(provider.id, best)) changed = true;
    }
    return { probed, changed };
  }

  /** Finds T3 Code's snapshot for a driver. Extra accounts are ignored so readings never jump plans. */
  async readT3Snapshot(driver: string): Promise<QuotaReading | null> {
    const dir = this.#locations.cacheDir;
    if (!dir) return null;
    let names: string[];
    try {
      names = await fs.readdir(dir);
    } catch {
      return null;
    }
    const target = `${driver}.json`.toLowerCase();
    names = names
      .filter((name) => name.toLowerCase().endsWith(".json"))
      .sort((a, b) => {
        const aExact = a.toLowerCase() === target ? 0 : 1;
        const bExact = b.toLowerCase() === target ? 0 : 1;
        return aExact - bExact || a.localeCompare(b);
      })
      .slice(0, MAX_CACHE_FILES);
    let best: QuotaReading | null = null;
    let bestAt = -Infinity;
    for (const name of names) {
      const path = join(dir, name);
      try {
        const info = await fs.stat(path);
        if (!info.isFile()) continue;
        if (info.size > MAX_CACHE_FILE_BYTES) {
          this.#log.info(`ignored a T3 Code cache file that is too large: ${name}`);
          continue;
        }
        const raw = await fs.readFile(path, "utf8");
        let snapshot: unknown;
        try {
          snapshot = JSON.parse(raw);
        } catch (error) {
          this.#log.info(`could not read ${name} in T3 Code's cache: ${errorText(error)}`);
          continue;
        }
        const reading = parseT3Snapshot(snapshot, driver);
        if (!reading) continue;
        const instance = isRecord(snapshot) && typeof snapshot.instanceId === "string" ? snapshot.instanceId : null;
        const base = name.slice(0, -5);
        if (instance !== null ? instance !== driver : base !== driver) continue;
        const at = parseMs(reading.checkedAt) ?? -Infinity;
        if (!best || at > bestAt) {
          best = reading;
          bestAt = at;
        }
      } catch (error) {
        this.#log.info(`could not read ${name} in T3 Code's cache: ${errorText(error)}`);
      }
    }
    return best;
  }

  /**
   * Sends the official `claude` CLI the usage request T3 Code sends. No prompt is run, so this
   * costs nothing, and the CLI keeps its login to itself.
   */
  async probeClaude(provider: LocalProvider, now = this.#now()): Promise<QuotaReading> {
    const previous = this.health(provider.id);
    this.#health.set(provider.id, { ...previous, lastAttemptAt: now });
    try {
      const reading = await this.#runProbe(provider);
      this.#failedProbeAt.delete(provider.id);
      this.#health.set(provider.id, {
        lastAttemptAt: now,
        lastSuccessAt: this.#now(),
        lastError: null,
      });
      return reading;
    } catch (error) {
      this.#failedProbeAt.set(provider.id, this.#now());
      this.#health.set(provider.id, {
        lastAttemptAt: now,
        lastSuccessAt: previous.lastSuccessAt,
        lastError: errorText(error),
      });
      throw error;
    }
  }

  /**
   * Asks OpenCode Go's usage endpoint, using the same API key its own CLI keeps in auth.json.
   * The key is only sent in this request's header and is never written to disk or the log.
   */
  async #openCodeKey(): Promise<string | null> {
    const env = this.#env;
    const configured = (env.OPENCODE_DATA_DIR ?? "")
      .split(",")
      .map((one) => one.trim())
      .filter(Boolean);
    const dirs: string[] = [];
    if (configured.length) dirs.push(...configured);
    else {
      const home = env.HOME?.trim() || env.USERPROFILE?.trim();
      const dataHome = env.XDG_DATA_HOME?.trim() || (home ? join(home, ".local", "share") : null);
      if (dataHome) dirs.push(join(dataHome, "opencode"));
    }
    for (const dir of dirs) {
      try {
        const raw = await fs.readFile(join(dir, "auth.json"), "utf8");
        const parsed: unknown = JSON.parse(raw);
        if (!isRecord(parsed)) continue;
        const entry = parsed["opencode-go"];
        if (isRecord(entry) && typeof entry.key === "string" && entry.key.trim()) return entry.key.trim();
      } catch {
        // Try another folder or the environment variable.
      }
    }
    const fromEnv = env.OPENCODE_API_KEY?.trim();
    return fromEnv || null;
  }

  async #probeOpenCode(provider: LocalProvider, key: string, now: number): Promise<QuotaReading> {
    const previous = this.health(provider.id);
    this.#health.set(provider.id, { ...previous, lastAttemptAt: now });
    try {
      const reading = await this.#requestOpenCodeUsage(key, now);
      this.#failedProbeAt.delete(provider.id);
      this.#health.set(provider.id, {
        lastAttemptAt: now,
        lastSuccessAt: this.#now(),
        lastError: null,
      });
      return reading;
    } catch (error) {
      this.#failedProbeAt.set(provider.id, this.#now());
      this.#health.set(provider.id, {
        lastAttemptAt: now,
        lastSuccessAt: previous.lastSuccessAt,
        lastError: errorText(error),
      });
      throw error;
    }
  }

  async #requestOpenCodeUsage(key: string, now: number): Promise<QuotaReading> {
    let response: { ok: boolean; status: number; json(): Promise<unknown> };
    try {
      response = await this.#fetchOpenCodeUsage(OPENCODE_USAGE_URL, {
        headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
        signal: AbortSignal.timeout(Math.min(this.#probeTimeoutMs, OPENCODE_PROBE_TIMEOUT_MS)),
      });
    } catch (error) {
      if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
        throw new Error("OpenCode Go did not answer in time");
      }
      throw new Error(`couldn't ask OpenCode Go for its limits: ${errorText(error)}`);
    }
    if (response.status === 401 || response.status === 403) throw new Error("OpenCode Go rejected the saved sign-in");
    if (!response.ok) throw new Error(`OpenCode Go usage answered with ${response.status}`);
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new Error("OpenCode Go usage sent an answer that couldn't be read");
    }
    const reading = parseOpenCodeUsage(body, now);
    if (!reading) throw new Error("OpenCode Go usage sent an answer that couldn't be read");
    return reading;
  }

  async probeOpenCode(provider: LocalProvider, now = this.#now()): Promise<QuotaReading> {
    const key = await this.#openCodeKey();
    if (!key) throw new Error("OpenCode Go isn't signed in");
    return this.#probeOpenCode(provider, key, now);
  }

  #probeProgram(provider: LocalProvider): string | null {
    const configured = provider.commandPath?.trim();
    if (configured && configured !== CLAUDE_HELPER_COMMAND) {
      const found = this.#findProgram(configured);
      if (found) return found;
    }
    return this.#findProgram("claude");
  }

  #probeEnv(): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(this.#env)) {
      if (value !== undefined && key !== "CLAUDECODE") env[key] = value;
    }
    env.ENABLE_CLAUDEAI_MCP_SERVERS = "false";
    env.CLAUDE_CODE_AUTO_CONNECT_IDE = "0";
    env.CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL = "1";
    return env;
  }

  async #runProbe(provider: LocalProvider): Promise<QuotaReading> {
    const program = this.#probeProgram(provider);
    if (!program) throw new Error("the claude command was not found");
    const settingsPath = join(
      this.#locations.tempDir,
      `tokenshare-claude-settings-${randomHex(6)}.json`,
    );
    try {
      await fs.writeFile(settingsPath, SETTINGS_JSON, { flag: "wx", mode: 0o600 });
    } catch (error) {
      throw new Error(`couldn't prepare claude's settings: ${errorText(error)}`);
    }
    try {
      const request = JSON.stringify({
        type: "control_request",
        request_id: REQUEST_ID,
        request: { subtype: "get_usage", skip_behaviors: true },
      });
      let reading: QuotaReading | null = null;
      let failure: string | null = null;
      const result = await this.#run({
        spec: {
          program,
          args: [
            "--print",
            "--output-format",
            "stream-json",
            "--verbose",
            "--input-format",
            "stream-json",
            "--no-session-persistence",
            "--strict-mcp-config",
            "--settings",
            settingsPath,
          ],
          cwd: this.#locations.tempDir,
          env: this.#probeEnv(),
        },
        input: `${request}\n`,
        timeoutMs: this.#probeTimeoutMs,
        onLine: (line) => {
          let message: unknown;
          try {
            message = JSON.parse(line);
          } catch {
            return false;
          }
          if (!isRecord(message) || message.type !== "control_response") return false;
          const response = message.response;
          if (!isRecord(response)) return false;
          const id =
            typeof response.request_id === "string"
              ? response.request_id
              : typeof message.request_id === "string"
                ? message.request_id
                : null;
          if (id !== REQUEST_ID) return false;
          if (response.subtype === "error") {
            failure = `claude couldn't report its plan limits: ${errorReason(response.error)}`;
            return true;
          }
          reading = parseClaudeUsage(response.response, this.#now());
          if (!reading) failure = "claude has no plan limits to report";
          return true;
        },
      });
      if (reading) return reading;
      if (failure) throw new Error(failure);
      if (result.timedOut) throw new Error("claude did not answer in time");
      const detail = result.stderr.trim();
      throw new Error(detail ? `claude closed without answering: ${detail}` : "claude closed without answering");
    } finally {
      await fs.rm(settingsPath, { force: true }).catch(() => {});
    }
  }
}
