// The lender's own plan limits, in the shapes T3 Code uses for them.
//
// TokenShare never touches OAuth login tokens to get these. It reads the snapshot T3 Code keeps
// on disk, asks the official `claude` CLI the same question T3 Code asks it, or asks OpenCode Go's
// usage endpoint with the API key OpenCode already keeps in auth.json (sent only in that request).
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { PlanWindow, ProviderKind, QuotaReading, QuotaWindow } from "../types";
import { clampUsed, parseMs, startedOver } from "./resets";

export { parseMs, startedOver, type ResetState } from "./resets";

/** Past this age a reading no longer tells us what is left; unknown must stay unknown. */
export const READING_MAX_AGE_MS = 15 * 60_000;
/** One with this much left on every limit can't turn into an empty plan quickly, so it counts for longer. */
const PLENTY_LEFT_PERCENT = 25;
const PLENTY_MAX_AGE_MS = 60 * 60_000;
const MAX_WINDOWS = 100;
export const MAX_CLOCK_SKEW_MS = 5 * 60_000;

const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i;

/** Accepts RFC3339 strings and Unix epoch seconds or milliseconds, returning UTC ISO. */
export function parseTime(value: unknown): string | null {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return null;
    const ms = value >= 1e11 ? value : value * 1000;
    if (!Number.isFinite(ms) || ms > 8.64e15) return null;
    return new Date(ms).toISOString();
  }
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (/^\d+(?:\.\d+)?$/.test(text)) return parseTime(Number(text));
  if (!RFC3339.test(text)) return null;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** Limits that only cover one model, or extra paid usage, don't stop the plan as a whole. */
export function coversWholePlan(windowId: string): boolean {
  const id = windowId.toLowerCase();
  if (id.startsWith("seven_day_") || id === "monthly_spend" || id.includes("extra_usage")) return false;
  const modelOrExtra =
    /(?:^|[^a-z0-9])(opus|sonnet|haiku|fable|mythos|gpt|gemini|flash|mini|pro|extra|overage|spend|credit|credits|addon)(?:[^a-z0-9]|$)/i;
  return !modelOrExtra.test(id);
}

/** Used percent, or zero once the reset time has passed. */
export function usedNow(window: QuotaWindow, nowMs: number): number {
  const reset = parseMs(window.resetsAt);
  if (reset !== null && reset <= nowMs) return 0;
  return clampUsed(window.usedPercent);
}

/** The whole-plan limit of one kind, whichever tool it came from. */
export function windowOf(reading: QuotaReading, kind: PlanWindow): QuotaWindow | undefined {
  return reading.windows.find((w) => {
    if (!coversWholePlan(w.id)) return false;
    const id = w.id.toLowerCase();
    if (kind === "session") {
      return (
        id === "five_hour" ||
        id.includes("rolling") ||
        id.includes("session") ||
        w.label.toLowerCase() === "session"
      );
    }
    return id === "seven_day" || id.includes("weekly");
  });
}

/** Points used on one limit since an earlier reading. After a reset, counts from zero. */
export function riseSince(reading: QuotaReading, before: QuotaReading, kind: PlanWindow): number {
  const is = windowOf(reading, kind);
  if (!is) return 0;
  const isUsed = clampUsed(is.usedPercent);
  const was = windowOf(before, kind);
  // A window omitted while idle and now present rose from zero.
  if (!was) return isUsed;
  const wasUsed = clampUsed(was.usedPercent);
  const readAt = parseMs(reading.checkedAt) ?? 0;
  if (
    startedOver(
      { resetsAt: was.resetsAt, usedPercent: wasUsed },
      { resetsAt: is.resetsAt, usedPercent: isUsed },
      readAt,
    )
  ) {
    return isUsed;
  }
  return Math.max(0, isUsed - wasUsed);
}

export interface EmptyUntil {
  /** Null when at least one empty limit's reset time is unknown. */
  resetsAt: string | null;
}

