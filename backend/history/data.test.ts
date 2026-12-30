import { describe, expect, it } from "vitest";
import type { TurnQuery } from "../../src/types";
import { CLOSED, DAY_MS, HistoryData, HOUR_MS, NO_SINK, STEP_MS, YOU, type PlanReading, type UsageRow } from "./data";

const MINUTE = 60_000;
const T0 = Date.UTC(2026, 5, 10, 12);
const RESET = T0 + 4 * HOUR_MS;
const WEEK_END = T0 + 3 * DAY_MS;

const read = (at: number, session: number, weekly: number, resetsAt = RESET): PlanReading => ({
  at,
  provider: "claude",
  session: { used: session, resetsAt },
  weekly: { used: weekly, resetsAt: WEEK_END },
});
const turn = (id: string, at: number, who = "sam") => ({
  id,
  at,
  who,
  name: who === "sam" ? "Sam" : "Mia",
  grantId: "g",
  providerId: "claude",
  tool: "Claude Code",
  project: "site",
  model: null,
});
const everything: TurnQuery = { who: null, providerId: null, from: null, to: null, wasted: false, skip: 0, limit: 50 };
const points = (data: HistoryData, now: number, window: "session" | "weekly" = "session") =>
  Object.fromEntries(data.split("claude", now).find((one) => one.window === window)!.parts.map((one) => [one.who, one.points]));

