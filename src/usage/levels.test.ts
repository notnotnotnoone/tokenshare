import { afterAll, describe, expect, it } from "vitest";
import { DAY, HOUR, makeAxis, MIN, pickLevel, position, SEC, WEEK, YEAR } from "./levels";

// A zone that changes its clocks, so day bars are tested across it.
const zone = process.env.TZ;
process.env.TZ = "Europe/Stockholm";
afterAll(() => {
  process.env.TZ = zone;
});

const at = (month: number, day: number, hour = 0, minute = 0) => new Date(2026, month - 1, day, hour, minute).getTime();

describe("zoom levels", () => {
  it("picks weeks for a year and ten seconds for two minutes", () => {
    expect([YEAR, 30 * DAY, 7 * DAY, DAY, HOUR, 2 * MIN].map(pickLevel)).toEqual([6, 5, 4, 2, 1, 0]);
  });

  it("starts every day at local midnight, also across a clock change", () => {
    const axis = makeAxis(5, null, at(4, 10));
    const march29 = axis.index(at(3, 29, 12));
    expect(axis.start(march29)).toBe(at(3, 29));
    expect(axis.start(march29 + 1)).toBe(at(3, 30));
    expect(axis.start(march29 + 1) - axis.start(march29)).toBe(23 * HOUR);
    expect(position(axis, at(3, 29, 12, 30))).toBeCloseTo(march29 + 0.5);
  });

  it("starts 6 hour bars at midnight, 6, noon and 18", () => {
    const axis = makeAxis(4, null, at(4, 10));
    const i = axis.index(at(4, 2, 13));
    expect(axis.start(i)).toBe(at(4, 2, 12));
    expect(axis.start(i + 1)).toBe(at(4, 2, 18));
  });

  it("lines weeks up with when the plan's week ends", () => {
    const ends = at(4, 9, 15, 30);
    const axis = makeAxis(6, ends, at(4, 6));
    const i = axis.index(at(4, 6));
    expect(axis.start(i + 1)).toBe(ends);
    expect(axis.start(i + 1) - axis.start(i)).toBe(WEEK);
  });

  it("uses Monday weeks when the plan doesn't say", () => {
    const axis = makeAxis(6, null, at(4, 10));
    expect(new Date(axis.start(axis.index(at(4, 9)))).getTime()).toBe(at(4, 6));
  });

  it("finds bars before the ones it has worked out", () => {
    const axis = makeAxis(5, null, at(4, 10));
    const long = at(4, 10) - 500 * DAY;
    const i = axis.index(long);
    expect(axis.start(i)).toBeLessThanOrEqual(long);
    expect(axis.start(i + 1)).toBeGreaterThan(long);
  });

  it("starts fine bars on round seconds and minutes", () => {
    const axis = makeAxis(1, null, at(4, 10, 9, 17));
    const t = at(4, 10, 8, 5) + 30 * SEC;
    expect(axis.start(axis.index(t))).toBe(at(4, 10, 8, 4));
  });
});
