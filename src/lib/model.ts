import type { CSSProperties } from "react";
import type { ActiveSessionInfo, BorrowedGrant, DashboardSnapshot, Ends, Grant, GrantPolicy, PlanWindow, ProviderQuota, QuotaWindow, Recipient } from "../types";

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

/** "5 minutes", "2 hours", "7 days". */
export function durationText(secs: number): string {
  if (secs < 3600) return plural(Math.max(1, Math.round(secs / 60)), "minute");
  if (secs % 86_400 === 0) return plural(secs / 86_400, "day");
  if (secs >= 86_400) {
    const days = Number((secs / 86_400).toFixed(1));
    if (Math.abs(days * 86_400 - secs) <= 1800) return plural(days, "day");
  }
  return plural(Number((secs / 3600).toFixed(1)), "hour");
}

/** "Claude Code, OpenCode and Goose". */
export const joinNames = (names: string[]) =>
  names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;

/* Shares of a plan */

export const WINDOW_SECS: Record<PlanWindow, number> = { session: 18_000, weekly: 604_800 };
export const windowName = (window: PlanWindow) => (window === "session" ? "5-hour limit" : "weekly limit");

/** The plan's own 5-hour or weekly limit, if it could be read. */
export function planWindow(quota: ProviderQuota | null | undefined, window: PlanWindow): QuotaWindow | undefined {
  const match = window === "session" ? /^five_hour$|rolling|session/ : /^seven_day$|weekly/;
  return quota?.windows.find((w) => match.test(w.id));
}

/** Whether something shared is over too soon to speak of "every" limit. */
export const isOnce = (ends: Ends | null, window: PlanWindow) =>
  ends?.kind === "reset" ? ends.window === window : ends?.kind === "after" && ends.secs <= WINDOW_SECS[window];

/** Rounded, except that something left never reads as nothing. */
export const percentText = (value: number) => (value > 0 && value < 1 ? "<1%" : `${Math.round(value)}%`);

/** What is left once this much is used. Never nothing while there is some, and never all of it once some is gone. */
export function percentLeft(used: number): number {
  const left = Math.max(0, 100 - used);
  if (left > 0 && left < 1) return left;
  return left < 100 ? Math.min(99, Math.round(left)) : 100;
}

/** "20% of every 5-hour limit". A code that ends before a second window starts (`once`) says "the" instead of "every". */
export function shareText(policy: Pick<GrantPolicy, "mode" | "planShare" | "maxCostUsd" | "maxTokens" | "windowSecs">, once = false): string {
  const { planShare } = policy;
  if (planShare) {
    return `${percentText(planShare.percent)} of ${once ? "the" : "every"} ${windowName(planShare.window)}`;
  }
  const caps = [policy.maxCostUsd ? usdShort(policy.maxCostUsd) : null, policy.maxTokens ? `${compactTokens(policy.maxTokens)} tokens` : null].filter(Boolean);
  if (policy.mode === "lenderSafetyFloor" || !caps.length) return "No cap of its own";
  return `${caps.join(" or ")} ${everyWindow(policy.windowSecs)}`;
}

