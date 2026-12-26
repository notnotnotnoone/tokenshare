import { describe, expect, it } from "vitest";
import type { Bar } from "./report";
import { MAX_SHEETS, SLIVER } from "./scene";
import { hourly, stillScene } from "./TilePicture";

const bar = (i: number, amounts: number[], noData = false): Bar => ({ i, from: i, to: i + 1, amounts, total: amounts.reduce((a, b) => a + b, 0), unknown: noData ? 1 : 0, noData });

describe("the tile's glass bars", () => {
  const bars = [bar(0, [0, 0], true), bar(1, [0, 0], true), bar(2, [0, 0]), bar(3, [1, 3])];

  it("makes each pane as tall as its use, and joins time without data into one hole", () => {
    const scene = stillScene({ bars, most: 4 }, 2, 1);
    expect(scene.count).toBe(2);
    expect(scene.holes).toEqual([{ x0: -2, x1: 0 }]);
    const height = (j: number) => scene.texels[(2 * MAX_SHEETS + j) * 4 + 3];
    expect(height(0)).toBeCloseTo(SLIVER);
    expect(height(1)).toBeCloseTo(1);
    expect(scene.texels[4]).toBeCloseTo(0.25);
  });

  it("adds half hours up into hours", () => {
    const { bars: hours, most } = hourly({ bars });
    expect(hours.map((one) => [one.amounts, one.noData])).toEqual([[[0, 0], true], [[1, 3], false]]);
    expect(most).toBe(4);
  });

  it("starts flat on the floor, and copes with nothing used", () => {
    expect(stillScene({ bars, most: 4 }, 2, 0).texels[(2 * MAX_SHEETS + 1) * 4 + 3]).toBeCloseTo(SLIVER);
    expect(Number.isFinite(stillScene({ bars, most: 0 }, 2, 1).texels[4])).toBe(true);
  });
});
