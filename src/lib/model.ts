import type { CSSProperties } from "react";
import type { ActiveSessionInfo, BorrowedGrant, DashboardSnapshot, Grant, GrantPolicy, ProviderQuota } from "../types";

export const DEFAULT_FLOOR = 30;

/* Formatting */

export function usd(value: number): string {
  const digits = Math.abs(value) >= 1000 ? 0 : 2;
  return `$${value.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

/** Caps are usually whole dollars, so "$15" reads better than "$15.00". */
export const usdShort = (value: number) =>
  Number.isInteger(value) ? `$${value.toLocaleString("en-US")}` : usd(value);

export const signedUsd = (value: number) => `${value < -0.004 ? "−" : value > 0.004 ? "+" : ""}${usd(Math.abs(value))}`;

export function compactTokens(value: number): string {
  if (value >= 1_000_000) return `${trimZeros((value / 1_000_000).toFixed(2))}M`;
  if (value >= 1_000) return `${trimZeros((value / 1_000).toFixed(1))}K`;
  return String(value);
}

const trimZeros = (text: string) => text.replace(/\.?0+$/, "");

export function countdown(ms: number): string {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h ${String(minutes % 60).padStart(2, "0")}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

export function elapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  if (minutes >= 60) return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
  return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
}

export function everyWindow(windowSecs: number | null | undefined): string {
  if (!windowSecs) return "in total";
  if (windowSecs === 86_400) return "every day";
  if (windowSecs % 86_400 === 0) return `every ${windowSecs / 86_400} days`;
  const hours = Number((windowSecs / 3600).toFixed(1));
  return hours === 1 ? "every hour" : `every ${hours} hours`;
}

/* Friend colors: one per typed name, remembered so a friend keeps theirs. */

const PALETTE = ["lime", "sky", "lilac", "coral", "teal", "yellow", "pink"] as const;
const COLOR_KEY = "tokenshare.colors";
const remembered: Record<string, number> = readColors();

function readColors(): Record<string, number> {
  try {
    return JSON.parse(localStorage.getItem(COLOR_KEY) ?? "{}") ?? {};
  } catch {
    return {};
  }
}

const paint = (name: string) => ({ "--a": `var(--${name})`, "--b": `var(--${name}-2)` }) as CSSProperties;
const nameKey = (name: string) => name.trim().toLowerCase();

export const YOUR_COLOR = paint("you");

export function colorName(name: string): string {
  const key = nameKey(name);
  if (!(key in remembered)) {
    remembered[key] = Object.keys(remembered).length;
    try {
      localStorage.setItem(COLOR_KEY, JSON.stringify(remembered));
    } catch {
      /* Colors just start over next time. */
    }
  }
  return PALETTE[remembered[key] % PALETTE.length];
}

export const friendColor = (name: string) => paint(colorName(name));

/** The color a name has, or would get if a code were created for it now. */
export function previewColor(name: string): CSSProperties {
  const index = remembered[nameKey(name)] ?? Object.keys(remembered).length;
  return paint(PALETTE[index % PALETTE.length]);
}

/* Grants you issued */

export type Limit =
  | { kind: "usd"; cap: number; left: number }
  | { kind: "tokens"; cap: number; left: number }
  | { kind: "open" };

export interface Friend {
  id: string;
  name: string;
  tool: string;
  color: CSSProperties;
  spent: number;
  tokens: number;
  turns: number;
  limit: Limit;
  floor: number | null;
  windowSecs: number | null;
  /** Null when the grant never resets or its window has already run out. */
  resetsAt: number | null;
  createdAt: number;
  revoked: boolean;
  session: ActiveSessionInfo | null;
  /** Why the friend can't start a turn right now, or null if they can. */
  stopped: "revoked" | "paused" | "used-up" | "floor" | null;
  status: string;
}

/** What you have left on the plan behind one tool: measured if possible, else what you typed in. */
export const remainingOn = (data: DashboardSnapshot, providerId: string): number | null =>
  data.providerQuotas[providerId]?.remainingPct ?? data.lenderRemainingPct ?? null;

export const floorOf = (policy: GrantPolicy) =>
  policy.mode === "perFriendBudget" ? null : (policy.lenderMinRemainingPct ?? null);

function limitOf(policy: GrantPolicy, spent: number, tokens: number): Limit {
  if (policy.mode === "lenderSafetyFloor") return { kind: "open" };
  const usdCap = policy.maxCostUsd && policy.maxCostUsd > 0 ? policy.maxCostUsd : null;
  const tokenCap = policy.maxTokens && policy.maxTokens > 0 ? policy.maxTokens : null;
  // With both caps set, show whichever is closer to running out.
  if (tokenCap && (!usdCap || tokens / tokenCap > spent / usdCap)) {
    return { kind: "tokens", cap: tokenCap, left: Math.max(0, tokenCap - tokens) };
  }
  if (usdCap) return { kind: "usd", cap: usdCap, left: Math.max(0, usdCap - spent) };
  return { kind: "open" };
}

export function toFriend(grant: Grant, data: DashboardSnapshot, now: number): Friend {
  const windowSecs = grant.policy.windowSecs ?? null;
  const windowEnd = windowSecs ? Date.parse(grant.usage.windowStartedAt) + windowSecs * 1000 : null;
  const expired = windowEnd !== null && windowEnd <= now;
  const spent = expired ? 0 : grant.usage.usedCostUsd;
  const tokens = expired ? 0 : grant.usage.usedTokens;
  const limit = limitOf(grant.policy, spent, tokens);
  const floor = floorOf(grant.policy);
  const session = data.activeSessions.find((s) => s.grantId === grant.id) ?? null;
  const remaining = remainingOn(data, grant.localProviderId);

  let stopped: Friend["stopped"] = null;
  if (grant.revoked) stopped = "revoked";
  else if (!data.lendingEnabled) stopped = "paused";
  else if (limit.kind !== "open" && limit.left <= 0) stopped = "used-up";
  else if (floor !== null && remaining !== null && remaining <= floor) stopped = "floor";

  const reason = { revoked: "Access ended", paused: "Paused by you", "used-up": "Limit reached", floor: "Stopped at your floor" };
  const status = stopped ? reason[stopped] : session ? "Running now" : "Not running";

  return {
    id: grant.id,
    name: grant.borrowerName,
    tool: data.localProviders.find((p) => p.id === grant.localProviderId)?.displayName ?? ownedLabel(grant.label, grant.lenderName),
    color: friendColor(grant.borrowerName),
    spent,
    tokens,
    turns: expired ? 0 : grant.usage.turns,
    limit,
    floor,
    windowSecs,
    resetsAt: expired ? null : windowEnd,
    createdAt: Date.parse(grant.createdAt),
    revoked: grant.revoked,
    session,
    stopped,
    status,
  };
}

/** "Jonas's Claude Code" becomes "Claude Code". */
export function ownedLabel(label: string, owner: string): string {
  const prefix = `${owner}'s `;
  return label.startsWith(prefix) ? label.slice(prefix.length) : label;
}

