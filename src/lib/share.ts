// One budget, seen as a percent of each plan limit. A share is saved as a percent of the week;
// the other limits are that same amount converted.
import { planWindow } from "./model";
import type { ProviderQuota } from "../types";

export type Tool = "claude" | "opencode";
export type Window = "session" | "weekly" | "monthly";

const NAMES: Record<Window, { name: string; short: string }> = {
  session: { name: "5-hour", short: "5-hour limit" },
  weekly: { name: "Weekly", short: "week" },
  monthly: { name: "Monthly", short: "month" },
};

const WINDOWS: Record<Tool, Window[]> = { claude: ["session", "weekly"], opencode: ["session", "weekly", "monthly"] };

/** 10% of a month is 20% of a week and 50% of a 5-hour window. */
const OPENCODE: Record<Window, number> = { session: 5, weekly: 2, monthly: 1 };

/** One week of Claude Pro is 7.9 full 5-hour windows. Measured from T3 Code's meter readings, Dec 2026. */
const CLAUDE: Record<Window, number> = { session: 7.9, weekly: 1, monthly: 0 };

const POINTS: Record<Tool, Record<Window, number>> = { claude: CLAUDE, opencode: OPENCODE };

export const convert = (tool: Tool, percent: number, from: Window, to: Window) => (percent * POINTS[tool][to]) / POINTS[tool][from];

export interface Limit {
  id: Window;
  name: string;
  short: string;
  /** Percent of the limit still unused. Null when there is no reading. */
  left: number | null;
  resetsAt: number | null;
}

const MONTH_ID = "go_monthly";

export function limitsFor(tool: Tool, quota: ProviderQuota | null | undefined, now: number): Limit[] {
  return WINDOWS[tool].map((id) => {
    const seen = id === "monthly" ? quota?.windows.find((w) => w.id === MONTH_ID) : planWindow(quota, id);
    const resetsAt = seen?.resetsAt ? Date.parse(seen.resetsAt) : null;
    const left = !seen ? null : resetsAt !== null && resetsAt <= now ? 100 : Math.max(0, 100 - seen.usedPercent);
    return { id, ...NAMES[id], left, resetsAt };
  });
}

/** The tightest of `limits`, as points of the week. */
function tightest(tool: Tool, limits: Limit[]): { percent: number; by: Limit } | null {
  let low: { percent: number; by: Limit } | null = null;
  for (const by of limits) {
    if (by.left === null) continue;
    const percent = convert(tool, by.left, by.id, "weekly");
    if (!low || percent < low.percent) low = { percent, by };
  }
  return low;
}

/** The most of a week that can be given: what the limits that don't refill today still hold. */
export function ceiling(tool: Tool, limits: Limit[]): { percent: number; by: Limit | null } {
  const low = tightest(tool, limits.filter((l) => l.id !== "session"));
  return low && low.percent < 100 ? low : { percent: 100, by: null };
}

/** What a friend with this much of a week left can really use before something stops them. */
export function usableNow(tool: Tool, weekly: number, limits: Limit[]): { percent: number; heldBy: Limit | null } {
  const low = tightest(tool, limits);
  return low && low.percent < weekly ? { percent: low.percent, heldBy: low.by } : { percent: weekly, heldBy: null };
}

export const pct = (value: number) => (value > 0 && value < 1 ? "<1%" : `${Math.round(value)}%`);

export function until(at: number, now: number): string {
  const minutes = Math.max(0, Math.round((at - now) / 60_000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  return days ? `${days}d ${hours}h` : hours ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
}

export const toolOf = (kind: string | undefined): Tool | null => (kind === "claudeCode" ? "claude" : kind === "openCode" ? "opencode" : null);