export function expiryText(expiresAt: string | number | null | undefined, now: number): string {
  if (!expiresAt) return "No end";
  const left = (typeof expiresAt === "number" ? expiresAt : Date.parse(expiresAt)) - now;
  return left <= 0 ? "Ended" : `In ${countdown(left)}`;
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

export function friendColor(name: string): CSSProperties {
  const key = nameKey(name);
  if (!(key in remembered)) {
    remembered[key] = Object.keys(remembered).length;
    try {
      localStorage.setItem(COLOR_KEY, JSON.stringify(remembered));
    } catch {
      /* Colors just start over next time. */
    }
  }
  return paint(PALETTE[remembered[key] % PALETTE.length]);
}

/** The color a name has, or would get if a code were created for it now. */
export function previewColor(name: string): CSSProperties {
  const index = remembered[nameKey(name)] ?? Object.keys(remembered).length;
  return paint(PALETTE[index % PALETTE.length]);
}

/* Grants you issued */

export type Limit =
  | { kind: "usd"; cap: number; left: number }
  | { kind: "tokens"; cap: number; left: number }
  /** Both in points of the lender's own plan limit. */
  | { kind: "plan"; window: PlanWindow; cap: number; left: number }
  | { kind: "open" };

type Stopped = "revoked" | "expired" | "paused" | "used-up" | "drained" | "unreadable" | "floor";

/** One code you made, or one share you sent to people in a squad. It can cover several tools. */
export interface Friend {
  /** The id of the code's first grant. */
  id: string;
  codeId: string | null;
  name: string;
  /** All the tools in words, like "Claude Code and OpenCode". */
  tool: string;
  tools: string[];
  color: CSSProperties;
  spent: number;
  tokens: number;
  turns: number;
  limit: Limit;
  /** What the code gives, like "20% of every 5-hour limit". */
  share: string;
  floor: number | null;
  maxTokens: number | null;
  windowSecs: number | null;
  /** Null when the limit never resets or its window has already run out. */
  resetsAt: number | null;
  expiresAt: number | null;
  createdAt: number;
  /** Who it was sent to, or null for a code. */
  to: Recipient[] | null;
  /** Sent to everyone in a squad, who all draw from this one amount. */
  everyone: boolean;
  squadId: string | null;
  /** How long it lasts once someone accepts, until they do. */
  startSecs: number | null;
  /** Revoked or expired: it is over either way. */
  revoked: boolean;
  session: ActiveSessionInfo | null;
  /** Why the friend can't start a turn right now, or null if they can. */
  stopped: Stopped | null;
  status: string;
}

/** What you have left on the plan behind one tool: measured if possible, else what you typed in. */
export const remainingOn = (data: DashboardSnapshot, providerId: string): number | null =>
  data.providerQuotas[providerId]?.remainingPct ?? data.lenderRemainingPct ?? null;

export const floorOf = (policy: GrantPolicy) =>
  policy.mode === "perFriendBudget" ? null : (policy.lenderMinRemainingPct ?? null);

function budgetOf(policy: GrantPolicy, spent: number, tokens: number): Limit {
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

export const STALE_QUOTA_MS = 15 * 60_000;
/** A reading with plenty left on every limit can't turn into an empty plan quickly, so it stays fresh longer. */
const PLENTY_LEFT_PERCENT = 25;
const PLENTY_STALE_QUOTA_MS = 60 * 60_000;

export function isQuotaStale(quota: ProviderQuota, now: number): boolean {
  const plenty = quota.windows.every((w) => w.usedPercent <= 100 - PLENTY_LEFT_PERCENT);
  return now - Date.parse(quota.checkedAt) > (plenty ? PLENTY_STALE_QUOTA_MS : STALE_QUOTA_MS);
}

const past = (at: string | null | undefined, now: number) => !!at && Date.parse(at) <= now;

/** What is left of a plan share on one tool, or null if that tool's limit can't be read. */
function planLeft(grant: Grant, data: DashboardSnapshot, now: number): { left: number; unused: number; resetsAt: number | null } | null {
  const share = grant.policy.planShare!;
  const quota = data.providerQuotas[grant.localProviderId];
  const plan = planWindow(quota, share.window);
  if (!quota || !plan) return null;
  const stale = isQuotaStale(quota, now);
  const used = past(grant.usage.planResetsAt, now) ? 0 : (grant.usage.planUsedPct ?? 0);
  // Nobody can use more than the plan itself has left. Never assume 100% from a stale reading.
  const remaining = !stale && past(plan.resetsAt, now) ? 100 : 100 - plan.usedPercent;
  return {
    left: Math.max(0, Math.min(share.percent - used, remaining)),
    unused: share.percent - used,
    resetsAt: plan.resetsAt && !past(plan.resetsAt, now) ? Date.parse(plan.resetsAt) : null,
  };
}

const REASONS: Record<Stopped, string> = {
  revoked: "Access ended",
  expired: "Time ran out",
  paused: "Paused by you",
  "used-up": "Limit reached",
  drained: "Your own plan ran out",
  unreadable: "Can't read your plan",
  floor: "Stopped to save your plan",
};

/** One friend card from the grants that share a code. */
function toFriend(grants: Grant[], data: DashboardSnapshot, now: number): Friend {
  const [first] = grants;
  const { policy } = first;
  const share = policy.planShare ?? null;
  const windowMs = (policy.windowSecs ?? 0) * 1000;

  const usage = grants.map((g) => {
    const end = windowMs ? Date.parse(g.usage.windowStartedAt) + windowMs : null;
    const over = end !== null && end <= now;
    return { spent: over ? 0 : g.usage.usedCostUsd, tokens: over ? 0 : g.usage.usedTokens, turns: over ? 0 : g.usage.turns, end: over ? null : end };
  });
  const sum = (key: "spent" | "tokens" | "turns") => usage.reduce((total, u) => total + u[key], 0);
  const [spent, tokens, turns] = [sum("spent"), sum("tokens"), sum("turns")];
  const budget = budgetOf(policy, spent, tokens);
  const floor = floorOf(policy);
  // Tools on one code can end at different times.
  const ended = (g: Grant) => past(g.policy.expiresAt, now);
  const ends = grants.map((g) => (g.policy.expiresAt ? Date.parse(g.policy.expiresAt) : Infinity));
  const lastEnd = Math.max(...ends);

  const tools = grants.map((grant) => {
    const plan = share ? planLeft(grant, data, now) : null;
    const remaining = remainingOn(data, grant.localProviderId);
    let stopped: Stopped | null = null;
    if (grant.revoked) stopped = "revoked";
    else if (ended(grant)) stopped = "expired";
    else if (!data.lendingEnabled) stopped = "paused";
    else if (budget.kind !== "open" && budget.left <= 0) stopped = "used-up";
    else if (share && !plan) stopped = "unreadable";
    else if (plan && plan.unused <= 0) stopped = "used-up";
    else if ((plan && plan.left <= 0) || (data.providerQuotas[grant.localProviderId]?.remainingPct ?? 100) <= 0) stopped = "drained";
    else if (floor !== null && remaining !== null && remaining <= floor) stopped = "floor";
    return { plan, stopped };
  });

  // The tightest tool that still works, or the tightest of all once none do.
  const working = tools.filter((t) => !t.stopped);
  const tightest = (working.length ? working : tools).reduce<number | null>((low, t) => (t.plan && (low === null || t.plan.left < low) ? t.plan.left : low), null);
  const stopped = working.length ? null : tools[0].stopped;
  const earliest = (times: (number | null)[]) => times.reduce<number | null>((low, at) => (at !== null && (low === null || at < low) ? at : low), null);
  const direct = first.direct ?? null;
  const name = nameOf(first, data);
  const names = grants.map((g) => data.localProviders.find((p) => p.id === g.localProviderId)?.displayName ?? ownedLabel(g.label, g.lenderName));
  const session = data.activeSessions.find((s) => grants.some((g) => g.id === s.grantId)) ?? null;

  return {
    id: first.id,
    codeId: first.codeId ?? null,
    name,
    tool: joinNames(names),
    tools: names,
    color: friendColor(name),
    spent,
    tokens,
    turns,
    limit: share ? { kind: "plan", window: share.window, cap: share.percent, left: tightest ?? 0 } : budget,
    share: shareText(policy),
    floor,
    maxTokens: policy.maxTokens && policy.maxTokens > 0 ? policy.maxTokens : null,
    windowSecs: share ? WINDOW_SECS[share.window] : (policy.windowSecs ?? null),
    resetsAt: earliest(share ? tools.map((t) => t.plan?.resetsAt ?? null) : usage.map((u) => u.end)),
    expiresAt: lastEnd === Infinity ? null : lastEnd,
    createdAt: Date.parse(first.createdAt),
    to: direct?.to ?? null,
    everyone: direct?.everyone === true,
    squadId: direct?.squadId ?? null,
    startSecs: direct?.startSecs ?? null,
    revoked: grants.every((g) => g.revoked || ended(g)),
    session,
    stopped,
    status: stopped ? REASONS[stopped] : session ? "Running now" : "Not running",
  };
}

export function nameOf(grant: Grant, data: DashboardSnapshot): string {
  const { direct } = grant;
  if (!direct) return grant.borrowerName;
  if (direct.everyone) return data.squads.length > 1 && grant.borrowerName !== "Everyone" ? `Everyone in ${grant.borrowerName}` : "Everyone";
  // They may have changed their name since.
  const [to] = direct.to;
  const known = data.squads.flatMap((squad) => squad.members).find((member) => member.peerId === to?.peerId);
  return known?.name ?? to?.name ?? grant.borrowerName;
}

/** Everything you share now or shared before, oldest first. Squad pools from old versions are left out. */
export function friendsFrom(data: DashboardSnapshot, now: number): Friend[] {
  const codes = new Map<string, Grant[]>();
  for (const grant of data.issuedGrants) {
    if (grant.squadId) continue;
    const key = grant.codeId ?? grant.id;
    codes.set(key, [...(codes.get(key) ?? []), grant]);
  }
  return [...codes.values()].map((grants) => toFriend(grants, data, now)).sort((a, b) => a.createdAt - b.createdAt);
}

/** The same for the live tile, with whoever is running on what everyone shares under their own name. */
export function running(data: DashboardSnapshot, friends: Friend[]): Friend[] {
  return friends.flatMap((friend) => {
    if (!friend.everyone) return [friend];
    const ids = new Set(data.issuedGrants.filter((g) => (g.codeId ?? g.id) === (friend.codeId ?? friend.id)).map((g) => g.id));
    const sessions = data.activeSessions.filter((session) => ids.has(session.grantId));
    if (!sessions.length) return [friend];
    return sessions.map((session) => ({ ...friend, id: `live-${session.sessionId}`, name: session.borrowerName, color: friendColor(session.borrowerName), session }));
  });
}

/** Whether nobody it was sent to wants it, so it promises nothing. */
export const isRefused = (grant: Grant) => !!grant.direct && grant.direct.to.every((to) => to.answer === "declined");

/** "Jonas's Claude Code" becomes "Claude Code". */
export function ownedLabel(label: string, owner: string): string {
  const prefix = `${owner}'s `;
  return label.startsWith(prefix) ? label.slice(prefix.length) : label;
}

/** The headline number for a grant, what it counts, and the words that follow: "19%", "left", "of the 30% you shared". */
export function headline(friend: Friend): { value: string; unit: string; caption: string } {
  const { limit } = friend;
  if (limit.kind === "usd") return { value: usd(limit.left), unit: "left", caption: `of the ${usdShort(limit.cap)} you shared` };
  if (limit.kind === "plan") {
    const caption = `of the ${percentText(limit.cap)} you shared from your ${windowName(limit.window)}`;
    return friend.stopped === "unreadable" ? { value: "?", unit: "left", caption } : { value: percentText(limit.left), unit: "left", caption };
  }
  if (limit.kind === "tokens") return { value: compactTokens(limit.left), unit: "tokens left", caption: `of the ${compactTokens(limit.cap)} you shared` };
  return { value: usd(friend.spent), unit: "spent", caption: "with no cap" };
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
  /** What the code gives, like "20% of every 5-hour limit". */
  share: string;
  expiresAt: number | null;
  source: BorrowedGrant;
}

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function toBorrowed(source: BorrowedGrant, now: number, using: string[]): Borrowed {
  const { ticket, quota, direct } = source;
  const remaining = quota.lenderRemainingPct ?? null;
  const floor = quota.policyMode === "perFriendBudget" ? null : (quota.lenderFloorPct ?? null);
  const paused = quota.paused === true;
  const neverReached = !quota.online && !paused && remaining === null && !quota.resetsAt;
  // A paused lender answers "offline, 100% used", which says nothing about what is really left.
  const unknown = neverReached || (paused && quota.usedPercent >= 100) || (!quota.online && quota.usedPercent >= 100);
  const used = quota.usedPercent >= 100;
  const atFloor = floor !== null && remaining !== null && remaining <= floor;
  const resetsAt = quota.resetsAt ? Date.parse(quota.resetsAt) : null;

  const end = quota.expiresAt ?? ticket.policy.expiresAt;
  const expired = past(end, now);
  const over = quota.revoked || expired;

  let status = "Ready to use";
  if (quota.revoked) status = "Access ended";
  else if (expired) status = "Time ran out";
  else if (paused) status = "Sharing paused";
  else if (neverReached) status = "Not reached yet";
  else if (!quota.online) status = quota.paused === false ? "Peer offline" : "Offline or paused";
  else if (used) status = remaining !== null && remaining <= 0 ? "Their plan ran out" : atFloor ? "Stopped to save their plan" : "Limit reached";

  const ready = status === "Ready to use";
  if (ready && using.includes(ticket.grantId)) status = "You're on it now";
  const left = over || unknown ? null : percentLeft(quota.usedPercent);

  let caption = "left for you to use";
  if (quota.revoked) caption = "They ended this";
  else if (expired) caption = "This ran out";
  else if (paused) caption = left === null ? "They paused sharing" : "left when paused";
  else if (left === null) caption = "Nothing to show yet";
  else if (!quota.online) caption = "left when last seen";

  return {
    id: ticket.grantId,
    // Keeps the "(2)" T3 Code shows for a second person with that name.
    name: direct ? ticket.displayName.replace(new RegExp(`'s ${escaped(direct.tool)}$`), "") : ticket.lenderName,
    tool: direct?.tool ?? ownedLabel(ticket.displayName, ticket.lenderName),
    color: friendColor(ticket.lenderName),
    ready,
    left,
    caption,
    status,
    resetsAt: over || !resetsAt || resetsAt <= now ? null : resetsAt,
    theirQuota: remaining === null ? "Unknown" : `${Math.round(remaining)}%${floor === null ? "" : `. They stop you at ${Math.round(floor)}%`}`,
    share: shareText({ ...ticket.policy, planShare: quota.planShare ?? ticket.policy.planShare }),
    expiresAt: end ? Date.parse(end) : null,
    source,
  };
}

export function borrowedReset(b: Borrowed, now: number): string {
  if (b.resetsAt) return countdown(b.resetsAt - now);
  if (b.source.quota.revoked || (b.expiresAt !== null && b.expiresAt <= now)) return "Never";
  const { planShare, windowSecs } = b.source.ticket.policy;
  if (!planShare && !windowSecs) return "Never";
  return b.source.quota.online ? "On next use" : "Unknown";
}

/* Your own quota */

/** The tools worth showing a quota for: measured ones and ones friends can use. Tightest first. */
export function quotaTools(data: DashboardSnapshot, now = Date.now()) {
  const lent = new Set(data.issuedGrants.filter((g) => isLive(g, now)).map((g) => g.localProviderId));
  const tools = data.localProviders.filter((p) => p.enabled && (lent.has(p.id) || data.providerQuotas[p.id]));
  return (tools.length ? tools : data.localProviders.slice(0, 1)).sort(
    (a, b) => Number(lent.has(b.id)) - Number(lent.has(a.id)) || (remainingOn(data, a.id) ?? 100) - (remainingOn(data, b.id) ?? 100),
  );
}

function ageText(checkedAt: string, now: number): string {
  const minutes = Math.max(0, Math.floor((now - Date.parse(checkedAt)) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

export function readBy(quota: ProviderQuota, tool: string, now: number): string {
  return `Read by ${quota.source === "t3Code" ? "T3 Code" : tool} ${ageText(quota.checkedAt, now)}`;
}

export function readByShort(quota: ProviderQuota, tool: string, now: number): string {
  return `${quota.source === "t3Code" ? "T3 Code" : tool} · ${ageText(quota.checkedAt, now)}`;
}

export interface FloorRange {
  low: number;
  high: number;
  /** Codes that can still be used. */
  codes: number;
  /** How many of them watch your remaining quota at all. */
  guarded: number;
}

const isLive = (grant: Grant, now = Date.now()) => !grant.revoked && !isRefused(grant) && !past(grant.policy.expiresAt, now);

export function floorRange(data: DashboardSnapshot, providerId: string, now = Date.now()): FloorRange {
  const live = data.issuedGrants.filter((g) => isLive(g, now) && g.localProviderId === providerId);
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