describe("who used the plan", () => {
  it("gives a rise to the friend whose turn cost something", () => {
    const data = new HistoryData();
    data.takeReading(read(T0, 0, 10));
    data.startTurn(turn("a", T0 + MINUTE));
    data.progress("a", { usd: 1, tokens: 1000 }, T0 + 2 * MINUTE);
    data.takeReading(read(T0 + 3 * MINUTE, 8, 10));
    expect(points(data, T0 + 4 * MINUTE)).toEqual({ sam: expect.closeTo(8) });
  });

  it("gives a rise nobody else accounts for to you", () => {
    const data = new HistoryData();
    data.takeReading(read(T0, 0, 10));
    data.takeReading(read(T0 + 3 * MINUTE, 6, 10));
    expect(points(data, T0 + 4 * MINUTE)).toEqual({ [YOU]: expect.closeTo(6) });
  });

  it("doesn't blame a tiny turn for a big rise", () => {
    const data = new HistoryData();
    data.takeReading(read(T0, 0, 10));
    data.startTurn(turn("a", T0 + MINUTE));
    data.progress("a", { usd: 0.01, tokens: 10 }, T0 + 2 * MINUTE);
    data.takeReading(read(T0 + 3 * MINUTE, 20, 10));
    expect(points(data, T0 + 4 * MINUTE)).toEqual({ sam: expect.closeTo(1), [YOU]: expect.closeTo(19) });
  });

  it("shares a rise between two friends by cost", () => {
    const data = new HistoryData();
    data.takeReading(read(T0, 0, 10));
    data.startTurn(turn("a", T0 + MINUTE));
    data.startTurn(turn("b", T0 + MINUTE, "mia"));
    data.progress("a", { usd: 3, tokens: 1 }, T0 + 2 * MINUTE);
    data.progress("b", { usd: 1, tokens: 1 }, T0 + 2 * MINUTE);
    data.takeReading(read(T0 + 3 * MINUTE, 8, 10));
    expect(points(data, T0 + 4 * MINUTE)).toEqual({ sam: expect.closeTo(6), mia: expect.closeTo(2) });
  });

  it("counts a turn that hasn't said anything yet", () => {
    const data = new HistoryData();
    data.takeReading(read(T0, 0, 10));
    data.startTurn(turn("a", T0 + MINUTE));
    data.takeReading(read(T0 + 3 * MINUTE, 5, 10));
    expect(points(data, T0 + 4 * MINUTE)).toEqual({ sam: expect.closeTo(5) });
  });

  it("doesn't blame a turn that began after the reading was taken", () => {
    const data = new HistoryData();
    data.takeReading(read(T0, 0, 10));
    data.startTurn(turn("a", T0 + MINUTE));
    data.progress("a", { usd: 10, tokens: 1 }, T0 + 2 * MINUTE);
    data.startTurn(turn("b", T0 + 3 * MINUTE, "mia"));
    data.takeReading(read(T0 + 2.5 * MINUTE, 10, 10));
    expect(points(data, T0 + 4 * MINUTE)).toMatchObject({ sam: expect.closeTo(10) });
  });

  it("doesn't count a small dip and its way back as use", () => {
    let saved = 0;
    const data = new HistoryData({ ...NO_SINK, row: (row) => void (saved += row.session) });
    [0, 20, 12, 20, 23].forEach((used, i) => data.takeReading(read(T0 + i * MINUTE, used, 10)));
    expect(points(data, T0 + 5 * MINUTE)).toEqual({ [YOU]: expect.closeTo(23) });
    expect(saved).toBeCloseTo(23);
  });

  it("splits a new week's first points without the week before", () => {
    const data = new HistoryData();
    const week = (at: number, session: number, weekly: number | null): PlanReading => ({ ...read(at, session, 0), weekly: weekly === null ? null : { used: weekly, resetsAt: T0 + 7 * DAY_MS } });
    const before = T0 - 2 * HOUR_MS;
    data.takeReading(week(before, 0, null));
    data.startTurn(turn("a", before + MINUTE));
    data.progress("a", { usd: 5, tokens: 1 }, before + 2 * MINUTE);
    data.endTurn("a", { usd: 5, tokens: 1 }, "done", null, 1, before + 2 * MINUTE);
    data.takeReading(week(before + 3 * MINUTE, 30, null));
    data.takeReading(week(T0 + MINUTE, 30, null));
    data.startTurn(turn("b", T0 + 2 * MINUTE, "mia"));
    data.progress("b", { usd: 1, tokens: 1 }, T0 + 3 * MINUTE);
    data.takeReading(week(T0 + 4 * MINUTE, 36, 2));
    expect(points(data, T0 + 5 * MINUTE, "weekly")).toEqual({ mia: expect.closeTo(2) });
  });

  it("puts what happened while nobody was watching under closed", () => {
    const data = new HistoryData();
    data.takeReading(read(T0, 4, 10));
    data.takeReading(read(T0 + HOUR_MS, 30, 14));
    expect(points(data, T0 + HOUR_MS)).toEqual({ [CLOSED]: expect.closeTo(30) });
    const usage = data.usage({ providerId: "claude", from: T0, to: T0 + HOUR_MS, detail: "fine" }, T0 + HOUR_MS);
    expect(usage.blind).toContainEqual([T0, T0 + HOUR_MS]);
  });

  it("still blames the friend whose recorded turn cost explains a blind rise", () => {
    const data = new HistoryData();
    data.takeReading(read(T0, 0, 10));
    data.startTurn(turn("a", T0 + 10 * MINUTE));
    data.endTurn("a", { usd: 2, tokens: 100 }, "done", null, 1, T0 + 15 * MINUTE);
    data.takeReading(read(T0 + HOUR_MS, 6, 10));
    expect(points(data, T0 + HOUR_MS)).toEqual({ sam: expect.closeTo(6) });
  });

  it("splits a rise between you and a friend by what both spent", () => {
    const data = new HistoryData();
    const own = [{ at: T0 + 2 * MINUTE, usd: 1 }, { at: T0 + 12 * MINUTE, usd: 3 }];
    const uses = (from: number, to: number) => own.filter((one) => one.at > from && one.at <= to);
    data.takeReading(read(T0, 0, 0), uses);
    data.startTurn(turn("a", T0 + MINUTE));
    data.progress("a", { usd: 1, tokens: 1 }, T0 + 3 * MINUTE);
    data.takeReading(read(T0 + 5 * MINUTE, 4, 0), uses);
    expect(points(data, T0 + 5 * MINUTE)).toEqual({ sam: expect.closeTo(2), [YOU]: expect.closeTo(2) });
    // The weekly limit didn't move then, so both parts still count towards it.
    data.takeReading(read(T0 + 15 * MINUTE, 10, 5), uses);
    expect(points(data, T0 + 15 * MINUTE)).toEqual({ sam: expect.closeTo(2), [YOU]: expect.closeTo(8) });
    expect(points(data, T0 + 15 * MINUTE, "weekly")).toEqual({ sam: expect.closeTo(1), [YOU]: expect.closeTo(4) });
  });

  it("puts what you used while nobody was watching at the time you used it", () => {
    const data = new HistoryData();
    const at = T0 + 20 * MINUTE;
    data.takeReading(read(T0, 4, 10), () => []);
    data.takeReading(read(T0 + HOUR_MS, 30, 14), () => [{ at, usd: 2 }]);
    expect(points(data, T0 + HOUR_MS)).toEqual({ [YOU]: expect.closeTo(30) });
    const { rows } = data.usage({ providerId: "claude", from: T0 + STEP_MS, to: T0 + HOUR_MS, detail: "fine" }, T0 + HOUR_MS);
    expect(rows).toEqual([[at, MINUTE, 0, expect.closeTo(4)]]);
  });

  it("splits this week again once it knows what you spent, and only once", () => {
    const saved: { rows: UsageRow[]; readings: PlanReading[] } = { rows: [], readings: [] };
    const data = new HistoryData({ ...NO_SINK, row: (one) => saved.rows.push({ ...one }), reading: (one) => saved.readings.push({ ...one }) });
    data.takeReading(read(T0, 0, 10));
    data.startTurn(turn("a", T0 + MINUTE));
    data.endTurn("a", { usd: 1, tokens: 1 }, "done", null, 1, T0 + 2 * MINUTE);
    data.takeReading(read(T0 + 5 * MINUTE, 4, 10));
    data.takeReading(read(T0 + HOUR_MS, 10, 14));
    expect(points(data, T0 + HOUR_MS)).toEqual({ sam: expect.closeTo(4), [CLOSED]: expect.closeTo(6) });

    const own = [{ at: T0 + 3 * MINUTE, usd: 1 }, { at: T0 + 30 * MINUTE, usd: 2 }];
    const uses = (from: number, to: number) => own.filter((one) => one.at > from && one.at <= to);
    data.takeReading(read(T0 + HOUR_MS + MINUTE, 10, 14), uses);
    const fair = { sam: expect.closeTo(2), [YOU]: expect.closeTo(8) };
    expect(points(data, T0 + HOUR_MS + MINUTE)).toEqual(fair);
    const written = saved.rows.length;
    data.takeReading(read(T0 + HOUR_MS + 2 * MINUTE, 10, 14), uses);
    expect(saved.rows).toHaveLength(written);

    // What was saved comes to the same.
    const again = new HistoryData();
    for (const one of saved.rows) again.loadRow(one);
    for (const one of saved.readings.sort((a, b) => a.at - b.at)) again.loadReading(one);
    expect(points(again, T0 + HOUR_MS + MINUTE)).toEqual(fair);
    expect(again.usage({ providerId: "claude", from: T0, to: T0 + HOUR_MS, detail: "fine" }, T0 + HOUR_MS + MINUTE).blind).toEqual([]);
  });

  it("counts in the 5-hour limit when asked", () => {
    const data = new HistoryData();
    data.takeReading(read(T0, 0, 10));
    data.takeReading(read(T0 + 5 * MINUTE, 6, 11));
    const query = { providerId: "claude", from: T0 + STEP_MS, to: T0 + HOUR_MS, detail: "fine" as const };
    const total = (limit?: "session") => data.usage({ ...query, limit }, T0 + 6 * MINUTE).rows.reduce((sum, row) => sum + row[3], 0);
    expect(total("session")).toBeCloseTo(6, 0);
    expect(total()).toBeCloseTo(1, 0);
  });

  it("starts again after a reset", () => {
    const data = new HistoryData();
    data.takeReading(read(RESET - MINUTE, 90, 10));
    data.takeReading(read(RESET + MINUTE, 3, 10, RESET + 5 * HOUR_MS));
    expect(points(data, RESET + MINUTE)).toEqual({ [YOU]: expect.closeTo(3) });
  });

  it("says nothing about a limit that has reset since it was read", () => {
    const data = new HistoryData();
    data.takeReading(read(T0, 50, 10));
    expect(data.split("claude", RESET + 1).map((one) => one.window)).toEqual(["weekly"]);
  });

  it("splits the weekly limit the way the 5-hour one went", () => {
    const data = new HistoryData();
    data.takeReading(read(T0, 0, 0));
    data.startTurn(turn("a", T0 + MINUTE));
    data.progress("a", { usd: 1, tokens: 1 }, T0 + 2 * MINUTE);
    data.takeReading(read(T0 + 3 * MINUTE, 6, 0));
    data.endTurn("a", { usd: 1, tokens: 1 }, "done", null, 1, T0 + 3 * MINUTE);
    // Later than a friend's cost can still show up.
    for (let m = 6; m <= 27; m += 3) data.takeReading(read(T0 + m * MINUTE, 6, 0));
    data.takeReading(read(T0 + 30 * MINUTE, 8, 1));
    expect(points(data, T0 + 30 * MINUTE, "weekly")).toEqual({ sam: expect.closeTo(0.75), [YOU]: expect.closeTo(0.25) });
  });
});

