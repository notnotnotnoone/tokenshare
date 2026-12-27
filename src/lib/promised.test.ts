import { describe, expect, it } from "vitest";
import type { DashboardSnapshot, Pace } from "../types";
import { lastsText, limitBars, promisesOn, promiseWarning, type Promised } from "./promised";
import { percentLeft, percentText } from "./model";

const now = Date.UTC(2026, 5, 10, 12);
const HOUR = 3_600_000;
const one = (name: string, points: number): Promised => ({ name, points, color: { color: name } });
const kinds = (left: number, promises: Promised[]) =>
  limitBars(left, promises, 10).map((bar) => ("color" in bar ? `${bar.kind[0]}${bar.color.color}` : bar.kind[0])).join(" ");
const pace = (over: Partial<Pace>): Pace => ({ status: "lasts", perHour: 5, yours: 0, at: null, overMs: HOUR, ...over });

const grant = (name: string, percent: number, used: number, over: object = {}) => ({
  borrowerName: name,
  localProviderId: "claude",
  revoked: false,
  policy: { planShare: { window: "session", percent }, expiresAt: null },
  usage: { planUsedPct: used, planResetsAt: new Date(now + HOUR).toISOString() },
  ...over,
});

describe("what friends were promised", () => {
  it("counts only what they may still use", () => {
    const data = {
      squads: [],
      issuedGrants: [
        grant("Maya", 30, 10),
        grant("Jonas", 40, 0),
        grant("Maya", 5, 0),
        grant("Tom", 20, 25),
        grant("Priya", 20, 0, { revoked: true }),
        grant("Lena", 20, 15, { usage: { planUsedPct: 15, planResetsAt: new Date(now - HOUR).toISOString() } }),
      ],
    } as unknown as DashboardSnapshot;
    expect(promisesOn(data, "claude", "session", now).map((p) => [p.name, p.points])).toEqual([["Jonas", 40], ["Maya", 25], ["Lena", 20]]);
    expect(promisesOn(data, "claude", "weekly", now)).toEqual([]);
  });

  it("puts them at the end of what is left", () => {
    expect(kinds(80, [one("M", 20), one("J", 10)])).toBe("y y y y y pM pM pJ u u");
    expect(kinds(80, [])).toBe("y y y y y y y y u u");
  });

  it("shows how much everyone is short once you used into it", () => {
    expect(kinds(40, [one("M", 40), one("J", 40)])).toBe("pM pM pJ pJ sM sM sJ sJ u u");
    expect(kinds(0, [one("M", 20)])).toBe("sM sM u u u u u u u u");
  });
});

it("never says nothing is left while there is some, or all of it once some is gone", () => {
  expect([0, 0.4, 38, 98.6, 99.6, 100, 120].map((used) => percentText(percentLeft(used)))).toEqual(["100%", "99%", "62%", "1%", "<1%", "0%", "0%"]);
});

describe("the warning", () => {
  const warn = (left: number, yours = 0, promises = [one("Maya", 30)]) =>
    promiseWarning({ window: "session", left, resetsAt: now + 3 * HOUR, promises, pace: pace({ yours }) }, now)?.text ?? null;
  it("comes before you use what you promised", () => {
    expect(warn(80)).toBeNull();
    expect(warn(80, 60)).toBe("At your pace you start using what you promised Maya in about 50m (5-hour limit).");
    expect(warn(80, 20)).toBeNull();
    expect(warn(34)).toMatch(/^You have only 4% of your 5-hour limit left for yourself/);
    expect(warn(30)).toMatch(/^You have nothing of/);
  });
  it("says so once you have", () => {
    expect(warn(20)).toBe("You're using what you promised Maya: 30% of your 5-hour limit is promised and 20% is left.");
    expect(warn(90, 0, [one("Maya", 60), one("Jonas", 60)])).toMatch(/more than all of it/);
    expect(warn(5, 0, [])).toBeNull();
  });
});

it("says how long a limit lasts", () => {
  const at = now + HOUR;
  expect(lastsText(pace({ status: "runsOut", at }), now + 2 * HOUR, now)).toMatch(/^At this pace it runs out .+, 1h.* early$/);
  expect(lastsText(pace({}), now, now)).toMatch(/^Lasts/);
  expect(lastsText(undefined, now, now)).toMatch(/^Not enough data/);
});
