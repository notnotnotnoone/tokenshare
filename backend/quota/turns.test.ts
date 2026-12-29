import { describe, expect, it } from "vitest";
import type { Grant, PlanWindow, QuotaReading, QuotaWindow } from "../types";
import { chargePlan, Turns } from "./turns";

const START = Date.UTC(2026, 0, 1, 10, 0, 0);
const MIN = 60_000;
const at = (minutes: number) => START + minutes * MIN;

function makeGrant(
  id: string,
  percent: number,
  providerId = "claude",
  window: PlanWindow = "session",
): Grant {
  return {
    id,
    providerInstanceId: `ts-${id}`,
    label: `Lee's ${id}`,
    lenderName: "Lee",
    borrowerName: "Bo",
    localProviderId: providerId,
    secret: "secret",
    policy: {
      mode: "perFriendBudget",
      maxCostUsd: null,
      maxTokens: null,
      lenderMinRemainingPct: null,
      windowSecs: null,
      planShare: { window, percent },
      expiresAt: null,
    },
    usage: {
      usedCostUsd: 0,
      usedTokens: 0,
      turns: 0,
      windowStartedAt: new Date(START).toISOString(),
      planUsedPct: 0,
      planResetsAt: null,
    },
    revoked: false,
    createdAt: new Date(START).toISOString(),
    codeId: null,
    squadId: null,
  };
}

function window(
  id: string,
  usedPercent: number,
  resetsAt: number | null,
  label = id === "five_hour" ? "Session" : "Weekly",
): QuotaWindow {
  return {
    id,
    label,
    usedPercent,
    resetsAt: resetsAt === null ? null : new Date(resetsAt).toISOString(),
  };
}

function reading(
  checkedAt: number,
  used: number,
  resetsAt: number | null,
  extra: QuotaWindow[] = [],
): QuotaReading {
  return {
    source: "cli",
    checkedAt: new Date(checkedAt).toISOString(),
    windows: [window("five_hour", used, resetsAt), ...extra],
  };
}

const used = (grants: Grant[]) => grants.map((g) => g.usage.planUsedPct);