/** The headline number for a grant, and the words that follow it. */
export function headline(friend: Friend): { value: string; caption: string } {
  const { limit } = friend;
  if (limit.kind === "usd") return { value: usd(limit.left), caption: `left of ${usdShort(limit.cap)}` };
  if (limit.kind === "tokens") return { value: compactTokens(limit.left), caption: `tokens left of ${compactTokens(limit.cap)}` };
  return { value: usd(friend.spent), caption: "spent, no cap" };
}

export function resetText(resetsAt: number | null, windowSecs: number | null, now: number): string {
  if (!windowSecs) return "Never";
  return resetsAt ? countdown(resetsAt - now) : "On next use";
}

/* Grants you borrowed */

export interface Borrowed {
  id: string;
  name: string;
  tool: string;
  color: CSSProperties;
  ready: boolean;
  /** Percent left for you, or null when the last answer doesn't tell us. */
  left: number | null;
  caption: string;
  status: string;
  resetsAt: number | null;
  theirQuota: string;
  source: BorrowedGrant;
}

export function toBorrowed(source: BorrowedGrant, now: number): Borrowed {
  const { ticket, quota } = source;
  const remaining = quota.lenderRemainingPct ?? null;
  const floor = quota.policyMode === "perFriendBudget" ? null : (quota.lenderFloorPct ?? null);
  const neverReached = !quota.online && remaining === null && !quota.resetsAt;
  // A paused lender answers "offline, 100% used", which says nothing about what is really left.
  const unknown = neverReached || (!quota.online && quota.usedPercent >= 100);
  const used = quota.usedPercent >= 100;
  const atFloor = floor !== null && remaining !== null && remaining <= floor;
  const resetsAt = quota.resetsAt ? Date.parse(quota.resetsAt) : null;

  let status = "Ready to use";
  if (quota.revoked) status = "Access ended";
  else if (neverReached) status = "Not reached yet";
  else if (!quota.online) status = "Offline or paused";
  else if (used) status = atFloor ? "At their floor" : "Limit reached";

  const ready = status === "Ready to use";
  const left = quota.revoked || unknown ? null : Math.max(0, Math.round(100 - quota.usedPercent));

  return {
    id: ticket.grantId,
    name: ticket.lenderName,
    tool: ownedLabel(ticket.displayName, ticket.lenderName),
    color: friendColor(ticket.lenderName),
    ready,
    left,
    caption: quota.revoked ? "They ended this code" : left === null ? "Nothing to show yet" : quota.online ? `left on ${ownedLabel(ticket.displayName, ticket.lenderName)}` : "left when last seen",
    status,
    resetsAt: quota.revoked || !resetsAt || resetsAt <= now ? null : resetsAt,
    theirQuota: remaining === null ? "Unknown" : `${Math.round(remaining)}%${floor === null ? "" : `, floor ${Math.round(floor)}%`}`,
    source,
  };
}

