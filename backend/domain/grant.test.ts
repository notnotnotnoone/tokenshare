import { describe, expect, it } from "vitest";
import { MAX_SECS, type Grant, type GrantPolicy, type QuotaReading, type QuotaWindow } from "../types";
import { sanitizeT3Id } from "../util";
import {
  borrowedPercent,
  createGrant,
  denyMessage,
  emptyUntil,
  evaluateGrant,
  isExpired,
  isLive,
  judgeGrant,
  maybeResetWindow,
  planUsed,
  readingRemainingPct,
  readingWindow,
  recordTurn,
  resetsAt,
  sameCode,
  withCodeUsage,
  type DenyReason,
  type GrantDecision,
} from "./grant";

const NOW = Date.parse("2026-01-01T10:00:00.000Z");
const HOUR = 3600 * 1000;

function policy(overrides: Partial<GrantPolicy> = {}): GrantPolicy {
  return {
    mode: "perFriendBudget",
    maxCostUsd: null,
    maxTokens: null,
    lenderMinRemainingPct: null,
    windowSecs: null,
    planShare: null,
    expiresAt: null,
    ...overrides,
  };
}

function sampleGrant(overrides: Partial<GrantPolicy> = {}, now = NOW): Grant {
  return createGrant("Jeremy", "Daniel", "Claude", "claude-local", policy(overrides), now);
}

function at(ms: number): string {
  return new Date(ms).toISOString();
}

function quotaWindow(used: number, resetsAtIso: string | null = null): QuotaWindow {
  return { id: "five_hour", label: "Session", usedPercent: used, resetsAt: resetsAtIso };
}

function reading(windows: QuotaWindow[]): QuotaReading {
  return { source: "t3Code", checkedAt: at(NOW), windows };
}

function used(decision: GrantDecision): number {
  if (decision.allowed) return decision.effectiveUsedPercent;
  throw new Error(`denied: ${decision.reason.kind}`);
}

function why(decision: GrantDecision): DenyReason {
  if (!decision.allowed) return decision.reason;
  throw new Error(`allowed: ${decision.effectiveUsedPercent}`);
}

