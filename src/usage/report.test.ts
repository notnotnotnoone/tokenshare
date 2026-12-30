import { describe, expect, it } from "vitest";
import { DAY, HOUR, MIN, WEEK, type Axis } from "./levels";
import { makeSlots, slotLookup } from "./people";
import { apportion, card, headline, makeBar, status, weekKnown } from "./report";
import { makeRows, type Row } from "./rows";
import { makeScene } from "./scene";
import type { Usage } from "./store";
import { summarize } from "./tile";
import { stretchText } from "./words";

const NOW = 200 * WEEK;
const weeks: Axis = { level: 6, start: (i) => i * WEEK, index: (t) => Math.floor(t / WEEK) };
const names = new Map([
  ["you", "You"],
  ["maya", "Maya"],
]);
const slots = makeSlots(names, new Map([["maya", 1]]));
const slotOf = slotLookup(slots);
const usage = (rows: Row[], more: Partial<Usage> = {}): Usage => ({
  rows: makeRows(rows),
  names,
  unknown: [],
  unit: "percent",
  limit: "weekly",
  since: 0,
  estimatedFrom: null,
  readAt: NOW,
  callAt: NOW,
  weekEndsAt: NOW,
  running: [],
  ...more,
});

describe("people", () => {
  it("puts you first and the smallest friends together past six", () => {
    const many = new Map([["you", "You"], ["closed", "Unknown"], ...Array.from({ length: 8 }, (_, i): [string, string] => [`f${i}`, `Friend ${i}`])]);
    const totals = new Map([["closed", 1], ...Array.from({ length: 8 }, (_, i): [string, number] => [`f${i}`, i + 1])]);
    const made = makeSlots(many, totals);
    expect(made.map((slot) => slot.key)).toEqual(["you", "f7", "f6", "f5", "f4", "f3", "others", "closed"]);
    expect(made[6].members).toEqual(["f2", "f1", "f0"]);
  });

  it("tells two friends with the same name apart", () => {
    const made = makeSlots(new Map([["a", "Tom"], ["b", "Tom"]]), new Map([["a", 2], ["b", 1]]));
    expect(made.map((slot) => slot.name)).toEqual(["You", "Tom", "Tom (2)"]);
  });
});

describe("words", () => {
  it("counts only finished, watched weeks as unused", () => {
    const rows = [
      { at: 197 * WEEK, ms: HOUR, who: "you", amount: 40 },
      { at: 198 * WEEK, ms: HOUR, who: "maya", amount: 10 },
    ];
    const known = headline(usage(rows), slots, slotOf, weeks, 6, 197 * WEEK, NOW, NOW);
    expect(known).toEqual({ num: "3", first: "weeks of AI", second: "deleted" });
    const unwatched = usage(rows, { unknown: [[199 * WEEK, NOW]] });
    expect(headline(unwatched, slots, slotOf, weeks, 6, 197 * WEEK, NOW, NOW).num).toBe("2");
  });

  it("doesn't trust a week that wasn't watched as it ended", () => {
    const bar = makeBar(198, weeks, [0, 0], [[199 * WEEK - DAY, 199 * WEEK + HOUR]], NOW);
    expect(weekKnown(bar, [[199 * WEEK - DAY, 199 * WEEK + HOUR]], NOW)).toBe(false);
  });

  it("shows dollars and no weeks for a plan that can't be read", () => {
    const data = usage([{ at: NOW - HOUR, ms: MIN, who: "maya", amount: 2.5 }], { unit: "usd" });
    expect(headline(data, slots, slotOf, weeks, 6, NOW - 10 * WEEK, NOW, NOW).num).toBe("$2.50");
    const bar = makeBar(199, weeks, [0, 2.5], [], NOW);
    expect(card(data, bar, 6, slots, () => false, -1, NOW).sum).toEqual({ label: "Total", value: "$2.50" });
  });

  it("counts in 5-hour limits, which can be used many times over", () => {
    const data = (amount: number) => usage([{ at: NOW - HOUR, ms: MIN, who: "maya", amount }], { limit: "session" });
    const say = (amount: number) => headline(data(amount), slots, slotOf, weeks, 6, NOW - 10 * WEEK, NOW, NOW);
    expect(say(64)).toEqual({ num: "64%", first: "of a 5-hour", second: "limit used" });
    expect(say(230)).toEqual({ num: "2.3", first: "5-hour limits", second: "used" });
    // Nothing is left over from a week of them.
    const bar = makeBar(198, weeks, [0, 60], [], NOW);
    expect(card(data(60), bar, 6, slots, () => false, -1, NOW).sum).toEqual({ label: "Total", value: "60%" });
  });

  it("splits a week into whole parts of 100, and says about once worked out from cost", () => {
    const bar = makeBar(198, weeks, [33.4, 33.3], [], NOW);
    const shown = card(usage([], { estimatedFrom: 198 * WEEK }), bar, 6, slots, () => false, -1, NOW);
    expect(shown.people.map((one) => one.value)).toEqual(["about 34%", "about 33%"]);
    expect(shown.sum).toEqual({ label: "Deleted", value: "about 33%" });
    expect(apportion([33.4, 33.3, 33.3])).toEqual([34, 33, 33]);
  });

  it("never calls a bar nobody watched empty", () => {
    const bar = makeBar(198, weeks, [0, 0], [[0, NOW]], NOW);
    expect(bar.noData).toBe(true);
    expect(card(usage([]), bar, 6, slots, () => false, -1, NOW).sum?.label).toBe("No data");
  });

  it("keeps the last call and the last plan reading apart", () => {
    const data = usage([], { readAt: NOW - 18 * MIN, callAt: NOW - 4000 });
    const out = status(data, NOW);
    expect(out.stale).toBe(true);
    expect(out.title).toBe("Old numbers, 18 min old");
    expect(out.line).toMatch(/^Last call 4 sec ago\. Plan not checked since /);
    expect(status(usage([]), NOW).stale).toBe(false);
  });

  it("names the real first and last use around an empty stretch", () => {
    const from = new Date(2026, 3, 2, 16, 2).getTime();
    const to = new Date(2026, 3, 2, 18, 39).getTime();
    expect(stretchText(from, to, 1, HOUR, to + HOUR)).toBe("4:02 to 6:39");
  });
});