/** When a plan that has nothing left works again. Null while there is something left. */
export function emptyUntil(reading: QuotaReading, nowMs: number): EmptyUntil | null {
  const empty = reading.windows.filter((w) => coversWholePlan(w.id) && usedNow(w, nowMs) >= 100);
  if (empty.length === 0) return null;
  let latest = 0;
  for (const w of empty) {
    const at = parseMs(w.resetsAt);
    if (at === null) return { resetsAt: null };
    latest = Math.max(latest, at);
  }
  return { resetsAt: new Date(latest).toISOString() };
}

/** What is left on the tightest limit. Null when no window still describes the current one. */
export function remainingPct(reading: QuotaReading, nowMs: number): number | null {
  let used = 0;
  let current = 0;
  for (const w of reading.windows) {
    if (!coversWholePlan(w.id)) continue;
    const reset = parseMs(w.resetsAt);
    // A window past its reset counts as unused only while another window still applies.
    if (reset !== null && reset <= nowMs) continue;
    current++;
    used = Math.max(used, clampUsed(w.usedPercent));
  }
  if (current === 0) return null;
  return Math.min(100, Math.max(0, 100 - used));
}

function maxAgeOf(reading: QuotaReading): number {
  const plenty = reading.windows.every((w) => !coversWholePlan(w.id) || clampUsed(w.usedPercent) <= 100 - PLENTY_LEFT_PERCENT);
  return plenty ? PLENTY_MAX_AGE_MS : READING_MAX_AGE_MS;
}

/** A whole-plan limit whose window hasn't reset yet, even when the snapshot is old. */
export function currentWindowOf(reading: QuotaReading, kind: PlanWindow, nowMs: number): QuotaWindow | undefined {
  const checked = parseMs(reading.checkedAt);
  if (checked === null || checked - nowMs > MAX_CLOCK_SKEW_MS) return undefined;
  const window = windowOf(reading, kind);
  if (!window) return undefined;
  const reset = parseMs(window.resetsAt);
  if (reset !== null && reset <= nowMs) return undefined;
  if (reset !== null) return window;
  return isReadingCurrent(reading, nowMs) ? window : undefined;
}

/** Whether a reading is fresh enough and describes the window that is running now. */
export function isReadingCurrent(
  reading: QuotaReading,
  nowMs: number,
  maxAgeMs = maxAgeOf(reading),
): boolean {
  const checked = parseMs(reading.checkedAt);
  if (checked === null) return false;
  if (nowMs - checked > maxAgeMs) return false;
  if (checked - nowMs > MAX_CLOCK_SKEW_MS) return false;
  const windows = reading.windows.filter((w) => coversWholePlan(w.id));
  if (windows.length === 0) return false;
  return windows.some((w) => {
    const reset = parseMs(w.resetsAt);
    return reset === null || reset > nowMs;
  });
}

/**
 * What is left now, or null when the reading is too old or every window in it has ended.
 * A stale reading after a reset must never look like a full plan.
 */
export function remainingNow(
  reading: QuotaReading,
  nowMs: number,
  maxAgeMs = READING_MAX_AGE_MS,
): number | null {
  if (!isReadingCurrent(reading, nowMs, maxAgeMs)) return null;
  return remainingPct(reading, nowMs);
}

/** The driver name T3 Code gives a provider, when T3 Code can read its limits. */
export function t3Driver(kind: ProviderKind): string | null {
  if (kind === "claudeCode") return "claudeAgent";
  if (kind === "openCode") return "opencode";
  return null;
}

/** Where T3 Code keeps one snapshot file per provider (`~/.t3/caches`). */
export function t3ProviderCacheDir(
  env: Record<string, string | undefined> = process.env,
  home?: string,
): string | null {
  const override = env.T3CODE_HOME?.trim();
  if (override) return join(override, "caches");
  let folder = home;
  if (folder === undefined) {
    try {
      folder = homedir();
    } catch {
      return null;
    }
  }
  return folder ? join(folder, ".t3", "caches") : null;
}

const finiteNumber = z.number().refine(Number.isFinite);

const t3Window = z.object({
  id: z.string().min(1).max(128),
  label: z.string().max(200).optional(),
  usedPercent: finiteNumber,
  resetsAt: z.unknown().optional(),
});

