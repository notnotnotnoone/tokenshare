import { describe, expect, it } from "vitest";
import type { UsageQuery, UsageRows } from "../types";
import { DAY, HOUR, MIN } from "./levels";
import { sums } from "./rows";
import { UsageStore } from "./store";

const NOW = 100 * DAY + 10 * HOUR + 30 * MIN;
const reply = (query: UsageQuery, rows: UsageRows["rows"], more: Partial<UsageRows> = {}): UsageRows => ({
  providerId: query.providerId,
  unit: "percent",
  limit: query.limit ?? "weekly",
  people: [
    { who: "you", name: "You" },
    { who: "maya", name: "Maya" },
  ],
  rows,
  blind: [],
  since: 0,
  estimatedFrom: null,
  readAt: NOW,
  callAt: NOW,
  weekEndsAt: null,
  running: [],
  ...more,
});

/** A backend that answers from one list of exact rows, and by the hour adds them up. */
function backend(exact: UsageRows["rows"], clock: () => number) {
  const asked: UsageQuery[] = [];
  let out = 0;
  let most = 0;
  const load = async (query: UsageQuery) => {
    asked.push(query);
    most = Math.max(most, ++out);
    await Promise.resolve();
    out--;
    const inside = exact.filter(([at, ms]) => at < query.to && at + ms > query.from && at <= clock());
    const rows: UsageRows["rows"] = query.detail === "fine" ? inside : inside.map(([at, , who, amount]) => [Math.floor(at / HOUR) * HOUR, HOUR, who, amount]);
    return reply(query, rows);
  };
  return { load, asked, most: () => most };
}

const total = (store: UsageStore, from = 0, to = NOW + DAY) => sums(store.data!.rows, from, to, () => 0, 1)[0];
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("usage store", () => {
  const old: UsageRows["rows"][number] = [NOW - 3 * DAY, 10_000, 1, 2];
  const recent: UsageRows["rows"][number] = [NOW - 20 * MIN, 10_000, 1, 3];

  it("loads a year by the hour once, then the last two hours exactly", async () => {
    const server = backend([old, recent], () => NOW);
    const store = new UsageStore("claude-code", server.load, () => {}, () => NOW);
    await store.tick();
    await store.tick();
    expect(server.asked.map((q) => q.detail)).toEqual(["hour", "fine", "fine"]);
    expect(total(store)).toBeCloseTo(5);
    expect(store.data!.rows.list.find((row) => row.amount === 3)?.ms).toBe(10_000);
  });

  it("asks for a day in view once, and never counts it twice", async () => {
    const server = backend([old, recent], () => NOW);
    const store = new UsageStore("claude-code", server.load, () => {}, () => NOW);
    await store.tick();
    store.want(NOW - 4 * DAY, NOW);
    await settled();
    const fine = server.asked.length;
    store.want(NOW - 4 * DAY, NOW);
    await settled();
    expect(server.asked.length).toBe(fine);
    expect(total(store)).toBeCloseTo(5);
    expect(store.data!.rows.list.find((row) => row.amount === 2)?.ms).toBe(10_000);
  });

  it("says nothing changed when a refresh brings nothing new", async () => {
    const server = backend([recent], () => NOW);
    let changes = 0;
    const store = new UsageStore("claude-code", server.load, () => changes++, () => NOW);
    await store.tick();
    await store.tick();
    await store.tick();
    expect(changes).toBe(1);
  });

  it("never has two requests out at once", async () => {
    const server = backend([recent], () => NOW);
    const store = new UsageStore("claude-code", server.load, () => {}, () => NOW);
    await Promise.all([store.tick(), store.tick(), store.tick()]);
    expect(server.most()).toBe(1);
  });

  it("keeps what slid out of the last two hours", async () => {
    let now = NOW;
    const server = backend([[NOW - 110 * MIN, 10_000, 1, 4]], () => now);
    const store = new UsageStore("claude-code", server.load, () => {}, () => now);
    await store.tick();
    for (let i = 0; i < 40; i++) {
      now += 4 * MIN;
      await store.tick();
    }
    expect(total(store)).toBeCloseTo(4);
    expect(server.asked.filter((q) => q.detail === "hour")).toHaveLength(1);
  });

  it("reads everything again after a long pause", async () => {
    let now = NOW;
    const server = backend([recent], () => now);
    const store = new UsageStore("claude-code", server.load, () => {}, () => now);
    await store.tick();
    now += 20 * MIN;
    await store.tick();
    expect(server.asked.filter((q) => q.detail === "hour")).toHaveLength(2);
  });

  it("says it failed only when nothing could be loaded, and tries again", async () => {
    let down = true;
    const server = backend([recent], () => NOW);
    const store = new UsageStore("claude-code", (q) => (down ? Promise.reject(new Error("off")) : server.load(q)), () => {}, () => NOW);
    await store.tick();
    expect(store.failed).toBe(true);
    down = false;
    await store.retry();
    expect(store.failed).toBe(false);
    down = true;
    await store.tick();
    expect(store.failed).toBe(false);
    expect(total(store)).toBeCloseTo(3);
  });

  it("counts all the time before recording started as unknown", async () => {
    const store = new UsageStore("x", async (q) => reply(q, [], { since: NOW - DAY, blind: [[NOW - HOUR, NOW - 30 * MIN]] }), () => {}, () => NOW);
    await store.tick();
    expect(store.data!.unknown).toEqual([
      [0, NOW - DAY],
      [NOW - HOUR, NOW - 30 * MIN],
    ]);
  });

  it("rebuilds when points shift between people without changing row count or grand total", async () => {
    let rows: UsageRows["rows"] = [[NOW - 20 * MIN, 10_000, 0, 5]];
    let changes = 0;
    const store = new UsageStore("claude-code", async (q) => reply(q, q.detail === "fine" ? rows : []), () => changes++, () => NOW);
    await store.tick();
    expect(changes).toBe(1);
    expect(store.data!.rows.list[0].who).toBe("you");
    rows = [[NOW - 20 * MIN, 10_000, 1, 5]];
    await store.tick();
    expect(changes).toBe(2);
    expect(store.data!.rows.list[0].who).toBe("maya");
  });

  it("reloads everything when unit flips between percent and usd", async () => {
    let unit: "percent" | "usd" = "percent";
    const store = new UsageStore(
      "opencode",
      async (q) => reply(q, [[NOW - 20 * MIN, 10_000, 1, unit === "percent" ? 5 : 10.5]], { unit }),
      () => {},
      () => NOW,
    );
    await store.tick();
    expect(store.data!.unit).toBe("percent");
    unit = "usd";
    await store.tick();
    expect(store.data!.unit).toBe("usd");
    expect(total(store)).toBeCloseTo(10.5);
  });

  it("rebuilds when amounts shift between rows of the same person without changing row count or total", async () => {
    let rows: UsageRows["rows"] = [
      [NOW - 30 * MIN, 10_000, 1, 2],
      [NOW - 20 * MIN, 10_000, 1, 8],
    ];
    let changes = 0;
    const store = new UsageStore("claude-code", async (q) => reply(q, q.detail === "fine" ? rows : []), () => changes++, () => NOW);
    await store.tick();
    expect(changes).toBe(1);
    rows = [
      [NOW - 30 * MIN, 10_000, 1, 7],
      [NOW - 20 * MIN, 10_000, 1, 3],
    ];
    await store.tick();
    expect(changes).toBe(2);
    expect(store.data!.rows.list.map((r) => r.amount)).toEqual([7, 3]);
  });
});
