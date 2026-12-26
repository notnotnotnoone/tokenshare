import { describe, expect, it } from "vitest";
import { HOUR, MIN, type Axis } from "./levels";
import { bin, cut, joined, makeRows, shareIn, sums, usedAround } from "./rows";

const tenMinutes: Axis = { level: 2, start: (i) => i * 10 * MIN, index: (t) => Math.floor(t / (10 * MIN)) };
const slotOf = (who: string) => ["you", "maya"].indexOf(who);
const row = (at: number, ms: number, who: string, amount: number) => ({ at, ms, who, amount });

describe("rows", () => {
  it("spreads an amount evenly over the bars it touches", () => {
    const rows = makeRows([row(5 * MIN, 20 * MIN, "maya", 8), row(12 * MIN, MIN, "you", 1)]);
    const out = bin(rows, tenMinutes, 0, 2, slotOf, 2);
    expect([...out]).toEqual([0, 2, 1, 4, 0, 2]);
  });

  it("counts a long row that began before the bars asked for", () => {
    const rows = makeRows([row(0, 5 * HOUR, "you", 30), row(4 * HOUR, MIN, "maya", 1)]);
    expect(sums(rows, 4 * HOUR, 5 * HOUR, slotOf, 2)).toEqual([6, 1]);
  });

  it("leaves out people without a slot", () => {
    expect([...bin(makeRows([row(0, MIN, "tom", 3)]), tenMinutes, 0, 0, slotOf, 2)]).toEqual([0, 0]);
  });

  it("cuts a row to a stretch with its share", () => {
    expect(cut(row(0, 10, "you", 5), 4, 100)).toEqual(row(4, 6, "you", 3));
    expect(cut(row(0, 10, "you", 5), 10, 20)).toBeNull();
  });

  it("finds the last use before a stretch and the first after it", () => {
    const rows = makeRows([row(0, HOUR, "you", 1), row(10 * MIN, MIN, "maya", 1), row(3 * HOUR, MIN, "maya", 1)]);
    expect(usedAround(rows, 2 * HOUR, 2.5 * HOUR, () => true)).toEqual([HOUR, 3 * HOUR]);
    expect(usedAround(rows, 2 * HOUR, 2.5 * HOUR, (who) => who === "maya")).toEqual([11 * MIN, 3 * HOUR]);
  });

  it("joins unknown stretches and says how much of a bar they cover", () => {
    const spots = joined([
      [50, 60],
      [0, 10],
      [5, 20],
    ]);
    expect(spots).toEqual([
      [0, 20],
      [50, 60],
    ]);
    expect(shareIn(spots, 10, 60)).toBeCloseTo(0.4);
  });
});
