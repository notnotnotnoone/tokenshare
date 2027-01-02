// What you've promised friends of your own plan, drawn on its limits, and whether a limit will last.
// A share only caps a friend. Nothing is set aside for them, so your own use can run into it.
import type { CSSProperties } from "react";
import type { DashboardSnapshot, Pace, PlanWindow, ProviderQuota, QuotaWindow } from "../types";
import { countdown, friendColor, isRefused, joinNames, nameOf, percentLeft, percentText, planWindow, windowName } from "./model";
import { convert, type Tool, type Window } from "./share";

export interface Promised {
  name: string;
  color: CSSProperties;
  /** Points of the limit they may still use. */
  points: number;
}

/** What friends may still use of a limit, largest first. */
export function promisesOn(data: DashboardSnapshot, providerId: string, window: PlanWindow, now: number): Promised[] {
  const people = new Map<string, Promised>();
  for (const g of data.issuedGrants) {
    const share = g.policy.planShare;
    if (g.revoked || isRefused(g) || g.localProviderId !== providerId || share?.window !== window) continue;
    if (g.policy.expiresAt && Date.parse(g.policy.expiresAt) <= now) continue;
    const current = !g.usage.planResetsAt || Date.parse(g.usage.planResetsAt) > now;
    const points = Math.max(0, share.percent - (current ? (g.usage.planUsedPct ?? 0) : 0));
    if (points <= 0) continue;
    const name = nameOf(g, data);
    const known = people.get(name);
    if (known) known.points += points;
    else people.set(name, { name, color: friendColor(name), points });
  }
  return [...people.values()].sort((a, b) => b.points - a.points);
}

function windowLeft(w: QuotaWindow, stale: boolean, now: number): { left: number | null; fresh: boolean; pastReset: boolean; resetsAt: number | null } {
  const resetsAt = w.resetsAt ? Date.parse(w.resetsAt) : null;
  const pastReset = resetsAt !== null && resetsAt <= now;
  // Never assume 100% full from an old, unverified reading after a reset time has passed.
  const fresh = !stale && pastReset;
  const left = stale && pastReset ? null : fresh ? 100 : percentLeft(w.usedPercent);
  return { left, fresh, pastReset, resetsAt };
}

export interface LimitNow {
  kind: PlanWindow;
  left: number | null;
  fresh: boolean;
  pastReset: boolean;
  resetsAt: number | null;
  promises: Promised[];
  pace: Pace | undefined;
}

/** A plan's 5-hour and weekly limits, with what is promised of each. */
export function limitsNow(data: DashboardSnapshot, providerId: string, quota: ProviderQuota, stale: boolean, now: number): LimitNow[] {
  return (["session", "weekly"] as const).flatMap((kind) => {
    const window = planWindow(quota, kind);
    return window ? [{ kind, ...windowLeft(window, stale, now), promises: promisesOn(data, providerId, kind, now), pace: data.pace?.[providerId]?.[kind] }] : [];
  });
}

export const totalOf = (promises: Promised[]) => promises.reduce((sum, one) => sum + one.points, 0);

export type Bar = { kind: "yours" | "used" } | { kind: "promised" | "short"; color: CSSProperties };

/**
 * A limit as `count` bars. First what is free for you, then what friends may still use, in their colors.
 * Where that is more than is left, everyone is short by the same part of theirs, and those bars come last.
 */
export function limitBars(left: number, promises: Promised[], count: number): Bar[] {
  const total = totalOf(promises);
  const covered = Math.min(total, left);
  const owner = (part: number) => {
    let sum = 0;
    for (const one of promises) if ((sum += one.points / total) > part + 1e-9) return one.color;
    return promises[promises.length - 1].color;
  };
  return Array.from({ length: count }, (_, i): Bar => {
    const at = ((i + 0.5) * 100) / count;
    if (at < left - covered) return { kind: "yours" };
    if (at < left) return { kind: "promised", color: owner((at - left + covered) / covered) };
    if (at < total) return { kind: "short", color: owner((at - left) / (total - left)) };
    return { kind: "used" };
  });
}

/** This close to what you promised, it is worth saying so. */
const NEAR_POINTS = 5;
const SOON_MS: Record<PlanWindow, number> = { session: 60 * 60_000, weekly: 24 * 60 * 60_000 };

/** "pace" and "near" come before your own use runs into what you promised, "using" once it has. */
export interface PromiseWarning {
  kind: "over" | "using" | "near" | "pace";
  text: string;
}

export function promiseWarning(
  { window, left, resetsAt, promises, pace }: { window: PlanWindow; left: number; resetsAt: number | null; promises: Promised[]; pace: Pace | undefined },
  now: number,
): PromiseWarning | null {
  const total = totalOf(promises);
  if (total <= 0) return null;
  const limit = windowName(window);
  const names = joinNames(promises.map((one) => one.name));
  if (total > 100) return { kind: "over", text: `You've promised ${percentText(total)} of your ${limit}, more than all of it.` };
  const free = left - total;
  if (free <= -1) return { kind: "using", text: `You're using what you promised ${names}: ${percentText(total)} of your ${limit} is promised and ${percentText(left)} is left.` };
  if (free <= NEAR_POINTS) {
    return { kind: "near", text: `You have ${free < 1 ? "nothing" : `only ${percentText(free)}`} of your ${limit} left for yourself. After that you use what you promised ${names}.` };
  }
  // What friends use comes off their promise too, so only your own pace counts.
  const ms = pace && pace.yours > 0 ? (free / pace.yours) * 3_600_000 : Infinity;
  if (ms > SOON_MS[window] || (resetsAt !== null && now + ms >= resetsAt)) return null;
  return { kind: "pace", text: `At your pace you start using what you promised ${names} in about ${countdown(ms)} (${limit}).` };
}

const clock = (at: number, now: number) => {
  const sameDay = new Date(at).toDateString() === new Date(now).toDateString();
  return new Date(at).toLocaleString("en-US", { ...(sameDay ? {} : { weekday: "short" }), hour: "numeric", minute: "2-digit" });
};

/** "At this pace it runs out 4:10 PM, 1h 20m early". */
export function lastsText(pace: Pace | undefined, resetsAt: number | null, now: number): string {
  if (!pace || pace.status === "unknown") return "Not enough data yet to say if it will last";
  if (pace.status === "empty") return "Used up";
  if (pace.status === "idle") return "Not being used right now";
  if (pace.status === "lasts" || pace.at === null) return "Lasts until it resets at this pace";
  const early = resetsAt === null ? "" : `, ${countdown(Math.max(0, resetsAt - pace.at))} early`;
  return `At this pace it runs out ${clock(pace.at, now)}${early}`;
}

/** One share drawn on every limit: what each friend may still use, as points of that limit. */
export function linkedPromises(data: DashboardSnapshot, providerId: string, tool: Tool, window: Window, now: number): Promised[] {
  const people = new Map<string, number>();
  for (const g of data.issuedGrants) {
    const share = g.policy.planShare;
    if (g.revoked || isRefused(g) || g.localProviderId !== providerId || !share) continue;
    if (g.policy.expiresAt && Date.parse(g.policy.expiresAt) <= now) continue;
    const left = share.percent - (g.usage.planUsedPct ?? 0);
    if (left > 0) people.set(nameOf(g, data), (people.get(nameOf(g, data)) ?? 0) + convert(tool, left, share.window, window));
  }
  return [...people].map(([name, points]) => ({ name, color: friendColor(name), points })).sort((a, b) => b.points - a.points);
}