describe("turns", () => {
  it("adds up to the final charge", () => {
    const data = new HistoryData();
    data.startTurn(turn("a", T0));
    data.progress("a", { usd: 1, tokens: 100 }, T0 + MINUTE);
    data.progress("a", { usd: 3, tokens: 300 }, T0 + 2 * MINUTE);
    data.endTurn("a", { usd: 2, tokens: 400 }, "done", null, 5, T0 + 3 * MINUTE);
    expect(data.turns.get("a")).toMatchObject({ usd: 2, tokens: 400, ms: 3 * MINUTE, steps: 5, end: "done" });
    const { rows, unit } = data.usage({ providerId: "claude", from: T0, to: T0 + HOUR_MS, detail: "fine" }, T0 + HOUR_MS);
    expect(unit).toBe("usd");
    expect(rows.reduce((all, row) => all + row[3], 0)).toBeCloseTo(2);
  });

  it("keeps what was seen when the tool never said the final figure", () => {
    const data = new HistoryData();
    data.startTurn(turn("a", T0));
    data.progress("a", { usd: 1, tokens: 100 }, T0 + MINUTE);
    data.endTurn("a", null, "failed", "connection", null, T0 + 2 * MINUTE);
    expect(data.turns.get("a")).toMatchObject({ usd: 1, end: "failed", why: "connection" });
  });

  it("totals wasted turns apart, by reason", () => {
    const data = new HistoryData();
    const end = (id: string, who: string, usd: number, how: "done" | "failed" | "stopped", why: "connection" | "stoppedByFriend" | null) => {
      data.startTurn(turn(id, T0 + Number(id) * MINUTE, who));
      data.endTurn(id, { usd, tokens: 0 }, how, why, null, T0 + (Number(id) + 1) * MINUTE);
    };
    end("1", "sam", 1, "done", null);
    end("2", "sam", 2, "failed", "connection");
    end("3", "sam", 3, "failed", "connection");
    end("4", "mia", 1, "stopped", "stoppedByFriend");
    const all = data.listTurns(everything);
    expect(all.all).toMatchObject({ turns: 4, usd: 7 });
    expect(all.wasted).toMatchObject({ turns: 3, usd: 6 });
    expect(all.wasted.reasons.map((one) => [one.why, one.turns, one.usd])).toEqual([
      ["connection", 2, 5],
      ["stoppedByFriend", 1, 1],
    ]);
    expect(all.people.map((one) => one.name)).toEqual(["Mia", "Sam"]);
    expect(data.listTurns({ ...everything, who: "mia" }).turns.map((one) => one.id)).toEqual(["4"]);
    expect(data.listTurns({ ...everything, wasted: true, skip: 1, limit: 1 }).turns.map((one) => one.id)).toEqual(["3"]);
    expect(data.listTurns({ ...everything, from: T0 + 3.5 * MINUTE, to: T0 + 3.8 * MINUTE }).turns.map((one) => one.id)).toEqual(["3"]);
  });

  it("only takes back a turn that looked done", () => {
    const data = new HistoryData();
    data.startTurn(turn("a", T0));
    data.endTurn("a", null, "stopped", "stoppedByFriend", null, T0 + 1);
    data.amendTurn("a", "failed", "notSentBack");
    expect(data.turns.get("a")?.end).toBe("stopped");
  });
});

