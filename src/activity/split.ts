// One limit as a bar of equal parts, each filled with whoever used that much of it.
import type { SplitPart } from "../types";

export const SPLIT_BARS = 50;

/** The stretches of one bar that each person fills, as percentages of its width. Parts come largest first. */
export function splitBars(parts: Pick<SplitPart, "who" | "points">[], count = SPLIT_BARS): { who: string; from: number; to: number }[][] {
  const per = 100 / count;
  let start = 0;
  const spans = parts.map(({ who, points }) => ({ who, from: start, to: (start += points) }));
  return Array.from({ length: count }, (_, i) =>
    spans.flatMap(({ who, from, to }) => {
      const left = Math.max(0, ((from - i * per) / per) * 100);
      const right = Math.min(100, ((to - i * per) / per) * 100);
      return right - left > 0.01 ? [{ who, from: left, to: right }] : [];
    }),
  );
}
