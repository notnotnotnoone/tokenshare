import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { QuotaReading, UsageRecord } from "../types";
import { DAY_MS, HOUR_MS } from "./data";
import { History } from "./store";

const T0 = Date.UTC(2026, 5, 10, 12);
let dir: string;
let now: number;
const open = () => History.open(dir, { background: false, now: () => now });
const files = () => fs.readdir(join(dir, "history"));

beforeEach(async () => {
  dir = await fs.mkdtemp(join(tmpdir(), "ts-history-"));
  now = T0;
});
afterEach(() => fs.rm(dir, { recursive: true, force: true }));

const turn = { at: T0, who: "sam", name: "Sam", grantId: "g", providerId: "claude", tool: "Claude Code", project: "site", model: null };
const reading = (at: number, session: number, weekly: number) =>
  ({
    checkedAt: new Date(at).toISOString(),
    windows: [
      { id: "five_hour", label: "Session", usedPercent: session, resetsAt: new Date(T0 + 4 * HOUR_MS).toISOString() },
      { id: "seven_day", label: "Weekly", usedPercent: weekly, resetsAt: new Date(T0 + 3 * DAY_MS).toISOString() },
    ],
  }) as QuotaReading;
const all = { who: null, providerId: null, from: null, to: null, wasted: false, skip: 0, limit: 50 };
const usage = (history: History, detail: "fine" | "hour" = "hour") =>
  history.data
    .usage({ providerId: "claude", from: T0 - DAY_MS, to: T0 + DAY_MS, detail }, now)
    .rows.reduce((sum, row) => sum + row[3], 0);

async function filled() {
  const history = await open();
  history.takeReading("claude", reading(T0, 0, 0));
  const id = history.startTurn(turn);
  history.progress(id, { usd: 1, tokens: 100 }, T0 + 60_000);
  history.takeReading("claude", reading(T0 + 120_000, 9, 3));
  history.endTurn(id, { usd: 1.5, tokens: 150 }, "done", null, 4, T0 + 180_000);
  now = T0 + 180_000;
  return { history, id };
}

describe("history on disk", () => {
  it("is all there after a restart", async () => {
    const { history, id } = await filled();
    history.blocked({ at: T0, who: "sam", name: "Sam", tool: "Claude Code", project: "site", kind: "file", count: 1 });
    await history.close();
    const again = await open();
    expect(again.data.turns.get(id)).toEqual(history.data.turns.get(id));
    expect(again.data.split("claude", now)).toEqual(history.data.split("claude", now));
    expect(usage(again)).toBeCloseTo(usage(history));
    expect(again.data.blocked).toHaveLength(1);
    expect(again.isNew).toBe(false);
  });

  it("skips damaged lines and keeps the rest", async () => {
    const { history, id } = await filled();
    await history.close();
    for (const name of await files()) await fs.appendFile(join(dir, "history", name), '{"half":\n\u0000\u0000garbage\n{"id":1}\n[1,2');
    const again = await open();
    expect(again.data.turns.get(id)?.end).toBe("done");
    expect(usage(again)).toBeCloseTo(usage(history));
    // What is added next must not end up on the cut-off line.
    const next = again.startTurn({ ...turn, at: now });
    again.endTurn(next, { usd: 1, tokens: 1 }, "done", null, 0, now + 1);
    await again.close();
    expect((await open()).data.turns.get(next)?.end).toBe("done");
  });

  it("starts empty when a file can't be read at all", async () => {
    await fs.writeFile(join(dir, "history"), "not a folder");
    const history = await open();
    const id = history.startTurn(turn);
    history.endTurn(id, null, "done", null, 0, now);
    await history.close();
    expect(history.data.turns.size).toBe(1);
  });

  it("closes the turns a crash left open, with what they had come to", async () => {
    const history = await open();
    const id = history.startTurn(turn);
    history.progress(id, { usd: 2, tokens: 20 }, T0 + 1000);
    now = T0 + 10 * 60_000;
    await history.save();
    const again = await open();
    expect(again.data.turns.get(id)).toMatchObject({ end: "failed", why: "appClosed", usd: 2, ms: 10 * 60_000 });
    expect(again.data.running()).toEqual([]);
  });

  it("ends open turns when TokenShare closes", async () => {
    const history = await open();
    const id = history.startTurn(turn);
    await history.close();
    expect((await open()).data.turns.get(id)).toMatchObject({ end: "failed", why: "appClosed" });
  });

  it("adds up days older than a month, once", async () => {
    const { history, id } = await filled();
    now = T0 + 40 * DAY_MS;
    const before = usage(history);
    await history.thinOut();
    expect((await files()).filter((name) => name.startsWith("detail"))).toEqual([]);
    expect(usage(history)).toBeCloseTo(before);
    await history.close();
    const again = await open();
    expect(usage(again)).toBeCloseTo(before);
    expect(again.data.turns.has(id)).toBe(true);
  });

  it("doesn't count a day twice when it stopped right after adding it up", async () => {
    const { history } = await filled();
    await history.save();
    const name = (await files()).find((one) => one.startsWith("detail"))!;
    const detail = await fs.readFile(join(dir, "history", name));
    now = T0 + 40 * DAY_MS;
    const before = usage(history);
    await history.thinOut();
    await fs.writeFile(join(dir, "history", name), detail);
    expect(usage(await open())).toBeCloseTo(before);
    expect(await files()).not.toContain(name);
  });

  it("keeps a damaged day to look at", async () => {
    const { history } = await filled();
    await history.close();
    const name = (await files()).find((one) => one.startsWith("detail"))!;
    await fs.appendFile(join(dir, "history", name), "garbage\n");
    now = T0 + 40 * DAY_MS;
    await (await open()).thinOut();
    expect(await files()).toContain(`${name}.damaged`);
  });

  it("fills in past turns from the usage records, once", async () => {
    const record = (recordId: string, lenderPeerId: string, borrowerPeerId: string) =>
      ({ recordId, lenderPeerId, borrowerPeerId, grantId: "g", providerLabel: "Claude Code", timestamp: new Date(T0 - HOUR_MS).toISOString(), estimatedUsd: 1, inputTokens: 1, outputTokens: 2, cachedTokens: 3 }) as UsageRecord;
    const records = [record("1", "me", "sam"), record("2", "other", "me"), record("3", "me", "me")];
    const about = () => ({ providerId: "claude", name: "Sam" });
    const history = await open();
    history.fillIn(records, "me", about);
    await history.close();
    const again = await open();
    again.fillIn(records, "me", about);
    expect(again.data.listTurns(all).turns).toMatchObject([{ id: "1", end: "unknown", ms: null, tokens: 6 }]);
    expect(usage(again)).toBeCloseTo(1);
  });
});
