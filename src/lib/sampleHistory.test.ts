import { describe, expect, it } from "vitest";
import type { DashboardSnapshot } from "../types";
import { sampleHistory } from "./sampleHistory";

const now = Date.now();
const iso = (ms: number) => new Date(now + ms).toISOString();
const state = {
  localProviders: [{ id: "claude-code", displayName: "Claude Code" }],
  issuedGrants: [],
  activeSessions: [],
  providerQuotas: {
    "claude-code": {
      source: "t3Code",
      checkedAt: iso(-70_000),
      remainingPct: 62,
      windows: [
        { id: "five_hour", label: "Session", usedPercent: 38, resetsAt: iso(192 * 60_000) },
        { id: "seven_day", label: "Weekly", usedPercent: 21, resetsAt: iso(4000 * 60_000) },
      ],
    },
  },
} as unknown as DashboardSnapshot;

describe("sample history", () => {
  it("agrees with the sample board", () => {
    const { data } = sampleHistory(state);
    const split = data.split("claude-code", now);
    expect(split.map((one) => [one.window, one.used])).toEqual([["session", 38], ["weekly", 21]]);
    for (const { used, parts } of split) {
      expect(parts.reduce((sum, one) => sum + one.points, 0)).toBeCloseTo(used, 3);
      expect(parts.find((one) => one.who === "maya")?.points).toBeGreaterThan(1);
      expect(parts.find((one) => one.who === "you")?.points).toBeGreaterThan(1);
    }
    expect(data.listTurns({ who: null, providerId: null, from: null, to: null, wasted: true, skip: 0, limit: 5 }).turns).toHaveLength(5);
    expect(data.pace("claude-code", "session", now).status).not.toBe("unknown");
  });
});