describe("folding", () => {
  const tens: Axis = { level: 2, start: (i) => i * 10 * MIN, index: (t) => Math.floor(t / (10 * MIN)) };
  const step = (data: Usage) => {
    const scene = makeScene();
    scene.step({ axis: tens, data, version: 1, slots, slotOf, end: NOW, span: DAY, follow: true, half: 4.6, only: null, fold: true, hot: null, now: NOW, dt: 0.016, calm: true });
    return scene;
  };
  const rows = [
    { at: NOW - 20 * HOUR, ms: MIN, who: "you", amount: 1 },
    { at: NOW - 10 * HOUR, ms: MIN, who: "maya", amount: 1 },
  ];

  it("folds quiet stretches and remembers the use on each side", () => {
    const scene = step(usage(rows));
    const middle = scene.gaps.find((gap) => gap.used[0] !== null && gap.used[1] !== null);
    expect(middle?.used).toEqual([NOW - 20 * HOUR + MIN, NOW - 10 * HOUR]);
    expect(scene.rows.length).toBeLessThan(10);
  });

  it("leaves time without data unfolded and unfilled", () => {
    const hole: [number, number] = [NOW - 8 * HOUR, NOW - 5 * HOUR];
    const scene = step(usage(rows, { unknown: [hole] }));
    expect(scene.holes.map(({ from, to }) => [from, to])).toEqual([hole]);
    for (const gap of scene.gaps) expect(tens.start(gap.b) <= hole[0] || tens.start(gap.a) >= hole[1]).toBe(true);
    for (const row of scene.rows) expect(tens.start(row.i) < hole[0] || tens.start(row.i) >= hole[1]).toBe(true);
  });

  it("handles empty or non-finite inputs in apportion and float-rounding totals in card", () => {
    expect(apportion([])).toEqual([]);
    expect(apportion([Number.NaN, 100])).toEqual([0, 100]);
    const bar = makeBar(198, weeks, [33.33333333333334, 33.33333333333334], [], NOW);
    const full = makeBar(198, weeks, [50.00000000000001, 50], [], NOW);
    expect(card(usage([]), bar, 6, slots, () => false, -1, NOW).sum?.label).toBe("Deleted");
    expect(card(usage([]), full, 6, slots, () => false, -1, NOW).sum?.label).toBe("Deleted");
  });

  it("says no data instead of nothing used when the last day was unwatched", () => {
    const unwatched = summarize(
      {
        providerId: "claude",
        unit: "percent",
        limit: "session",
        people: [{ who: "you", name: "You" }],
        rows: [],
        blind: [[NOW - DAY, NOW]],
        since: NOW - 2 * DAY,
        estimatedFrom: null,
        readAt: NOW - DAY,
        callAt: null,
        weekEndsAt: null,
        running: [],
      },
      NOW,
    );
    expect(unwatched.line).toBe("No data for the last day.");
  });
});
