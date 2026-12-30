import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { QuotaReading, QuotaWindow } from "../types";
import {
  coversWholePlan,
  currentWindowOf,
  emptyUntil,
  isReadingCurrent,
  parseClaudeUsage,
  parseOpenCodeUsage,
  parseT3Snapshot,
  parseTime,
  remainingNow,
  remainingPct,
  riseSince,
  startedOver,
  t3Driver,
  t3ProviderCacheDir,
  usedNow,
  windowOf,
} from "./readings";

const at = (text: string) => Date.parse(text);

function window(id: string, usedPercent: number, resetsAt: string | null, label = "Go"): QuotaWindow {
  return { id, label, usedPercent, resetsAt };
}

function reading(source: QuotaReading["source"], checkedAt: string, windows: QuotaWindow[]): QuotaReading {
  return { source, checkedAt, windows };
}

describe("readings", () => {
  it("reads a T3 snapshot and uses the tightest whole-plan limit", () => {
    const snapshot = {
      driver: "claudeAgent",
      usageLimits: {
        checkedAt: "2026-01-01T10:00:00.000Z",
        windows: [
          { id: "five_hour", label: "Session", usedPercent: 43, resetsAt: "2026-01-01T12:00:00.000Z" },
          { id: "seven_day", label: "Weekly", usedPercent: 54, resetsAt: "2026-01-04T12:00:00.000Z" },
          { id: "seven_day_opus", label: "Weekly · Opus", usedPercent: 99 },
          { id: "monthly_spend", label: "Monthly spend", usedPercent: 100 },
        ],
      },
    };
    const result = parseT3Snapshot(snapshot, "claudeAgent")!;
    expect(result.windows).toHaveLength(2);
    expect(remainingPct(result, at("2026-01-01T11:00:00Z"))).toBe(46);
    expect(parseT3Snapshot(snapshot, "opencode")).toBeNull();
  });

  it("a window past its reset no longer counts", () => {
    const result = reading("cli", "2026-01-01T10:00:00Z", [
      window("five_hour", 95, "2026-01-01T12:00:00Z", "Session"),
      window("seven_day", 20, null, "Weekly"),
    ]);
    expect(remainingPct(result, at("2026-01-01T11:59:00Z"))).toBe(5);
    expect(remainingPct(result, at("2026-01-01T12:00:01Z"))).toBe(80);
    expect(usedNow(result.windows[0], at("2026-01-01T12:00:01Z"))).toBe(0);
  });

  it("counts for longer while there is plenty left", () => {
    const read = (used: number) => reading("cli", "2026-01-01T10:00:00Z", [window("five_hour", used, "2026-01-01T14:00:00Z"), window("seven_day", 20, null)]);
    expect(isReadingCurrent(read(75), at("2026-01-01T10:59:00Z"))).toBe(true);
    expect(isReadingCurrent(read(75), at("2026-01-01T11:01:00Z"))).toBe(false);
    expect(isReadingCurrent(read(76), at("2026-01-01T10:14:00Z"))).toBe(true);
    expect(isReadingCurrent(read(76), at("2026-01-01T10:16:00Z"))).toBe(false);
  });

  it("still reads a limit whose window has not reset from an old snapshot", () => {
    const old = reading("t3Code", "2026-01-01T10:00:00Z", [
      window("go_rolling", 0, "2026-01-01T14:00:00Z"),
      window("go_weekly", 0, "2026-01-08T00:00:00Z"),
      window("go_monthly", 56, "2026-02-01T00:00:00Z"),
    ]);
    expect(currentWindowOf(old, "session", at("2026-01-01T12:00:00Z"))?.id).toBe("go_rolling");
    expect(currentWindowOf(old, "session", at("2026-01-01T14:01:00Z"))).toBeUndefined();
    const resetless = reading("t3Code", "2026-01-01T10:00:00Z", [window("go_rolling", 0, null)]);
    expect(currentWindowOf(resetless, "session", at("2026-01-01T12:00:00Z"))).toBeUndefined();
  });

  it("never returns an already-reset window from currentWindowOf even while another window is still current", () => {
    const mixed = reading("cli", "2026-01-01T10:00:00Z", [
      window("five_hour", 95, "2026-01-01T10:05:00Z", "Session"),
      window("seven_day", 20, "2026-01-08T00:00:00Z", "Weekly"),
    ]);
    expect(currentWindowOf(mixed, "session", at("2026-01-01T10:10:00Z"))).toBeUndefined();
    expect(currentWindowOf(mixed, "weekly", at("2026-01-01T10:10:00Z"))?.id).toBe("seven_day");
  });

  it("a snapshot without a reading is not a full plan", () => {
    const unavailable = {
      driver: "claudeAgent",
      usageLimits: {
        checkedAt: "2026-01-01T10:00:00.000Z",
        windows: [],
        unavailable: { reason: "probeFailed" },
      },
    };
    expect(parseT3Snapshot(unavailable, "claudeAgent")).toBeNull();
    expect(parseT3Snapshot({ driver: "claudeAgent" }, "claudeAgent")).toBeNull();
  });

  it("reads the claude CLI answer", () => {
    const answer = {
      rate_limits_available: true,
      rate_limits: {
        five_hour: { utilization: 44, resets_at: "2026-01-01T12:00:00+00:00" },
        seven_day: { utilization: 55, resets_at: null },
        seven_day_opus: null,
      },
    };
    const result = parseClaudeUsage(answer, at("2026-01-01T10:00:00Z"))!;
    expect(remainingPct(result, at("2026-01-01T10:00:00Z"))).toBe(45);
    expect(result.windows[0].resetsAt).toBe("2026-01-01T12:00:00.000Z");

    // API-key logins have no plan limits to report.
    expect(parseClaudeUsage({ rate_limits_available: false, rate_limits: null }, at("2026-01-01T10:00:00Z"))).toBeNull();
  });

  it("finds both limits and counts across a reset", () => {
    const weekly = () => window("go_weekly", 9, "2026-01-07T00:00:00Z");
    const a = reading("t3Code", "2026-01-01T10:00:00Z", [
      window("go_rolling", 40, "2026-01-01T12:00:00Z"),
      weekly(),
    ]);
    const b = reading("t3Code", "2026-01-01T11:00:00Z", [
      window("go_rolling", 47, "2026-01-01T12:00:01Z"),
      weekly(),
    ]);
    const c = reading("t3Code", "2026-01-01T12:30:00Z", [window("go_rolling", 5, "2026-01-01T17:00:00Z")]);
    expect(windowOf(a, "weekly")?.id).toBe("go_weekly");
    expect(riseSince(b, a, "session")).toBe(7);
    expect(riseSince(b, a, "weekly")).toBe(0);
    expect(riseSince(c, b, "session")).toBe(5);
  });

  it("treats stale or fully reset readings as unknown, never a full plan (CRIT-06)", () => {
    const old = reading("cli", "2026-01-01T10:00:00Z", [
      window("five_hour", 43, "2026-01-01T12:00:00Z", "Session"),
    ]);
    expect(remainingNow(old, at("2026-01-01T10:10:00Z"))).toBe(57);
    // Past its reset with no fresh reading: unknown, not 100%.
    expect(remainingNow(old, at("2026-01-01T13:00:00Z"))).toBeNull();
    expect(remainingNow(old, at("2026-01-02T13:00:00Z"))).toBeNull();
    // Still before its reset but older than the hard TTL.
    expect(remainingNow(old, at("2026-01-01T10:20:00Z"))).toBeNull();
    // A future-dated snapshot is not trusted as fresh forever either.
    expect(remainingNow(old, at("2026-01-01T09:00:00Z"))).toBeNull();
    expect(remainingPct(reading("cli", "2026-01-01T10:00:00Z", []), at("2026-01-01T10:00:00Z"))).toBeNull();

    // One window reset while the weekly one still applies: the weekly limit is still known.
    const both = reading("cli", "2026-01-01T11:59:00Z", [
      window("five_hour", 95, "2026-01-01T12:00:00Z", "Session"),
      window("seven_day", 20, null, "Weekly"),
    ]);
    expect(remainingNow(both, at("2026-01-01T12:01:00Z"))).toBe(80);
  });

  it("detects resets with missing or wobbling reset times (HIGH-03)", () => {
    // Unknown reset time: a large drop means a new window.
    expect(startedOver({ resetsAt: null, usedPercent: 80 }, { resetsAt: null, usedPercent: 5 }, at("2026-01-01T12:00:00Z"))).toBe(true);
    expect(startedOver({ resetsAt: null, usedPercent: 5 }, { resetsAt: null, usedPercent: 6 }, at("2026-01-01T12:00:00Z"))).toBe(false);
    expect(
      startedOver(
        { resetsAt: null, usedPercent: 80 },
        { resetsAt: "2026-01-01T17:00:00Z", usedPercent: 5 },
        at("2026-01-01T12:00:00Z"),
      ),
    ).toBe(true);
    // Small reset-time wobble is not a reset.
    expect(
      startedOver(
        { resetsAt: "2026-01-01T12:00:00Z", usedPercent: 10 },
        { resetsAt: "2026-01-01T12:03:00Z", usedPercent: 20 },
        at("2026-01-01T11:00:00Z"),
      ),
    ).toBe(false);
    // The old reset time passed and usage dropped: a reset even without a new reset time.
    expect(
      startedOver(
        { resetsAt: "2026-01-01T12:00:00Z", usedPercent: 80 },
        { resetsAt: "2026-01-01T12:00:00Z", usedPercent: 70 },
        at("2026-01-01T12:30:00Z"),
      ),
    ).toBe(true);
    // A window absent while idle and now present rose from zero.
    const before = reading("cli", "2026-01-01T10:00:00Z", [window("seven_day", 10, null, "Weekly")]);
    const now = reading("cli", "2026-01-01T10:05:00Z", [window("five_hour", 12, null, "Session")]);
    expect(riseSince(now, before, "session")).toBe(12);
  });

  it("filters model-specific windows and reads numeric reset times (LOW-07)", () => {
    for (const id of ["five_hour", "seven_day", "go_rolling", "go_weekly"]) {
      expect(coversWholePlan(id)).toBe(true);
    }
    for (const id of ["seven_day_opus", "five_hour_opus", "weekly_sonnet", "extra_usage", "monthly_spend"]) {
      expect(coversWholePlan(id)).toBe(false);
    }
    const result = reading("t3Code", "2026-01-01T10:00:00Z", [
      window("five_hour_opus", 99, null, "Session"),
      window("seven_day", 20, null, "Weekly"),
    ]);
    expect(windowOf(result, "session")).toBeUndefined();
    expect(windowOf(result, "weekly")?.id).toBe("seven_day");

    expect(parseTime(Date.UTC(2026, 0, 1, 10, 0, 0) / 1000)).toBe("2026-01-01T10:00:00.000Z");
    expect(parseTime(Date.UTC(2026, 0, 1, 10, 0, 0))).toBe("2026-01-01T10:00:00.000Z");
    expect(parseTime(String(Date.UTC(2026, 0, 1, 10, 0, 0) / 1000))).toBe("2026-01-01T10:00:00.000Z");
    expect(parseTime("2026-01-01T12:00:00+02:00")).toBe("2026-01-01T10:00:00.000Z");
    expect(parseTime("not a time")).toBeNull();
    expect(parseTime(-1)).toBeNull();

    expect(t3ProviderCacheDir({ T3CODE_HOME: "   " }, "/home/lee")).toBe(join("/home/lee", ".t3", "caches"));
    expect(t3ProviderCacheDir({ T3CODE_HOME: "/tmp/t3" }, "/home/lee")).toBe(join("/tmp/t3", "caches"));

    const empty = reading("cli", "2026-01-01T10:00:00Z", [
      window("five_hour", 100, "2026-01-01T12:00:00Z", "Session"),
      window("seven_day", 100, null, "Weekly"),
    ]);
    expect(emptyUntil(empty, at("2026-01-01T11:00:00Z"))).toEqual({ resetsAt: null });
    const twoEmpty = reading("cli", "2026-01-01T10:00:00Z", [
      window("five_hour", 100, "2026-01-01T12:00:00Z", "Session"),
      window("seven_day", 100, "2026-01-04T12:00:00Z", "Weekly"),
    ]);
    expect(emptyUntil(twoEmpty, at("2026-01-01T11:00:00Z"))).toEqual({
      resetsAt: "2026-01-04T12:00:00.000Z",
    });
    expect(emptyUntil(result, at("2026-01-01T11:00:00Z"))).toBeNull();
  });

  it("parses hostile snapshots defensively", () => {
    const huge = {
      driver: "claudeAgent",
      usageLimits: {
        checkedAt: 1767261600,
        windows: Array.from({ length: 101 }, () => ({ id: "five_hour", usedPercent: 1 })),
      },
    };
    expect(parseT3Snapshot(huge, "claudeAgent")).toBeNull();
    const mixed = {
      driver: "claudeAgent",
      usageLimits: {
        checkedAt: 1767261600,
        windows: [
          { id: "five_hour", usedPercent: 150 },
          { id: "seven_day", usedPercent: "bad" },
          { id: "five_hour_opus", usedPercent: 99 },
          { id: "go_weekly", label: "Weekly", usedPercent: -5 },
        ],
      },
    };
    const result = parseT3Snapshot(mixed, "claudeAgent")!;
    expect(result.windows.map((w) => [w.id, w.usedPercent])).toEqual([
      ["five_hour", 100],
      ["go_weekly", 0],
    ]);
    expect(t3Driver("claudeCode")).toBe("claudeAgent");
    expect(t3Driver("openCode")).toBe("opencode");
    expect(t3Driver("customAcp")).toBeNull();
  });

  it("parses OpenCode Go usage into session, weekly and monthly windows", () => {
    const reading = parseOpenCodeUsage(
      {
        usage: {
          rolling: { status: "ok", percent: 12, resetsAt: "2026-01-01T14:00:00Z" },
          weekly: { percent: 34, resetsAt: "2026-01-04T00:00:00Z" },
          monthly: { percent: 150, resetsAt: "2026-02-01T00:00:00Z" },
        },
      },
      at("2026-01-01T11:00:00Z"),
    );
    expect(reading).toEqual({
      source: "cli",
      checkedAt: "2026-01-01T11:00:00.000Z",
      windows: [
        { id: "go_rolling", label: "Session", usedPercent: 12, resetsAt: "2026-01-01T14:00:00.000Z" },
        { id: "go_weekly", label: "Weekly", usedPercent: 34, resetsAt: "2026-01-04T00:00:00.000Z" },
        { id: "go_monthly", label: "Monthly", usedPercent: 100, resetsAt: "2026-02-01T00:00:00.000Z" },
      ],
    });
    expect(parseOpenCodeUsage({ usage: { rolling: { percent: 1 } } }, at("2026-01-01T11:00:00Z"))).toBeNull();
    expect(parseOpenCodeUsage({ usage: { rolling: { percent: "bad" }, weekly: { percent: 1 } } }, at("2026-01-01T11:00:00Z"))).toBeNull();
  });
});