const t3Snapshot = z.object({
  driver: z.string().max(100),
  instanceId: z.string().max(100).optional(),
  usageLimits: z.object({
    checkedAt: z.unknown(),
    windows: z.array(z.unknown()).max(MAX_WINDOWS),
  }),
});

/** Reads the limits out of one of T3 Code's provider snapshots. Null when it is for another provider or unreadable. */
export function parseT3Snapshot(snapshot: unknown, driver: string): QuotaReading | null {
  const parsed = t3Snapshot.safeParse(snapshot);
  if (!parsed.success) return null;
  const data = parsed.data;
  if (data.driver !== driver) return null;
  const checkedAt = parseTime(data.usageLimits.checkedAt);
  if (checkedAt === null) return null;
  const windows: QuotaWindow[] = [];
  for (const raw of data.usageLimits.windows) {
    const window = t3Window.safeParse(raw);
    if (!window.success) continue;
    const id = window.data.id;
    if (!coversWholePlan(id)) continue;
    windows.push({
      id,
      label: window.data.label ?? id,
      usedPercent: clampUsed(window.data.usedPercent),
      resetsAt: parseTime(window.data.resetsAt),
    });
  }
  if (windows.length === 0) return null;
  return { source: "t3Code", checkedAt, windows };
}

const claudeWindow = z.object({
  utilization: finiteNumber,
  resets_at: z.unknown().optional(),
});

/** Reads the answer to the `get_usage` control request that T3 Code sends to the `claude` CLI. */
export function parseClaudeUsage(response: unknown, nowMs: number): QuotaReading | null {
  if (!Number.isFinite(nowMs) || nowMs <= 0 || nowMs > 8.64e15) return null;
  const root = z.object({ rate_limits: z.unknown() }).safeParse(response);
  if (!root.success) return null;
  const limits = root.data.rate_limits;
  if (typeof limits !== "object" || limits === null || Array.isArray(limits)) return null;
  const record = limits as Record<string, unknown>;
  const windows: QuotaWindow[] = [];
  for (const [id, label] of [
    ["five_hour", "Session"],
    ["seven_day", "Weekly"],
  ] as const) {
    const raw = record[id];
    if (raw === undefined || raw === null) continue;
    const window = claudeWindow.safeParse(raw);
    if (!window.success) continue;
    windows.push({
      id,
      label,
      usedPercent: clampUsed(window.data.utilization),
      resetsAt: parseTime(window.data.resets_at),
    });
  }
  if (windows.length === 0) return null;
  return { source: "cli", checkedAt: new Date(nowMs).toISOString(), windows };
}

const openCodeLimit = z.object({
  percent: finiteNumber,
  resetsAt: z.unknown().optional(),
});

const openCodeUsage = z.object({
  usage: z.object({
    rolling: openCodeLimit,
    weekly: openCodeLimit,
    monthly: openCodeLimit.optional(),
  }),
});

/** Reads the answer to OpenCode Go's usage request, the same one T3 Code asks it for. */
export function parseOpenCodeUsage(response: unknown, nowMs: number): QuotaReading | null {
  if (!Number.isFinite(nowMs) || nowMs <= 0 || nowMs > 8.64e15) return null;
  const parsed = openCodeUsage.safeParse(response);
  if (!parsed.success) return null;
  const { rolling, weekly, monthly } = parsed.data.usage;
  const windows: QuotaWindow[] = [
    {
      id: "go_rolling",
      label: "Session",
      usedPercent: clampUsed(rolling.percent),
      resetsAt: parseTime(rolling.resetsAt),
    },
    {
      id: "go_weekly",
      label: "Weekly",
      usedPercent: clampUsed(weekly.percent),
      resetsAt: parseTime(weekly.resetsAt),
    },
  ];
  if (monthly) {
    windows.push({
      id: "go_monthly",
      label: "Monthly",
      usedPercent: clampUsed(monthly.percent),
      resetsAt: parseTime(monthly.resetsAt),
    });
  }
  return { source: "cli", checkedAt: new Date(nowMs).toISOString(), windows };
}
