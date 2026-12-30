// Sharing rules: creating grants, checking their policy limits, charging usage and judging
// whether a friend may start a turn. Every function is pure and takes `now` in milliseconds.
import {
  MAX_SECS,
  type BorrowedQuota,
  type Grant,
  type GrantPolicy,
  type GrantUsage,
  type PlanShare,
  type PlanWindow,
  type QuotaReading,
  type QuotaWindow,
} from "../types";
import { newSecret, randomHex, sanitizeT3Id } from "../util";

/** About a trillion dollars: enough to never trip a real budget, small enough to stay finite. */
const MAX_COST_USD = 1e12;
/** ISO dates cannot represent times past this (about year 275,760). */
const MAX_TIME_MS = 8.64e15;
const SAFE_INT = Number.MAX_SAFE_INTEGER;

export type DenyReason =
  | { kind: "lendingPaused" }
  | { kind: "grantRevoked" }
  | { kind: "expired" }
  | { kind: "planShareUsed"; share: PlanShare }
  | { kind: "planUsedUp"; window: PlanWindow }
  | { kind: "planEmpty" }
  | { kind: "planUnreadable" }
  | { kind: "costBudgetExceeded"; usedUsd: number; limitUsd: number }
  | { kind: "tokenBudgetExceeded"; usedTokens: number; limitTokens: number }
  | { kind: "lenderSafetyFloorReached"; remainingPct: number; floorPct: number }
  | { kind: "usageUnreadable" };

export type GrantDecision =
  | { allowed: true; effectiveUsedPercent: number }
  | { allowed: false; reason: DenyReason; effectiveUsedPercent: number };

export interface JudgeGrantInput {
  grant: Grant;
  /** Every issued grant, so a code's cap covers all its tools. Defaults to just this grant. */
  allGrants?: readonly Grant[];
  lendingEnabled: boolean;
  /** Lender's own remaining plan percentage (0..100), or null when unknown. */
  lenderRemainingPct: number | null;
  /** Last quota reading for the grant's local provider, or null when none. */
  reading: QuotaReading | null;
  now: number;
}

export interface JudgedGrant {
  decision: GrantDecision;
  quota: BorrowedQuota;
}

const denied = (reason: DenyReason): GrantDecision => ({
  allowed: false,
  reason,
  effectiveUsedPercent: 100,
});

/** A used percentage, failing closed to 100 when the value isn't a real number. */
function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 100;
  return Math.min(100, Math.max(0, value));
}

