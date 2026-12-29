import { describe, expect, it } from "vitest";
import type { ProviderQuota } from "../types";
import { isQuotaStale } from "./model";

const at = (text: string) => Date.parse(text);

function quota(checkedAt: string, windows: Array<[string, number]>): ProviderQuota {
  return {
    source: "t3Code",
    checkedAt,
    remainingPct: 100,
    windows: windows.map(([id, usedPercent]) => ({ id, label: id, usedPercent, resetsAt: null })),
  };
}

describe("isQuotaStale", () => {
  it("keeps a reading with plenty left fresh for longer", () => {
    const opencode = quota("2026-01-01T10:00:00Z", [
      ["go_rolling", 0],
      ["go_weekly", 0],
      ["go_monthly", 56],
    ]);
    expect(isQuotaStale(opencode, at("2026-01-01T10:34:00Z"))).toBe(false);
    expect(isQuotaStale(opencode, at("2026-01-01T11:01:00Z"))).toBe(true);
    const tight = quota("2026-01-01T10:00:00Z", [["go_monthly", 80]]);
    expect(isQuotaStale(tight, at("2026-01-01T10:16:00Z"))).toBe(true);
  });
});
