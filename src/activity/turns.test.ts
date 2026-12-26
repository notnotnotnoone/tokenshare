import { describe, expect, it } from "vitest";
import type { PastTurn } from "../types";
import { addPage, detailText, groupTurns, litBars, mergeNewest, PAGE, startFilters, toQuery, wastedText } from "./turns";

const now = new Date(2026, 11, 16, 12).getTime();
const at = (day: number, hour = 10) => new Date(2026, 11, day, hour).getTime();
const turn = (id: string, when: number, over: Partial<PastTurn> = {}): PastTurn => ({
  id,
  at: when,
  ms: 372_000,
  who: "maya",
  name: "Maya",
  grantId: "g",
  providerId: "claude-code",
  tool: "Claude Code",
  project: "recipes",
  model: null,
  usd: 1,
  tokens: 290_000,
  steps: 12,
  end: "done",
  why: null,
  ...over,
});

describe("grouping by day", () => {
  it("puts running turns first and then names each day", () => {
    const groups = groupTurns([turn("a", at(16, 11)), turn("run", at(15), { end: "running" }), turn("b", at(16, 0)), turn("c", at(15, 23)), turn("d", at(14))], now);
    expect(groups.map((group) => [group.label, group.turns.map((one) => one.id)])).toEqual([
      ["Running now", ["run"]],
      ["Today", ["a", "b"]],
      ["Yesterday", ["c"]],
      ["Mon 14 Dec", ["d"]],
    ]);
  });
});

describe("what is asked for", () => {
  it("starts from a chart bar's exact range and turns days into times", () => {
    const filters = startFilters({ who: "tom", from: at(14, 15), to: at(14, 16) });
    expect(toQuery(filters, now)).toEqual({ who: "tom", providerId: null, from: at(14, 15), to: at(14, 16), wasted: false, skip: 0, limit: PAGE });
    expect(toQuery({ ...filters, when: { kind: "today" } }, now).from).toBe(at(16, 0));
    expect(toQuery({ ...filters, when: { kind: "week" } }, now).from).toBe(at(10, 0));
    expect(toQuery({ ...filters, when: { kind: "day", day: at(12, 0) } }, now, 50)).toMatchObject({ from: at(12, 0), to: at(13, 0), skip: 50 });
  });
});

describe("pages", () => {
  const list = Array.from({ length: PAGE * 2 }, (_, i) => turn(`t${i}`, now - i * 1000));

  it("adds each turn once", () => {
    expect(addPage(list.slice(0, 3), list.slice(2, 5)).map((one) => one.id)).toEqual(["t0", "t1", "t2", "t3", "t4"]);
  });

  it("keeps what was loaded when a few turns are new, and takes their new state", () => {
    const fresh = turn("new", now + 1, { end: "running" });
    const merged = mergeNewest(list, [fresh, { ...list[0], usd: 9 }, ...list.slice(1, PAGE - 1)]);
    expect(merged).toHaveLength(list.length + 1);
    expect([merged[0].id, merged[1].usd]).toEqual(["new", 9]);
  });

  it("starts over when it can't know what lies between, or when a short page is everything", () => {
    const later = Array.from({ length: PAGE }, (_, i) => turn(`n${i}`, now + 100_000 - i));
    expect(mergeNewest(list, later)).toBe(later);
    expect(mergeNewest(list, list.slice(0, 2))).toHaveLength(2);
  });
});

describe("words", () => {
  it("leaves out what wasn't recorded", () => {
    expect(detailText(turn("a", now), now)).toEqual(["6m 12s", "12 steps", "290K tokens"]);
    expect(detailText(turn("a", now, { ms: null, steps: null, tokens: 0 }), now)).toEqual(["0 tokens"]);
    expect(detailText(turn("a", now - 42_000, { ms: null, steps: null, end: "running" }), now)[0]).toBe("42s");
  });

  it("totals what was wasted, or says nothing was", () => {
    expect(wastedText({ turns: 52, usd: 31.2, tokens: 0 }, { turns: 9, usd: 6.4, tokens: 0 })).toBe("$6.40 of $31.20 was wasted, 9 of 52 turns");
    expect(wastedText({ turns: 1, usd: 2, tokens: 0 }, { turns: 0, usd: 0, tokens: 0 })).toBe("Nothing wasted in 1 turn. None is marked failed or stopped.");
  });

  it("never shows a small part as none or a large one as all", () => {
    expect([litBars(0, 10, 20), litBars(0.01, 10, 20), litBars(9.99, 10, 20), litBars(10, 10, 20), litBars(1, 0, 20)]).toEqual([0, 1, 19, 20, 0]);
  });
});
