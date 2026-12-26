import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DashboardSnapshot } from "../../src/types";
import { History } from "../history/store";
import type { Notice } from "../host";
import { NOW } from "../peer/testing";
import { LiveTurns } from "./live";
import { PromiseWatch } from "./promises";
import { Watch } from "./watch";

const MINUTE = 60_000;
let folder: string;
let now: number;
let history: History;
let live: LiveTurns;
let notices: Notice[];
let watch: Watch;

const about = { who: "bo", name: "Bo", grantId: "g", providerId: "claude", tool: "Claude", project: "site" };
const past = (at: number, ms: number, usd: number, end: "done" | "failed" = "done") =>
  history.data.addTurn({ ...about, id: `past-${at}`, at, ms, usd, tokens: 1, steps: 1, model: null, end, why: end === "failed" ? "tool" : null });
const start = () => live.add({ ...about, id: "turn", at: now, stop: () => true });
const after = (minutes: number, usd: number) => {
  now += minutes * MINUTE;
  live.progress("turn", usd);
  watch.check();
};

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "tokenshare-watch-"));
  now = NOW;
  history = await History.open(folder, { background: false, now: () => now });
  live = new LiveTurns();
  notices = [];
  watch = new Watch({ live, history, now: () => now, notify: (notice) => notices.push(notice) });
});
afterEach(() => rm(folder, { recursive: true, force: true }));

describe("warnings about a running turn", () => {
  it("knows what is usual for someone, and says how much faster this is", () => {
    // Ten cents a minute.
    for (let i = 1; i <= 5; i++) past(NOW - i * 60 * MINUTE, 10 * MINUTE, 1);
    start();
    after(2, 0.2);
    expect(watch.of("turn")).toEqual([]);
    after(2, 2.4);
    expect(watch.of("turn")).toMatchObject([{ kind: "fast", text: "It used $2.40 in the last 4 minutes, about 6 times as fast as Bo usually does." }]);
    after(1, 3);
    expect(notices).toMatchObject([{ title: "Bo is using your plan fast", about: { kind: "turn", turnId: "turn" } }]);
  });

  it("stays quiet about someone who always spends that much", () => {
    for (let i = 1; i <= 5; i++) past(NOW - i * 60 * MINUTE, 10 * MINUTE, 10);
    start();
    for (let i = 1; i <= 10; i++) after(1, i);
    expect(watch.of("turn")).toEqual([]);
  });

  it("only counts the last five minutes, and needs more without anything to compare to", () => {
    start();
    for (let i = 1; i <= 20; i++) after(1, i * 0.9);
    expect(watch.of("turn")).toEqual([]);
    after(1, 24);
    expect(watch.of("turn")).toMatchObject([{ kind: "fast" }]);
  });

  it("tells about failed steps and failed turns, once each, until it is dismissed or over", () => {
    for (let i = 1; i <= 3; i++) past(NOW - i * 10 * MINUTE, MINUTE, 0.5, "failed");
    const end = start();
    for (let i = 0; i < 5; i++) live.step("turn", true);
    after(0, 0);
    after(0, 0);
    expect(watch.of("turn").map((one) => one.text)).toEqual(["Its last 5 steps all failed.", "The 3 turns before this one all failed, and cost $1.50."]);
    expect(notices).toHaveLength(2);
    watch.dismiss("turn", "steps");
    after(0, 0);
    expect(watch.of("turn").map((one) => one.kind)).toEqual(["turns"]);
    end();
    after(0, 0);
    expect(watch.of("turn")).toEqual([]);
  });

  it("tells when one turn takes a lot of the 5-hour limit", () => {
    const read = (used: number) =>
      history.data.takeReading({ at: now, provider: "claude", session: { used, resetsAt: NOW + 200 * MINUTE }, weekly: null });
    read(10);
    start();
    history.data.startTurn({ ...about, id: "turn", at: now, model: null });
    now += 5 * MINUTE;
    history.progress("turn", { usd: 1, tokens: 10 });
    read(30);
    after(0, 1);
    expect(watch.of("turn")).toMatchObject([{ kind: "limit", text: expect.stringMatching(/^Bo used about (?:1[5-9]|20)% of your 5-hour limit since it started\.$/) }]);
  });
});

describe("the promise notification", () => {
  const board = (left: number) =>
    ({
      providerQuotas: { claude: { source: "cli", checkedAt: new Date(NOW).toISOString(), remainingPct: left, windows: [{ id: "session", label: "5-hour", usedPercent: 100 - left, resetsAt: new Date(NOW + 60 * MINUTE).toISOString() }] } },
      issuedGrants: [{ id: "g", localProviderId: "claude", borrowerName: "Bo", revoked: false, policy: { planShare: { window: "session", percent: 30 } }, usage: {} }],
      squads: [],
    }) as unknown as DashboardSnapshot;

  it("comes once for each step closer", () => {
    const promises = new PromiseWatch((notice) => notices.push(notice));
    for (const left of [80, 33, 32, 20, 19]) promises.check(board(left), NOW);
    expect(notices.map((one) => one.title)).toEqual(["Almost at what you promised", "You're using what you promised"]);
  });
});