describe("will it last", () => {
  const steady = (perReading: number, start = 0) => {
    const data = new HistoryData();
    for (let i = 0; i <= 20; i++) data.takeReading(read(T0 + i * 3 * MINUTE, start + i * perReading, 10));
    return data;
  };
  const now = T0 + HOUR_MS;

  it("says when it runs out before the reset", () => {
    const pace = steady(2).pace("claude", "session", now);
    expect(pace.status).toBe("runsOut");
    expect(pace.perHour).toBeCloseTo(40, 0);
    expect(pace.at! - now).toBeCloseTo(1.5 * HOUR_MS, -6);
  });
  it("says when it lasts", () => expect(steady(0.5).pace("claude", "session", now).status).toBe("lasts"));
  it("says when nothing is being used", () => expect(steady(0, 10).pace("claude", "session", now).status).not.toBe("runsOut"));
  it("says when it is empty", () => expect(steady(5).pace("claude", "session", now).status).toBe("empty"));
  it("says when there isn't enough to go on", () => {
    const data = new HistoryData();
    data.takeReading(read(T0, 10, 10));
    data.takeReading(read(T0 + 3 * MINUTE, 20, 10));
    expect(data.pace("claude", "session", T0 + 4 * MINUTE).status).toBe("unknown");
    expect(steady(2).pace("claude", "session", now + HOUR_MS).status).toBe("unknown");
    expect(data.pace("codex", "session", T0).status).toBe("unknown");
  });
});