function parseMs(iso: string | null): number | null {
  if (iso == null) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function iso(ms: number): string {
  return new Date(Math.min(Math.max(ms, -MAX_TIME_MS), MAX_TIME_MS)).toISOString();
}

/** A window length in seconds, capped so date maths can never overflow. */
function windowSeconds(policy: GrantPolicy): number | null {
  const secs = policy.windowSecs;
  if (secs == null) return null;
  if (!Number.isFinite(secs) || secs <= 0) return null;
  return Math.min(secs, MAX_SECS);
}

function windowElapsed(grant: Grant, now: number): boolean {
  const secs = windowSeconds(grant.policy);
  if (secs == null) return false;
  const start = parseMs(grant.usage.windowStartedAt);
  if (start == null) return true;
  return now - start >= secs * 1000;
}

function cloneGrant(grant: Grant): Grant {
  return {
    ...grant,
    policy: {
      ...grant.policy,
      planShare: grant.policy.planShare ? { ...grant.policy.planShare } : null,
    },
    usage: { ...grant.usage },
  };
}

/** A T3 Code provider instance id. Long names keep the random suffix that tells grants apart. */
function providerInstanceId(lenderName: string, providerLabel: string, suffix: string): string {
  const prefix = sanitizeT3Id(`ts-${lenderName}-${providerLabel}`).slice(0, 57).replace(/-+$/, "");
  return `${prefix}-${suffix}`;
}

export function createGrant(
  lenderName: string,
  borrowerName: string,
  providerLabel: string,
  localProviderId: string,
  policy: GrantPolicy,
  now: number,
): Grant {
  const shortId = randomHex(16);
  const usage: GrantUsage = {
    usedCostUsd: 0,
    usedTokens: 0,
    turns: 0,
    windowStartedAt: iso(now),
    planUsedPct: 0,
    planResetsAt: null,
  };
  return {
    id: `grant-${shortId.slice(0, 12)}`,
    providerInstanceId: providerInstanceId(lenderName, providerLabel, shortId.slice(0, 6)),
    label: `${lenderName}'s ${providerLabel}`,
    lenderName,
    borrowerName,
    localProviderId,
    secret: newSecret(),
    policy: {
      ...policy,
      planShare: policy.planShare ? { ...policy.planShare } : null,
    },
    usage,
    revoked: false,
    createdAt: iso(now),
    codeId: null,
    squadId: null,
  };
}

export function isExpired(grant: Grant, now: number): boolean {
  const expiresAt = grant.policy.expiresAt;
  if (expiresAt == null) return false;
  const at = parseMs(expiresAt);
  // An unreadable expiry fails closed.
  return at == null || at <= now;
}

export function isLive(grant: Grant, now: number): boolean {
  return !grant.revoked && !isExpired(grant, now);
}

/** Whether a grant's fixed dollar/token cap is used up and will never refill. */
export function isPermanentlySpent(grant: Grant, all: readonly Grant[] = [], now = Date.now()): boolean {
  const { policy } = grant;
  if (policy.windowSecs != null || policy.planShare != null) return false;
  if (policy.mode !== "perFriendBudget" && policy.mode !== "combined") return false;
  const whole = withCodeUsage(grant, all, now);
  if (policy.maxCostUsd != null && (policy.maxCostUsd <= 0 || whole.usage.usedCostUsd >= policy.maxCostUsd)) {
    return true;
  }
  if (policy.maxTokens != null && (policy.maxTokens <= 0 || whole.usage.usedTokens >= policy.maxTokens)) {
    return true;
  }
  return false;
}

/** Whether two grants came from the same code. */
export function sameCode(a: Grant, b: Grant): boolean {
  return a.id === b.id || (a.codeId != null && a.codeId === b.codeId);
}

export function planWindowName(window: PlanWindow): string {
  return window === "session" ? "5-hour" : "weekly";
}

/** The plan limit a reading has for one window, whichever tool reported it. */
export function readingWindow(reading: QuotaReading, window: PlanWindow): QuotaWindow | null {
  const found = reading.windows.find((candidate) => {
    const id = candidate.id.toLowerCase();
    if (window === "session") {
      return (
        id === "five_hour" ||
        id.includes("rolling") ||
        id.includes("session") ||
        candidate.label.toLowerCase() === "session"
      );
    }
    return id === "seven_day" || id.includes("weekly");
  });
  return found ?? null;
}

/** Used percent of a window, or zero once its reset time has passed. */
export function windowUsedNow(window: QuotaWindow, now: number): number {
  const resetsAt = parseMs(window.resetsAt);
  if (resetsAt != null && resetsAt <= now) return 0;
  return window.usedPercent;
}

/** What is left on the tightest limit of a reading, 0..100. A reading with broken numbers is empty. */
export function readingRemainingPct(reading: QuotaReading, now: number): number {
  let used = 0;
  for (const window of reading.windows) {
    const resetsAt = parseMs(window.resetsAt);
    if (resetsAt != null && resetsAt <= now) continue;
    if (!Number.isFinite(window.usedPercent)) return 0;
    used = Math.max(used, window.usedPercent);
  }
  return Math.min(100, Math.max(0, 100 - used));
}

/**
 * When a reading whose limit is used up works again. Returns null while something is left.
 * `backAt: null` inside the result means a limit is used up but its reset time is unknown.
 */
export function emptyUntil(reading: QuotaReading, now: number): { backAt: string | null } | null {
  const empty = reading.windows.filter((window) => {
    const used = windowUsedNow(window, now);
    return !Number.isFinite(used) || used >= 100;
  });
  if (empty.length === 0) return null;
  let latest: number | null = null;
  let unknown = false;
  for (const window of empty) {
    if (!Number.isFinite(windowUsedNow(window, now))) {
      unknown = true;
      continue;
    }
    const at = parseMs(window.resetsAt);
    if (at == null) {
      unknown = true;
      continue;
    }
    if (latest == null || at > latest) latest = at;
  }
  if (unknown || latest == null) return { backAt: null };
  return { backAt: iso(latest) };
}

/**
 * This grant with everything spent through its code, so caps cover all of the code's tools.
 * Never moves `windowStartedAt` into the future on its own; only a real turn starts a new window.
 */
export function withCodeUsage(grant: Grant, all: readonly Grant[], now: number): Grant {
  const whole = cloneGrant(grant);
  const selfOver = windowElapsed(grant, now);
  let cost = selfOver ? 0 : grant.usage.usedCostUsd;
  let tokens = selfOver ? 0 : grant.usage.usedTokens;
  let start = selfOver ? null : grant.usage.windowStartedAt;
  for (const other of all) {
    if (other.id === grant.id || !sameCode(grant, other) || windowElapsed(other, now)) continue;
    cost += other.usage.usedCostUsd;
    tokens += other.usage.usedTokens;
    if (start == null) start = other.usage.windowStartedAt;
  }
  whole.usage.usedCostUsd = cost;
  whole.usage.usedTokens = tokens;
  if (selfOver && start != null) whole.usage.windowStartedAt = start;
  return whole;
}

/** Resets the grant's window usage if `windowSecs` has elapsed. */
export function maybeResetWindow(grant: Grant, now: number): { grant: Grant; reset: boolean } {
  if (!windowElapsed(grant, now)) return { grant, reset: false };
  const next = cloneGrant(grant);
  next.usage.usedCostUsd = 0;
  next.usage.usedTokens = 0;
  next.usage.turns = 0;
  next.usage.windowStartedAt = iso(now);
  return { grant: next, reset: true };
}

/** When the grant's rolling window resets, in milliseconds, or null if it has no window. */
export function resetsAt(grant: Grant): number | null {
  const secs = windowSeconds(grant.policy);
  if (secs == null) return null;
  const start = parseMs(grant.usage.windowStartedAt);
  if (start == null) return null;
  return Math.min(start + secs * 1000, MAX_TIME_MS);
}

/** Points of a plan share the borrowers have used since the plan last reset. */
export function planUsed(grant: Grant, now: number): number {
  const resets = parseMs(grant.usage.planResetsAt);
  if (resets != null && resets <= now) return 0;
  return grant.usage.planUsedPct;
}

/** How much of the plan share or dollar cap the borrowers themselves used, from 0 to 100. */
export function borrowedPercent(grant: Grant, now: number): number {
  let used: number;
  let of: number;
  const share = grant.policy.planShare;
  if (share != null) {
    used = planUsed(grant, now);
    of = share.percent;
  } else if (grant.policy.maxCostUsd != null) {
    const reset = resetsAt(grant);
    if (reset != null && reset <= now) return 0;
    used = grant.usage.usedCostUsd;
    of = grant.policy.maxCostUsd;
  } else {
    return 0;
  }
  if (!Number.isFinite(used) || !Number.isFinite(of) || of <= 0) return 0;
  return clampPercent((used / of) * 100);
}

/** Charges one turn. Non-finite or negative inputs are ignored and totals stay finite. */
export function recordTurn(grant: Grant, costUsd: number, tokens: number, now: number): Grant {
  const reset = maybeResetWindow(grant, now).grant;
  const next = cloneGrant(reset);
  const baseCost = Number.isFinite(next.usage.usedCostUsd) && next.usage.usedCostUsd > 0 ? next.usage.usedCostUsd : 0;
  const addCost = Number.isFinite(costUsd) && costUsd > 0 ? costUsd : 0;
  next.usage.usedCostUsd = Math.min(baseCost + addCost, MAX_COST_USD);
  const baseTokens =
    Number.isFinite(next.usage.usedTokens) && next.usage.usedTokens > 0
      ? Math.min(Math.floor(next.usage.usedTokens), SAFE_INT)
      : 0;
  const addTokens =
    Number.isFinite(tokens) && tokens > 0 ? Math.min(Math.floor(tokens), SAFE_INT) : 0;
  next.usage.usedTokens = Math.min(baseTokens + addTokens, SAFE_INT);
  const baseTurns = Number.isFinite(next.usage.turns) && next.usage.turns > 0 ? Math.floor(next.usage.turns) : 0;
  next.usage.turns = Math.min(baseTurns + 1, SAFE_INT);
  return next;
}

function hasBrokenNumbers(grant: Grant): boolean {
  const { policy, usage } = grant;
  if (policy.maxCostUsd != null && !Number.isFinite(policy.maxCostUsd)) return true;
  if (policy.maxTokens != null && !Number.isFinite(policy.maxTokens)) return true;
  if (policy.lenderMinRemainingPct != null && !Number.isFinite(policy.lenderMinRemainingPct)) return true;
  if (policy.windowSecs != null && (!Number.isFinite(policy.windowSecs) || policy.windowSecs <= 0)) return true;
  if (policy.planShare != null && !Number.isFinite(policy.planShare.percent)) return true;
  if (!Number.isFinite(usage.usedCostUsd) || usage.usedCostUsd < 0) return true;
  if (!Number.isFinite(usage.usedTokens) || usage.usedTokens < 0) return true;
  if (!Number.isFinite(usage.turns) || usage.turns < 0) return true;
  if (!Number.isFinite(usage.planUsedPct) || usage.planUsedPct < 0) return true;
  if (policy.windowSecs != null && parseMs(usage.windowStartedAt) == null) return true;
  if (usage.planResetsAt != null && parseMs(usage.planResetsAt) == null) return true;
  return false;
}

/** Evaluates whether a new turn is permitted under the grant's policy. */
export function evaluateGrant(
  grant: Grant,
  lendingEnabled: boolean,
  lenderRemainingPct: number | null,
  planWindow: QuotaWindow | null,
  now: number,
): GrantDecision {
  if (!lendingEnabled) return denied({ kind: "lendingPaused" });
  if (grant.revoked) return denied({ kind: "grantRevoked" });
  if (isExpired(grant, now)) return denied({ kind: "expired" });
  if (hasBrokenNumbers(grant)) return denied({ kind: "usageUnreadable" });

  const { policy } = grant;
  let maxUsedPct = 0;

  if (policy.planShare != null) {
    const share = policy.planShare;
    if (planWindow == null) return denied({ kind: "planUnreadable" });
    if (share.percent <= 0) return denied({ kind: "planShareUsed", share });
    const shareLeft = share.percent - planUsed(grant, now);
    const windowUsed = windowUsedNow(planWindow, now);
    if (!Number.isFinite(windowUsed)) return denied({ kind: "planUnreadable" });
    const windowLeft = 100 - windowUsed;
    if (shareLeft <= 1e-9) return denied({ kind: "planShareUsed", share });
    if (windowLeft <= 0) return denied({ kind: "planUsedUp", window: share.window });
    // A share can't be worth more than what the lender really has.
    maxUsedPct = 100 - (Math.min(shareLeft, windowLeft) / share.percent) * 100;
  }

  // Account for an expired window without mutating the grant.
  const over = windowElapsed(grant, now);
  const usedCost = over ? 0 : grant.usage.usedCostUsd;
  const usedTokens = over ? 0 : grant.usage.usedTokens;

  const checkBudget = policy.mode === "perFriendBudget" || policy.mode === "combined";
  const checkFloor = policy.mode === "lenderSafetyFloor" || policy.mode === "combined";

  if (checkBudget) {
    if (policy.maxCostUsd != null) {
      const limit = policy.maxCostUsd;
      if (limit <= 0) return denied({ kind: "costBudgetExceeded", usedUsd: usedCost, limitUsd: limit });
      const pct = clampPercent((usedCost / limit) * 100);
      maxUsedPct = Math.max(maxUsedPct, pct);
      if (usedCost >= limit) return denied({ kind: "costBudgetExceeded", usedUsd: usedCost, limitUsd: limit });
    }
    if (policy.maxTokens != null) {
      const limit = policy.maxTokens;
      if (limit <= 0) return denied({ kind: "tokenBudgetExceeded", usedTokens, limitTokens: limit });
      const pct = clampPercent((usedTokens / limit) * 100);
      maxUsedPct = Math.max(maxUsedPct, pct);
      if (usedTokens >= limit) {
        return denied({ kind: "tokenBudgetExceeded", usedTokens, limitTokens: limit });
      }
    }
  }

  if (checkFloor) {
    const floorPct = policy.lenderMinRemainingPct;
    if (floorPct != null) {
      // Fail closed: a safety floor can't protect the lender when their remaining quota is unknown.
      if (lenderRemainingPct == null) return denied({ kind: "planUnreadable" });
      if (!Number.isFinite(lenderRemainingPct)) return denied({ kind: "usageUnreadable" });
      if (lenderRemainingPct <= floorPct) {
        return denied({ kind: "lenderSafetyFloorReached", remainingPct: lenderRemainingPct, floorPct });
      }
      if (floorPct >= 100) return denied({ kind: "usageUnreadable" });
      const lendableSpan = 100 - floorPct;
      const consumed = clampPercent(((100 - lenderRemainingPct) / lendableSpan) * 100);
      maxUsedPct = Math.max(maxUsedPct, consumed);
    }
  }

  return { allowed: true, effectiveUsedPercent: clampPercent(maxUsedPct) };
}

function isoAfter(value: string | null, now: number): string | null {
  if (value == null) return null;
  const at = parseMs(value);
  return at != null && at > now ? value : null;
}

function quotaResetsAt(grant: Grant, planWindow: QuotaWindow | null, now: number): string | null {
  if (grant.policy.planShare != null) {
    const fromReading = planWindow?.resetsAt ?? null;
    return isoAfter(fromReading ?? grant.usage.planResetsAt, now);
  }
  const at = resetsAt(grant);
  return at == null ? null : iso(at);
}

/** Decides one turn and builds the quota snapshot lenders send to borrowers and pings. */
export function judgeGrant(input: JudgeGrantInput): JudgedGrant {
  const { grant, allGrants = [], lendingEnabled, lenderRemainingPct, reading, now } = input;
  const whole = withCodeUsage(grant, allGrants, now);
  const share = whole.policy.planShare;
  const planWindow = share != null && reading != null ? readingWindow(reading, share.window) : null;
  const decision = evaluateGrant(whole, lendingEnabled, lenderRemainingPct, planWindow, now);
  const empty = reading != null ? emptyUntil(reading, now) : null;

  let finalDecision = decision;
  let usedPercent = decision.effectiveUsedPercent;
  // Not knowing what is left isn't the same as nothing being left. The turn is still refused.
  if (!decision.allowed && decision.reason.kind === "planUnreadable") usedPercent = borrowedPercent(whole, now);
  let resets = quotaResetsAt(whole, planWindow, now);
  if (decision.allowed && empty != null) {
    usedPercent = 100;
    resets = empty.backAt;
    finalDecision = denied({ kind: "planEmpty" });
  }

  const quota: BorrowedQuota = {
    grantId: grant.id,
    providerInstanceId: grant.providerInstanceId,
    displayName: grant.label,
    policyMode: grant.policy.mode,
    usedPercent,
    lenderRemainingPct,
    lenderFloorPct: grant.policy.lenderMinRemainingPct,
    resetsAt: resets,
    online: true,
    paused: !lendingEnabled,
    revoked: grant.revoked,
    planShare: grant.policy.planShare,
    expiresAt: grant.policy.expiresAt,
  };
  return { decision: finalDecision, quota };
}

/** One clean percentage for labels: at most one decimal, no trailing `.0`. */
function sharePercentText(percent: number): string {
  if (!Number.isFinite(percent)) return "0";
  const rounded = Math.round(percent * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

/** Plain-English reason shown to a borrower when a turn is refused. */
export function denyMessage(reason: DenyReason): string {
  switch (reason.kind) {
    case "lendingPaused":
      return "Your friend has paused sharing. Try again later.";
    case "grantRevoked":
      return "Your friend has stopped sharing this with you.";
    case "expired":
      return "This code has expired. Ask your friend for a new one.";
    case "planShareUsed":
      return `You've used your ${sharePercentText(reason.share.percent)}% of your friend's ${planWindowName(
        reason.share.window,
      )} limit. It refills when that limit resets.`;
    case "planUsedUp":
      return `Your friend's own ${planWindowName(
        reason.window,
      )} limit is used up. It works again when that limit resets.`;
    case "planEmpty":
      return "Your friend's own plan is used up for now. It works again when their limit resets.";
    case "planUnreadable":
      return "Your friend's TokenShare can't read how much of their plan is left, so it can't share it right now.";
    case "costBudgetExceeded":
      return `You've used what your friend shared ($${reason.usedUsd.toFixed(2)} of $${reason.limitUsd.toFixed(
        2,
      )}).`;
    case "tokenBudgetExceeded":
      return `You've used what your friend shared (${reason.usedTokens} of ${reason.limitTokens} tokens).`;
    case "lenderSafetyFloorReached":
      return `Your friend's plan is down to ${reason.remainingPct.toFixed(0)}% and they stop sharing at ${reason.floorPct.toFixed(
        0,
      )}%.`;
    case "usageUnreadable":
      return "Your friend's TokenShare can't read how much has been used, so it can't share it right now.";
  }
}