export function borrowedReset(b: Borrowed, now: number): string {
  if (b.resetsAt) return countdown(b.resetsAt - now);
  if (b.source.quota.revoked) return "Never";
  if (!b.source.ticket.policy.windowSecs) return "Never";
  return b.source.quota.online ? "On next use" : "Unknown";
}

/* Your own quota */

/** The tools worth showing a quota for: measured ones and ones friends can use. Tightest first. */
export function quotaTools(data: DashboardSnapshot) {
  const lent = new Set(data.issuedGrants.filter((g) => !g.revoked).map((g) => g.localProviderId));
  const tools = data.localProviders.filter((p) => p.enabled && (lent.has(p.id) || data.providerQuotas[p.id]));
  return (tools.length ? tools : data.localProviders.slice(0, 1)).sort(
    (a, b) => Number(lent.has(b.id)) - Number(lent.has(a.id)) || (remainingOn(data, a.id) ?? 100) - (remainingOn(data, b.id) ?? 100),
  );
}

export function readBy(quota: ProviderQuota, tool: string, now: number): string {
  const minutes = Math.floor((now - Date.parse(quota.checkedAt)) / 60_000);
  const ago = minutes < 1 ? "just now" : minutes < 60 ? `${minutes}m ago` : `${Math.floor(minutes / 60)}h ago`;
  return `From ${quota.source === "t3Code" ? "T3 Code" : tool} ${ago}`;
}

export interface FloorRange {
  low: number;
  high: number;
  /** Codes that can still be used. */
  codes: number;
  /** How many of them watch your remaining quota at all. */
  guarded: number;
}

export function floorRange(data: DashboardSnapshot, providerId: string): FloorRange {
  const live = data.issuedGrants.filter((g) => !g.revoked && g.localProviderId === providerId);
  const floors = live.map((g) => floorOf(g.policy)).filter((f): f is number => f !== null);
  if (!live.length) return { low: DEFAULT_FLOOR, high: DEFAULT_FLOOR, codes: 0, guarded: 0 };
  if (!floors.length) return { low: 0, high: 0, codes: live.length, guarded: 0 };
  return {
    low: floors.length < live.length ? 0 : Math.min(...floors),
    high: Math.max(...floors),
    codes: live.length,
    guarded: floors.length,
  };
}

export const plural = (count: number, one: string, many = `${one}s`) => `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;