describe("usage over time", () => {
  it("estimates what came after the last weekly point, and says so", () => {
    const data = new HistoryData();
    data.takeReading(read(T0, 0, 0));
    data.startTurn(turn("a", T0));
    for (let i = 1; i <= 10; i++) {
      data.progress("a", { usd: i, tokens: i }, T0 + i * MINUTE);
      data.takeReading(read(T0 + i * MINUTE + 1, i * 4, i <= 5 ? i : 5));
    }
    const usage = data.usage({ providerId: "claude", from: T0, to: T0 + HOUR_MS, detail: "fine" }, T0 + 11 * MINUTE);
    expect(usage.unit).toBe("percent");
    expect(usage.estimatedFrom).toBe(T0 + 5 * MINUTE + 1);
    expect(usage.callAt).toBe(T0 + 10 * MINUTE);
    expect(usage.running).toHaveLength(1);
    const total = usage.rows.reduce((all, row) => all + row[3], 0);
    expect(total).toBeGreaterThan(5);
    expect(total).toBeLessThan(10);
  });

  it("comes to the same by the hour", () => {
    const data = new HistoryData();
    data.takeReading(read(T0, 0, 0));
    data.takeReading(read(T0 + 100 * MINUTE, 40, 9));
    const all = (detail: "fine" | "hour") =>
      data.usage({ providerId: "claude", from: T0 - DAY_MS, to: T0 + DAY_MS, detail }, T0 + 100 * MINUTE).rows.reduce((sum, row) => sum + row[3], 0);
    expect(all("hour")).toBeCloseTo(all("fine"));
    expect(all("hour")).toBeCloseTo(9);
  });

  it("adds up old days by the hour without losing anything", () => {
    const data = new HistoryData();
    data.takeReading(read(T0, 0, 0));
    for (let i = 1; i <= 60; i++) data.takeReading(read(T0 + i * MINUTE, i, Math.floor(i / 6)));
    const query = { providerId: "claude", from: T0 - DAY_MS, to: T0 + DAY_MS, detail: "hour" as const };
    const later = T0 + 40 * DAY_MS;
    const before = data.usage(query, later);
    const days = data.oldDays(later);
    expect(days).toHaveLength(1);
    const totals = data.addUp(days[0]);
    data.replaceDay(days[0], totals);
    const after = data.usage(query, later);
    const sum = (usage: typeof before) => usage.rows.reduce((all, row) => all + row[3], 0);
    expect(sum(after)).toBeCloseTo(10);
    expect(data.oldDays(later)).toEqual([]);
    expect(totals.rows.length).toBeLessThanOrEqual(2);
    // Hourly readings are further apart than that, but somebody was watching.
    expect(after.blind.filter(([from, to]) => from >= T0 && to <= T0 + HOUR_MS)).toEqual([]);
  });

  it("keeps few of the readings that change nothing", () => {
    const kept: PlanReading[] = [];
    const data = new HistoryData({ row() {}, turn() {}, blocked() {}, reading: (one) => void kept.push(one) });
    for (let i = 0; i < 360; i++) data.takeReading(read(T0 + i * STEP_MS, 10, 10));
    expect(kept.length).toBeLessThan(30);
    expect(data.usage({ providerId: "claude", from: T0, to: T0 + HOUR_MS, detail: "fine" }, T0 + HOUR_MS).blind).toEqual([]);
  });

  it("falls back to dollar usage when plan readings go stale after new calls", () => {
    const data = new HistoryData();
    data.takeReading(read(T0, 1, 5));
    data.startTurn(turn("a", T0 + 2 * MINUTE));
    data.endTurn("a", { usd: 10.5, tokens: 5000 }, "done", null, 3, T0 + 3 * MINUTE);
    const later = T0 + 2 * HOUR_MS;
    const year = data.usage({ providerId: "claude", from: T0 - DAY_MS, to: later, detail: "hour", limit: "session" }, later);
    const live = data.usage({ providerId: "claude", from: T0 + MINUTE, to: later, detail: "fine", limit: "session" }, later);
    expect(year.unit).toBe("usd");
    expect(live.unit).toBe("usd");
    expect(live.rows.reduce((all, row) => all + row[3], 0)).toBeCloseTo(10.5);
  });

  it("shows dollars when most recent calls happened without plan points to explain them", () => {
    const data = new HistoryData();
    data.takeReading(read(T0, 0, 10));
    data.startTurn(turn("a", T0 + 30 * MINUTE));
    data.endTurn("a", { usd: 10.5, tokens: 5000 }, "done", null, 3, T0 + 40 * MINUTE);
    // The plan was checked again, but the 5-hour window reset in between so those calls left no points.
    data.takeReading(read(T0 + 2 * HOUR_MS, 0, 10));
    const now = T0 + 2 * HOUR_MS + MINUTE;
    const usage = data.usage({ providerId: "claude", from: T0, to: now, detail: "fine", limit: "session" }, now);
    expect(usage.unit).toBe("usd");
    expect(usage.rows.reduce((all, row) => all + row[3], 0)).toBeCloseTo(10.5);
  });

  it("keeps percentages when attributed points cover calls made during a reading gap", () => {
    const data = new HistoryData();
    data.takeReading(read(T0, 0, 10));
    data.startTurn(turn("a", T0 + 30 * MINUTE));
    data.endTurn("a", { usd: 10.5, tokens: 5000 }, "done", null, 3, T0 + 40 * MINUTE);
    data.takeReading(read(T0 + 2 * HOUR_MS, 6, 10));
    const now = T0 + 2 * HOUR_MS + MINUTE;
    const usage = data.usage({ providerId: "claude", from: T0, to: now, detail: "fine", limit: "session" }, now);
    expect(usage.unit).toBe("percent");
    expect(usage.rows.reduce((all, row) => all + row[3], 0)).toBeCloseTo(6);
  });

  it("does not double-count the row that already recorded the latest weekly point", () => {
    const data = new HistoryData();
    data.takeReading(read(T0, 0, 0));
    data.startTurn(turn("a", T0));
    // Progress and the reading that absorbs it fall in the same 10s step.
    data.progress("a", { usd: 2, tokens: 100 }, T0 + MINUTE);
    data.takeReading(read(T0 + MINUTE + 500, 10, 4));
    const usage = data.usage({ providerId: "claude", from: T0, to: T0 + HOUR_MS, detail: "fine", limit: "weekly" }, T0 + 2 * MINUTE);
    expect(usage.estimatedFrom).toBeNull();
    expect(usage.rows.reduce((all, row) => all + row[3], 0)).toBeCloseTo(4);
  });

  it("tracks small reset-time wobble across coalesced unchanged readings without triggering a false reset", () => {
    const data = new HistoryData();
    data.takeReading(read(T0 - MINUTE, 0, 10, RESET));
    data.takeReading(read(T0, 20, 10, RESET));
    data.takeReading(read(T0 + MINUTE, 20, 10, RESET + 3 * MINUTE));
    // Coalesced with T0+1m; total drift is now +6m from T0, only +3m from T0+1m.
    data.takeReading(read(T0 + 2 * MINUTE, 20, 10, RESET + 6 * MINUTE));
    // Another 3m drift (total +9m from T0, only +3m from T0+2m) must not look like a reset.
    data.takeReading(read(T0 + 3 * MINUTE, 25, 10, RESET + 9 * MINUTE));
    expect(points(data, T0 + 4 * MINUTE)).toEqual({ [YOU]: expect.closeTo(25) });
  });

  it("clips returned blind spans to the queried [from, to) range", () => {
    const data = new HistoryData();
    data.takeReading(read(T0, 0, 0));
    data.takeReading(read(T0 + HOUR_MS, 5, 1));
    const from = T0 + 20 * MINUTE;
    const to = T0 + 40 * MINUTE;
    const usage = data.usage({ providerId: "claude", from, to, detail: "fine" }, T0 + HOUR_MS);
    expect(usage.blind).toEqual([[from, to]]);
  });
});