describe("grant", () => {
  it("sanitizeT3Id enforces charset and max length", () => {
    const id = sanitizeT3Id(
      "Jeremy's Super Long Claude Max Subscription Name With Spaces & Symbols 1234567890!!!",
    );
    expect(id.length).toBeLessThanOrEqual(64);
    expect(id).toMatch(/^[A-Za-z0-9_-]*$/);
    expect(id.endsWith("-")).toBe(false);
    expect(sanitizeT3Id("!!!")).toBe("ts-grant");
  });

  it("per friend budget allows and blocks at limit", () => {
    let grant = sampleGrant({ mode: "perFriendBudget", maxCostUsd: 10, windowSecs: 3600 });
    grant = recordTurn(grant, 4, 50_000, NOW);
    expect(evaluateGrant(grant, true, null, null, NOW)).toEqual({
      allowed: true,
      effectiveUsedPercent: 40,
    });

    grant = recordTurn(grant, 6, 80_000, NOW);
    const decision = evaluateGrant(grant, true, null, null, NOW);
    expect(why(decision).kind).toBe("costBudgetExceeded");
    expect(decision.effectiveUsedPercent).toBe(100);
  });

  it("lender safety floor blocks when remaining drops to floor", () => {
    const grant = sampleGrant({ mode: "lenderSafetyFloor", lenderMinRemainingPct: 30 });
    expect(evaluateGrant(grant, true, 65, null, NOW)).toEqual({
      allowed: true,
      effectiveUsedPercent: 50,
    });
    expect(why(evaluateGrant(grant, true, 30, null, NOW)).kind).toBe("lenderSafetyFloorReached");
  });

  it("combined mode uses binding constraint and resets window", () => {
    let grant = sampleGrant({
      mode: "combined",
      maxCostUsd: 10,
      maxTokens: 1_000_000,
      lenderMinRemainingPct: 20,
      windowSecs: 3600,
    });
    grant.usage.windowStartedAt = at(NOW);
    grant = recordTurn(grant, 10, 200_000, NOW);

    expect(why(evaluateGrant(grant, true, 80, null, NOW)).kind).toBe("costBudgetExceeded");

    const later = NOW + 3601 * 1000;
    expect(evaluateGrant(grant, true, 80, null, later)).toEqual({
      allowed: true,
      effectiveUsedPercent: 25,
    });
  });

  it("revoked and paused always deny", () => {
    const grant = sampleGrant({ mode: "perFriendBudget", maxCostUsd: 100 });
    expect(why(evaluateGrant(grant, false, null, null, NOW)).kind).toBe("lendingPaused");
    expect(why(evaluateGrant({ ...grant, revoked: true }, true, null, null, NOW)).kind).toBe(
      "grantRevoked",
    );
  });

  it("a plan share stops when used and refills with the plan", () => {
    const resets = NOW + 2 * HOUR;
    const grant = sampleGrant({ planShare: { window: "session", percent: 30 } });
    grant.usage.planResetsAt = at(resets);
    const judge = (g: Grant, plan: number, when: number) =>
      evaluateGrant(g, true, null, quotaWindow(plan, at(resets)), when);

    grant.usage.planUsedPct = 15;
    expect(used(judge(grant, 40, NOW))).toBeCloseTo(50, 9);
    // Only 3 points are left on the whole plan, a tenth of the share.
    expect(used(judge(grant, 97, NOW))).toBeCloseTo(90, 9);
    expect(why(judge(grant, 100, NOW)).kind).toBe("planUsedUp");
    grant.usage.planUsedPct = 30;
    expect(why(judge(grant, 40, NOW)).kind).toBe("planShareUsed");
    expect(used(judge(grant, 40, resets))).toBe(0);
    // Without a reading there is no way to hold a friend to a share.
    expect(why(evaluateGrant(grant, true, null, null, NOW)).kind).toBe("planUnreadable");
  });

  it("a code ends when it expires", () => {
    for (const mode of ["perFriendBudget", "lenderSafetyFloor"] as const) {
      const grant = sampleGrant({ mode, expiresAt: at(NOW + 2 * HOUR) });
      expect(evaluateGrant(grant, true, null, null, NOW).allowed).toBe(true);
      expect(why(evaluateGrant(grant, true, null, null, NOW + 2 * HOUR)).kind).toBe("expired");
      expect(isExpired(grant, NOW + 2 * HOUR)).toBe(true);
      expect(isLive(grant, NOW)).toBe(true);
      expect(isLive({ ...grant, revoked: true }, NOW)).toBe(false);
    }
  });

  it("a cap covers every tool on a code", () => {
    let claude = sampleGrant({ maxCostUsd: 10 });
    claude = { ...claude, codeId: "code" };
    let opencode = { ...claude, id: "other" };
    const stranger = sampleGrant({ maxCostUsd: 10 });
    claude = recordTurn(claude, 4, 10, NOW);
    opencode = recordTurn(opencode, 6, 20, NOW);
    const all = [claude, opencode, stranger];
    const whole = withCodeUsage(claude, all, NOW);
    expect([whole.usage.usedCostUsd, whole.usage.usedTokens]).toEqual([10, 30]);
    expect(why(evaluateGrant(whole, true, null, null, NOW)).kind).toBe("costBudgetExceeded");
    expect(withCodeUsage(stranger, all, NOW).usage.usedCostUsd).toBe(0);
    expect(sameCode(claude, opencode)).toBe(true);
    expect(sameCode(claude, stranger)).toBe(false);
  });

  it("a lender safety floor fails closed when remaining percentage is unknown", () => {
    for (const mode of ["lenderSafetyFloor", "combined"] as const) {
      const grant = sampleGrant({
        mode,
        lenderMinRemainingPct: 30,
        maxCostUsd: mode === "combined" ? 10 : null,
      });
      expect(why(evaluateGrant(grant, true, null, null, NOW))).toEqual({ kind: "planUnreadable" });
    }
    const budgetOnly = sampleGrant({ mode: "perFriendBudget", maxCostUsd: 10, lenderMinRemainingPct: 30 });
    expect(evaluateGrant(budgetOnly, true, null, null, NOW).allowed).toBe(true);
  });

  it("non-finite charges and usage never bypass caps or corrupt saved state", () => {
    let grant = sampleGrant({ maxCostUsd: 10, maxTokens: 1000 });
    grant = recordTurn(grant, Number.NaN, Number.POSITIVE_INFINITY, NOW);
    expect(grant.usage).toMatchObject({ usedCostUsd: 0, usedTokens: 0, turns: 1 });
    grant = recordTurn(grant, Number.POSITIVE_INFINITY, Number.NaN, NOW);
    expect(grant.usage).toMatchObject({ usedCostUsd: 0, usedTokens: 0, turns: 2 });
    grant = recordTurn(grant, -5, -1, NOW);
    expect(grant.usage).toMatchObject({ usedCostUsd: 0, usedTokens: 0, turns: 3 });
    for (let i = 0; i < 3; i++) grant = recordTurn(grant, 1e308, Number.MAX_VALUE, NOW);
    expect(Number.isFinite(grant.usage.usedCostUsd)).toBe(true);
    expect(grant.usage.usedCostUsd).toBeLessThanOrEqual(1e12);
    expect(Number.isSafeInteger(grant.usage.usedTokens)).toBe(true);
    expect(JSON.parse(JSON.stringify(grant.usage))).toEqual(grant.usage);

    const brokenUsage = { ...grant, usage: { ...grant.usage, usedCostUsd: Number.NaN } };
    expect(why(evaluateGrant(brokenUsage, true, null, null, NOW)).kind).toBe("usageUnreadable");
    const brokenLimit = sampleGrant({ maxCostUsd: Number.POSITIVE_INFINITY });
    expect(why(evaluateGrant(brokenLimit, true, null, null, NOW)).kind).toBe("usageUnreadable");
    const brokenPlan = sampleGrant({ planShare: { window: "session", percent: 30 } });
    brokenPlan.usage.planUsedPct = Number.NaN;
    expect(
      why(evaluateGrant(brokenPlan, true, null, quotaWindow(40, at(NOW + 2 * HOUR)), NOW)).kind,
    ).toBe("usageUnreadable");

    const nanWindow = sampleGrant({ planShare: { window: "session", percent: 30 } });
    expect(evaluateGrant(nanWindow, true, null, quotaWindow(Number.NaN, at(NOW + 2 * HOUR)), NOW).allowed).toBe(false);
    expect(emptyUntil(reading([quotaWindow(Number.NaN, at(NOW + 2 * HOUR))]), NOW)).toEqual({ backAt: null });

    const negativeCost = { ...grant, usage: { ...grant.usage, usedCostUsd: -5 } };
    expect(why(evaluateGrant(negativeCost, true, null, null, NOW)).kind).toBe("usageUnreadable");
    const negativePlan = sampleGrant({ planShare: { window: "session", percent: 30 } });
    negativePlan.usage.planUsedPct = -10;
    expect(
      why(evaluateGrant(negativePlan, true, null, quotaWindow(40, at(NOW + 2 * HOUR)), NOW)).kind,
    ).toBe("usageUnreadable");
  });

  it("immense window lengths are capped and never reset every turn or overflow dates", () => {
    for (const windowSecs of [Number.MAX_SAFE_INTEGER, 1e30, 1e12]) {
      let grant = sampleGrant({ windowSecs, maxCostUsd: 10 });
      grant = recordTurn(grant, 4, 10, NOW);
      const resetAt = resetsAt(grant);
      expect(resetAt).not.toBeNull();
      expect(Number.isFinite(resetAt)).toBe(true);
      expect(resetAt).toBeGreaterThan(NOW);
      expect(maybeResetWindow(grant, NOW + 1000).reset).toBe(false);
      expect(evaluateGrant(grant, true, null, null, NOW + 1000)).toEqual({
        allowed: true,
        effectiveUsedPercent: 40,
      });
      expect(maybeResetWindow(grant, NOW + MAX_SECS * 1000).reset).toBe(true);
    }
  });

  it("long lender and tool names keep a unique provider instance suffix", () => {
    const longLender =
      "Jeremy's Super Long Claude Max Subscription Name With Spaces & Symbols 1234567890!!!";
    const longTool = "Claude Max Subscription With A Very Long Custom Tool Name";
    const a = createGrant(longLender, "Daniel", longTool, "claude-local", policy({ maxCostUsd: 10 }), NOW);
    const b = createGrant(longLender, "Daniel", longTool, "claude-local", policy({ maxCostUsd: 10 }), NOW);
    for (const grant of [a, b]) {
      expect(grant.providerInstanceId.length).toBeLessThanOrEqual(64);
      expect(grant.providerInstanceId).toMatch(/^ts-[a-z0-9_-]{0,61}$/);
      expect(grant.providerInstanceId).toMatch(/-[0-9a-f]{6}$/);
    }
    expect(a.providerInstanceId).not.toBe(b.providerInstanceId);
  });

  it("an expired window does not move its reset time forward before a real turn", () => {
    const grant = sampleGrant({ windowSecs: 3600, maxCostUsd: 10 }, NOW);
    const later = NOW + 2 * HOUR;
    const whole = withCodeUsage(grant, [grant], later);
    expect(whole.usage.windowStartedAt).toBe(at(NOW));
    expect(whole.usage.usedCostUsd).toBe(0);
    expect(resetsAt(whole)).toBe(NOW + HOUR);

    const judged = judgeGrant({
      grant,
      allGrants: [grant],
      lendingEnabled: true,
      lenderRemainingPct: null,
      reading: null,
      now: later,
    });
    expect(judged.decision.allowed).toBe(true);
    expect(judged.quota.resetsAt).toBe(at(NOW + HOUR));

    const turned = recordTurn(grant, 1, 1, later);
    expect(turned.usage.windowStartedAt).toBe(at(later));
  });

  it("a code keeps counting a tool whose window is still active when another tool's window expired", () => {
    let first = sampleGrant({ windowSecs: 3600, maxCostUsd: 10 }, NOW);
    first = { ...first, codeId: "code" };
    let second = { ...first, id: "grant-other", usage: { ...first.usage, windowStartedAt: at(NOW + 2 * HOUR - 1000) } };
    second = recordTurn(second, 3, 10, NOW + 2 * HOUR - 500);
    const later = NOW + 2 * HOUR;
    const whole = withCodeUsage(first, [first, second], later);
    expect(whole.usage.usedCostUsd).toBe(3);
    expect(evaluateGrant(whole, true, null, null, later)).toEqual({
      allowed: true,
      effectiveUsedPercent: 30,
    });
  });

  it("safety floor math is exact above 99 percent and empty limits always deny", () => {
    const floorGrant = sampleGrant({ mode: "lenderSafetyFloor", lenderMinRemainingPct: 99.5 });
    const decision = evaluateGrant(floorGrant, true, 99.6, null, NOW);
    expect(decision.allowed).toBe(true);
    expect(used(decision)).toBeCloseTo(80, 9);

    const alwaysDenied = sampleGrant({ mode: "lenderSafetyFloor", lenderMinRemainingPct: 100 });
    expect(why(evaluateGrant(alwaysDenied, true, 100, null, NOW)).kind).toBe(
      "lenderSafetyFloorReached",
    );

    const zeroCost = sampleGrant({ mode: "perFriendBudget", maxCostUsd: 0 });
    expect(why(evaluateGrant(zeroCost, true, null, null, NOW))).toEqual({
      kind: "costBudgetExceeded",
      usedUsd: 0,
      limitUsd: 0,
    });
    const zeroTokens = sampleGrant({ mode: "perFriendBudget", maxTokens: 0 });
    expect(why(evaluateGrant(zeroTokens, true, null, null, NOW))).toEqual({
      kind: "tokenBudgetExceeded",
      usedTokens: 0,
      limitTokens: 0,
    });
  });

  it("borrowed percent, plan used, and reading helpers track resets", () => {
    const resets = NOW + 2 * HOUR;
    const shareGrant = sampleGrant({ planShare: { window: "session", percent: 30 } });
    shareGrant.usage.planUsedPct = 15;
    shareGrant.usage.planResetsAt = at(resets);
    expect(planUsed(shareGrant, NOW)).toBe(15);
    expect(borrowedPercent(shareGrant, NOW)).toBe(50);
    expect(planUsed(shareGrant, resets)).toBe(0);
    expect(borrowedPercent(shareGrant, resets)).toBe(0);

    let costGrant = sampleGrant({ maxCostUsd: 10, windowSecs: 3600 });
    costGrant = recordTurn(costGrant, 4, 0, NOW);
    expect(borrowedPercent(costGrant, NOW)).toBe(40);
    expect(borrowedPercent(costGrant, NOW + HOUR)).toBe(0);
    expect(borrowedPercent(sampleGrant(), NOW)).toBe(0);

    const windows = [quotaWindow(43, at(NOW + HOUR))];
    expect(readingWindow(reading(windows), "session")?.id).toBe("five_hour");
    expect(readingWindow(reading(windows), "weekly")).toBeNull();
    expect(readingRemainingPct(reading(windows), NOW)).toBe(57);
    expect(readingRemainingPct(reading(windows), NOW + HOUR)).toBe(100);
    expect(emptyUntil(reading(windows), NOW)).toBeNull();
    const full = [quotaWindow(100, at(NOW + HOUR)), { ...quotaWindow(100, at(NOW + 2 * HOUR)), id: "seven_day" }];
    expect(emptyUntil(reading(full), NOW)).toEqual({ backAt: at(NOW + 2 * HOUR) });
    expect(emptyUntil(reading([quotaWindow(100)]), NOW)).toEqual({ backAt: null });
  });

  it("judgeGrant reports pause separately from reachability and uses plan readings", () => {
    const grant = sampleGrant({ maxCostUsd: 10 });
    const paused = judgeGrant({
      grant,
      allGrants: [grant],
      lendingEnabled: false,
      lenderRemainingPct: null,
      reading: null,
      now: NOW,
    });
    expect(paused.decision).toMatchObject({ allowed: false, reason: { kind: "lendingPaused" } });
    expect(paused.quota).toMatchObject({ online: true, paused: true, usedPercent: 100, revoked: false });

    const active = judgeGrant({
      grant,
      allGrants: [grant],
      lendingEnabled: true,
      lenderRemainingPct: null,
      reading: null,
      now: NOW,
    });
    expect(active.decision).toEqual({ allowed: true, effectiveUsedPercent: 0 });
    expect(active.quota).toEqual({
      grantId: grant.id,
      providerInstanceId: grant.providerInstanceId,
      displayName: grant.label,
      policyMode: "perFriendBudget",
      usedPercent: 0,
      lenderRemainingPct: null,
      lenderFloorPct: null,
      resetsAt: null,
      online: true,
      paused: false,
      revoked: false,
      planShare: null,
      expiresAt: null,
    });

    const resets = NOW + 2 * HOUR;
    const shareGrant = sampleGrant({ planShare: { window: "session", percent: 30 } });
    shareGrant.usage.planUsedPct = 15;
    shareGrant.usage.planResetsAt = at(resets);
    const judged = judgeGrant({
      grant: shareGrant,
      allGrants: [shareGrant],
      lendingEnabled: true,
      lenderRemainingPct: null,
      reading: reading([quotaWindow(40, at(resets))]),
      now: NOW,
    });
    expect(judged.decision).toEqual({ allowed: true, effectiveUsedPercent: 50 });
    expect(judged.quota).toMatchObject({
      usedPercent: 50,
      resetsAt: at(resets),
      planShare: { window: "session", percent: 30 },
    });

    const pastReset = judgeGrant({
      grant: shareGrant,
      allGrants: [shareGrant],
      lendingEnabled: true,
      lenderRemainingPct: null,
      reading: reading([quotaWindow(40, at(NOW - 1))]),
      now: NOW,
    });
    expect(pastReset.quota.resetsAt).toBeNull();

    const noReading = judgeGrant({
      grant: shareGrant,
      allGrants: [shareGrant],
      lendingEnabled: true,
      lenderRemainingPct: null,
      reading: null,
      now: NOW,
    });
    expect(noReading.decision).toMatchObject({ allowed: false, reason: { kind: "planUnreadable" } });
    // It is refused, but it isn't used up: only what they really used counts.
    expect(noReading.quota.usedPercent).toBe(50);
  });

  it("judgeGrant denies with planEmpty when any plan limit is used up", () => {
    const grant = sampleGrant({ maxCostUsd: 100 });
    const back = NOW + 3 * HOUR;
    const full = [
      quotaWindow(100, at(back)),
      { ...quotaWindow(100, at(back + 1000)), id: "seven_day", label: "Weekly" },
    ];
    const judged = judgeGrant({
      grant,
      allGrants: [grant],
      lendingEnabled: true,
      lenderRemainingPct: null,
      reading: reading(full),
      now: NOW,
    });
    expect(judged.decision).toMatchObject({ allowed: false, reason: { kind: "planEmpty" } });
    expect(judged.quota.usedPercent).toBe(100);
    expect(judged.quota.resetsAt).toBe(at(back + 1000));

    const unknown = judgeGrant({
      grant,
      allGrants: [grant],
      lendingEnabled: true,
      lenderRemainingPct: null,
      reading: reading([quotaWindow(100)]),
      now: NOW,
    });
    expect(unknown.decision).toMatchObject({ allowed: false, reason: { kind: "planEmpty" } });
    expect(unknown.quota.resetsAt).toBeNull();
  });

  it("judgeGrant applies a code cap across tools and fails closed on unknown floor readings", () => {
    let first = sampleGrant({ maxCostUsd: 10 });
    first = { ...first, codeId: "code-1" };
    let second = { ...first, id: "grant-other" };
    first = recordTurn(first, 4, 10, NOW);
    second = recordTurn(second, 6, 20, NOW);
    const capped = judgeGrant({
      grant: first,
      allGrants: [first, second],
      lendingEnabled: true,
      lenderRemainingPct: null,
      reading: null,
      now: NOW,
    });
    expect(capped.decision).toMatchObject({
      allowed: false,
      reason: { kind: "costBudgetExceeded", usedUsd: 10, limitUsd: 10 },
    });
    expect(capped.quota.usedPercent).toBe(100);

    const floorGrant = sampleGrant({ mode: "lenderSafetyFloor", lenderMinRemainingPct: 30 });
    const unknown = judgeGrant({
      grant: floorGrant,
      allGrants: [floorGrant],
      lendingEnabled: true,
      lenderRemainingPct: null,
      reading: null,
      now: NOW,
    });
    expect(unknown.decision).toMatchObject({ allowed: false, reason: { kind: "planUnreadable" } });
    const known = judgeGrant({
      grant: floorGrant,
      allGrants: [floorGrant],
      lendingEnabled: true,
      lenderRemainingPct: 65,
      reading: null,
      now: NOW,
    });
    expect(known.decision).toEqual({ allowed: true, effectiveUsedPercent: 50 });
  });

  it("keeps the user-facing denial wording and formats percentages cleanly", () => {
    expect(denyMessage({ kind: "lendingPaused" })).toBe(
      "Your friend has paused sharing. Try again later.",
    );
    expect(denyMessage({ kind: "grantRevoked" })).toBe(
      "Your friend has stopped sharing this with you.",
    );
    expect(denyMessage({ kind: "expired" })).toBe(
      "This code has expired. Ask your friend for a new one.",
    );
    expect(
      denyMessage({ kind: "planShareUsed", share: { window: "session", percent: 33.333333333333336 } }),
    ).toBe("You've used your 33.3% of your friend's 5-hour limit. It refills when that limit resets.");
    expect(denyMessage({ kind: "planShareUsed", share: { window: "weekly", percent: 30 } })).toBe(
      "You've used your 30% of your friend's weekly limit. It refills when that limit resets.",
    );
    expect(denyMessage({ kind: "planUsedUp", window: "weekly" })).toBe(
      "Your friend's own weekly limit is used up. It works again when that limit resets.",
    );
    expect(denyMessage({ kind: "planEmpty" })).toBe(
      "Your friend's own plan is used up for now. It works again when their limit resets.",
    );
    expect(denyMessage({ kind: "planUnreadable" })).toBe(
      "Your friend's TokenShare can't read how much of their plan is left, so it can't share it right now.",
    );
    expect(denyMessage({ kind: "costBudgetExceeded", usedUsd: 10, limitUsd: 10 })).toBe(
      "You've used what your friend shared ($10.00 of $10.00).",
    );
    expect(denyMessage({ kind: "tokenBudgetExceeded", usedTokens: 1000, limitTokens: 2000 })).toBe(
      "You've used what your friend shared (1000 of 2000 tokens).",
    );
    expect(
      denyMessage({ kind: "lenderSafetyFloorReached", remainingPct: 30, floorPct: 30 }),
    ).toBe("Your friend's plan is down to 30% and they stop sharing at 30%.");
    expect(denyMessage({ kind: "usageUnreadable" })).toBe(
      "Your friend's TokenShare can't read how much has been used, so it can't share it right now.",
    );
  });
});