describe("Turns", () => {
  it("a plan's rise goes to whoever was running", () => {
    const turns = new Turns();
    const bo = makeGrant("bo", 30);
    const mia = makeGrant("mia", 30);
    const idle = makeGrant("idle", 30);
    const grants = [bo, mia, idle];
    const resets = at(120);

    // The lender's own use, with nobody else running, is nobody's.
    turns.takeReading("claude", reading(at(-10), 5, resets), grants, at(-10));
    turns.takeReading("claude", reading(at(-5), 10, resets), grants, at(-5));
    expect(used(grants)).toEqual([0, 0, 0]);

    // Both ran, and one spent three times as much.
    const a = turns.startTurn(bo, at(0));
    const b = turns.startTurn(mia, at(0));
    turns.endTurn(a, 0.75, at(0));
    turns.endTurn(b, 0.25, at(0));
    expect(turns.takeReading("claude", reading(at(10), 18, resets), grants, at(10))).toBe(true);
    expect(used(grants)).toEqual([6, 2, 0]);
    // The same reading again, or an older one, changes nothing.
    expect(turns.takeReading("claude", reading(at(10), 18, resets), grants, at(10))).toBe(false);
    expect(turns.takeReading("claude", reading(at(5), 18, resets), grants, at(5))).toBe(false);
    // A slightly moved reset time is recorded without charging anyone.
    turns.takeReading("claude", reading(at(15), 25, resets + 1000), grants, at(15));
    expect(used(grants)).toEqual([6, 2, 0]);

    // A turn still running counts too, and a reset starts everyone over.
    turns.startTurn(mia, at(15));
    turns.takeReading("claude", reading(at(20), 29, resets), grants, at(20));
    expect(used(grants)).toEqual([6, 6, 0]);
    turns.takeReading("claude", reading(at(130), 3, at(420)), grants, at(130));
    expect(used(grants)).toEqual([0, 3, 0]);
  });

  it("never charges a friend's tiny turn for the lender's own use (CRIT-04 / SIM-04)", () => {
    const turns = new Turns();
    const bob = makeGrant("bob", 10);
    const grants = [bob];
    const resets = at(120);
    turns.takeReading("claude", reading(at(0), 10, resets), grants, at(0));

    const id = turns.startTurn(bob, at(0));
    turns.endTurn(id, 0.001, at(0));
    // Lender burns 12% right after Bob's trivial turn.
    turns.takeReading("claude", reading(at(1), 22, resets), grants, at(1));
    // $0.001 can plausibly account for at most 0.1%, not 12%.
    expect(bob.usage.planUsedPct).toBeCloseTo(0.1, 5);
    expect(bob.usage.planUsedPct).toBeLessThan(1);
  });

  it("does not bill an already-counted finished turn again (HIGH-02 / SIM-04)", () => {
    const turns = new Turns();
    const bob = makeGrant("bob", 30);
    const carol = makeGrant("carol", 30);
    const grants = [bob, carol];
    const resets = at(120);
    turns.takeReading("claude", reading(at(0), 10, resets), grants, at(0));

    // Bob's big turn ends and the reading after it absorbs his +5%.
    const b = turns.startTurn(bob, START + 1_000);
    turns.endTurn(b, 2.0, START + 1_000);
    turns.takeReading("claude", reading(START + 2_000, 15, resets), grants, START + 2_000);
    expect(bob.usage.planUsedPct).toBe(5);

    // Carol's small turn runs 15s later; Bob must not absorb her rise.
    const c = turns.startTurn(carol, START + 16_000);
    turns.endTurn(c, 0.05, START + 17_000);
    turns.takeReading("claude", reading(START + 32_000, 16, resets), grants, START + 32_000);
    expect(bob.usage.planUsedPct).toBe(5);
    expect(carol.usage.planUsedPct).toBeCloseTo(1, 5);
  });

  it("keeps a finished turn until a reading actually shows a rise", () => {
    const turns = new Turns();
    const dave = makeGrant("dave", 30);
    const grants = [dave];
    const resets = at(120);
    turns.takeReading("claude", reading(at(0), 10, resets), grants, at(0));
    const id = turns.startTurn(dave, START + 1_000);
    turns.endTurn(id, 1.0, START + 1_000);
    // Provider has not shown the turn yet.
    turns.takeReading("claude", reading(START + 2_000, 10, resets), grants, START + 2_000);
    expect(dave.usage.planUsedPct).toBe(0);
    turns.takeReading("claude", reading(START + 32_000, 13, resets), grants, START + 32_000);
    expect(dave.usage.planUsedPct).toBe(3);
  });

  it("does not charge a turn that ended before the window reset into the new window", () => {
    const turns = new Turns();
    const bob = makeGrant("bob", 30);
    const grants = [bob];
    turns.takeReading("claude", reading(at(0), 10, at(60)), grants, at(0));
    const id = turns.startTurn(bob, at(50));
    turns.endTurn(id, 1.0, at(55));
    turns.takeReading("claude", reading(at(64), 5, at(360)), grants, at(64));
    expect(bob.usage.planUsedPct).toBe(0);
    expect(bob.usage.planResetsAt).toBe(new Date(at(360)).toISOString());
  });

  it("resets after a large drop when reset times are missing instead of locking out (HIGH-03)", () => {
    const turns = new Turns();
    const bob = makeGrant("bob", 30);
    const grants = [bob];
    bob.usage.planUsedPct = 25;
    bob.usage.planResetsAt = null;

    // Weekly limit has no reset time and drops from 80% to 5%: a new window started.
    turns.takeReading("claude", reading(at(0), 80, null), grants, at(0));
    expect(bob.usage.planUsedPct).toBe(25);
    turns.takeReading("claude", reading(at(1), 5, null), grants, at(1));
    expect(bob.usage.planUsedPct).toBe(0);
    expect(bob.usage.planResetsAt).toBeNull();

    const id = turns.startTurn(bob, at(2));
    turns.endTurn(id, 1.0, at(2));
    turns.takeReading("claude", reading(at(3), 10, null), grants, at(3));
    expect(bob.usage.planUsedPct).toBe(5);
  });

  it("doesn't charge a small dip's way back, but does charge after a bigger drop", () => {
    const turns = new Turns();
    const bo = makeGrant("bo", 90);
    const resets = at(240);
    const step = (minute: number, percent: number) => turns.takeReading("claude", reading(at(minute), percent, resets), [bo], at(minute));
    step(0, 0);
    turns.startTurn(bo, at(1));
    step(2, 20);
    step(3, 12);
    step(4, 20);
    expect(used([bo])).toEqual([20]);
    step(5, 25);
    expect(used([bo])).toEqual([25]);
    // As when the lender moves to a bigger plan.
    step(6, 5);
    step(7, 9);
    expect(used([bo])).toEqual([29]);
  });

  it("follows small reset-time drift without wiping plan usage (HIGH-03)", () => {
    const turns = new Turns();
    const bob = makeGrant("bob", 30);
    const grants = [bob];
    const baseReset = at(120);
    turns.takeReading("claude", reading(at(0), 10, baseReset), grants, at(0));

    const first = turns.startTurn(bob, at(1));
    turns.endTurn(first, 1.0, at(1));
    turns.takeReading("claude", reading(at(2), 20, baseReset + 3 * MIN), grants, at(2));
    expect(bob.usage.planUsedPct).toBe(10);
    expect(bob.usage.planResetsAt).toBe(new Date(baseReset + 3 * MIN).toISOString());

    const second = turns.startTurn(bob, at(3));
    turns.endTurn(second, 1.0, at(3));
    turns.takeReading("claude", reading(at(4), 30, baseReset + 6 * MIN), grants, at(4));
    expect(bob.usage.planUsedPct).toBe(20);
    expect(bob.usage.planResetsAt).toBe(new Date(baseReset + 6 * MIN).toISOString());
  });

  it("charges a limit that reappears after being omitted while idle (HIGH-03)", () => {
    const turns = new Turns();
    const bob = makeGrant("bob", 30);
    const grants = [bob];
    const before: QuotaReading = {
      source: "cli",
      checkedAt: new Date(at(0)).toISOString(),
      windows: [window("seven_day", 10, at(300), "Weekly")],
    };
    turns.takeReading("claude", before, grants, at(0));
    const id = turns.startTurn(bob, at(1));
    turns.endTurn(id, 1.0, at(1));
    turns.takeReading("claude", reading(at(2), 12, at(120)), grants, at(2));
    expect(bob.usage.planUsedPct).toBe(12);
  });

  it("keeps non-finite turn costs and plan usage finite (CRIT-08)", () => {
    const turns = new Turns();
    const bob = makeGrant("bob", 30);
    const grants = [bob];
    const resets = at(120);
    turns.takeReading("claude", reading(at(0), 10, resets), grants, at(0));
    for (const cost of [Infinity, Number.NaN, -5]) {
      const id = turns.startTurn(bob, at(1));
      turns.endTurn(id, cost, at(1));
    }
    turns.takeReading("claude", reading(at(2), 22, resets), grants, at(2));
    expect(Number.isFinite(bob.usage.planUsedPct)).toBe(true);
    expect(bob.usage.planUsedPct).toBeGreaterThanOrEqual(0);
    expect(bob.usage.planUsedPct).toBeLessThanOrEqual(12);
    expect(chargePlan(bob, reading(at(2), 22, resets), reading(at(3), 30, resets), Number.NaN)).toBe(false);
    expect(Number.isFinite(bob.usage.planUsedPct)).toBe(true);
  });

  it("keeps unknown remaining unknown, never 100 (CRIT-05 / CRIT-06)", () => {
    const turns = new Turns();
    const resets = at(120);
    expect(turns.lenderRemaining({ lenderRemainingPct: null }, "claude", at(0))).toBeNull();
    expect(turns.lenderRemaining({ lenderRemainingPct: 35 }, "claude", at(0))).toBe(35);
    expect(turns.lenderRemaining({ lenderRemainingPct: 0 }, "claude", at(0))).toBe(0);
    expect(turns.lenderRemaining({ lenderRemainingPct: 150 }, "claude", at(0))).toBeNull();
    expect(turns.lenderRemaining({ lenderRemainingPct: Number.NaN }, "claude", at(0))).toBeNull();

    turns.readings.set("claude", reading(at(0), 43, resets));
    expect(turns.lenderRemaining({ lenderRemainingPct: null }, "claude", at(10))).toBe(57);
    // Past the hard TTL, measured remaining is unknown and falls back only to the typed number.
    expect(turns.lenderRemaining({ lenderRemainingPct: null }, "claude", at(20))).toBeNull();
    expect(turns.lenderRemaining({ lenderRemainingPct: 35 }, "claude", at(20))).toBe(35);

    // A reading whose only window has reset must not turn into a full 100% plan.
    turns.readings.set("claude", reading(at(0), 0, at(30)));
    expect(turns.lenderRemaining({ lenderRemainingPct: null }, "claude", at(35))).toBeNull();
  });

  it("prunes old finished turns and caps retained turns when readings stall (CRIT-06)", () => {
    const turns = new Turns({ pendingKeepMs: 1_000, maxTurns: 3 });
    const bob = makeGrant("bob", 30);
    const first = turns.startTurn(bob, 0);
    turns.endTurn(first, 1.0, 0);
    expect(turns.size).toBe(1);
    turns.startTurn(bob, 2_000);
    expect(turns.size).toBe(1);
    for (let i = 0; i < 5; i++) turns.startTurn(bob, 2_000);
    expect(turns.size).toBe(3);
    expect(turns.countTurns("claude", 10_000).size).toBe(1);
  });

  describe("when what you spent yourself is known", () => {
    /** Your own spending, as [minute, dollars]. */
    const withOwn = (...spent: [number, number][]) =>
      new Turns({ ownCost: (_, from, to) => spent.filter(([m]) => at(m) > from && at(m) <= to).reduce((sum, [, usd]) => sum + usd, 0) });
    const resets = at(120);

    it("splits a rise between you and a friend by cost", () => {
      const turns = withOwn([5, 6]);
      const bo = makeGrant("bo", 30);
      turns.takeReading("claude", reading(at(0), 10, resets), [bo], at(0));
      const turn = turns.startTurn(bo, at(1));
      turns.endTurn(turn, 2, at(8));
      turns.takeReading("claude", reading(at(10), 22, resets), [bo], at(10));
      expect(bo.usage.planUsedPct).toBeCloseTo(3);
    });

    it("charges a running turn only for what it cost since the limit last went up", () => {
      const turns = withOwn([5, 1], [15, 3]);
      const bo = makeGrant("bo", 30);
      turns.takeReading("claude", reading(at(0), 10, resets), [bo], at(0));
      const turn = turns.startTurn(bo, at(1));
      turns.progress(turn, 3);
      turns.takeReading("claude", reading(at(10), 14, resets), [bo], at(10));
      expect(bo.usage.planUsedPct).toBeCloseTo(3);
      turns.progress(turn, 4);
      turns.takeReading("claude", reading(at(20), 22, resets), [bo], at(20));
      expect(bo.usage.planUsedPct).toBeCloseTo(3 + 2);
    });

    it("waits for a turn that hasn't said what it cost when you were working too", () => {
      const turns = withOwn([5, 4], [15, 1]);
      const bo = makeGrant("bo", 30);
      turns.takeReading("claude", reading(at(0), 10, resets), [bo], at(0));
      const turn = turns.startTurn(bo, at(1));
      turns.takeReading("claude", reading(at(10), 14, resets), [bo], at(10));
      expect(bo.usage.planUsedPct).toBe(0);
      turns.endTurn(turn, 1, at(16));
      turns.takeReading("claude", reading(at(20), 18, resets), [bo], at(20));
      expect(bo.usage.planUsedPct).toBeCloseTo(2);
    });

    it("counts a turn towards the weekly limit long after it ended, but once", () => {
      const turns = withOwn([200, 1]);
      const bo = makeGrant("bo", 30, "claude", "weekly");
      const week = (minute: number, session: number, weekly: number) => reading(at(minute), session, at(300), [window("seven_day", weekly, at(5000))]);
      turns.takeReading("claude", week(0, 10, 5), [bo], at(0));
      turns.endTurn(turns.startTurn(bo, at(1)), 3, at(5));
      turns.takeReading("claude", week(10, 14, 5), [bo], at(10));
      turns.takeReading("claude", week(210, 20, 7), [bo], at(210));
      expect(bo.usage.planUsedPct).toBeCloseTo(1.5);
      turns.takeReading("claude", week(220, 20, 9), [bo], at(220));
      expect(bo.usage.planUsedPct).toBeCloseTo(1.5);
    });
  });

  it("counts each grant's share of turns by cost", () => {
    const turns = new Turns();
    const bo = makeGrant("bo", 30);
    const mia = makeGrant("mia", 30);
    const a = turns.startTurn(bo, 0);
    const b = turns.startTurn(mia, 0);
    const c = turns.startTurn(bo, 0);
    turns.endTurn(a, 0.5, 10);
    turns.endTurn(b, 0.25, 10);
    turns.endTurn(c, 0.25, 10);
    const parts = turns.countTurns("claude", 100);
    expect(parts.get("bo")).toBeCloseTo(0.75, 6);
    expect(parts.get("mia")).toBeCloseTo(0.25, 6);
  });
});
