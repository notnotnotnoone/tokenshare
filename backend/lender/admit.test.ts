import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createGrant } from "../domain/grant";
import { signRecord } from "../domain/squad";
import { silentLog } from "../log";
import { memoryHub } from "../net/memory";
import { Turns } from "../quota/turns";
import { Store } from "../store";
import { grantPolicy, memberRecord, type MemberRecord, type Squad } from "../types";
import { nowIso } from "../util";
import { admit, judgeNow } from "./admit";

const NOW = 1_800_000_000_000;
const folders: string[] = [];
const cleanups: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean().catch(() => {});
  await Promise.all(folders.splice(0).map((folder) => fs.rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })));
});

async function world() {
  const folder = await fs.mkdtemp(join(tmpdir(), "ts-lender-admit-"));
  folders.push(folder);
  const store = await Store.open(join(folder, "data"), silentLog);
  store.state.displayName = "Lender";
  store.state.localProviders = [
    { id: "fake", displayName: "Fake", kind: "customAcp", commandPath: process.execPath, commandArgs: [], enabled: true },
  ];
  const turns = new Turns({ readings: store.quotaReadings });
  const hub = memoryHub();
  const lender = hub.peer();
  const borrower = hub.peer();
  const grant = createGrant("Lender", "Friend", "Fake", "fake", grantPolicy.parse({ maxCostUsd: 10 }), NOW);
  store.state.issuedGrants.push(grant);
  return { folder, store, turns, hub, lender, borrower, grant };
}

const hello = (grantId: string, secret: string, extra: Record<string, unknown> = {}) => ({
  grantId,
  secret,
  sessionId: "sess-1",
  borrowerName: "Friend",
  squad: null,
  ...extra,
});

describe("admit", () => {
  it("checks the grant secret without leaking which half was wrong", async () => {
    const w = await world();
    const wrong = admit({ store: w.store, turns: w.turns }, w.borrower.id, hello(w.grant.id, "wrong"), NOW);
    expect(wrong).toEqual({ refuse: { type: "error", message: "Unauthorized grant or secret" } });
    const good = admit({ store: w.store, turns: w.turns }, w.borrower.id, hello(w.grant.id, w.grant.secret), NOW);
    expect(good).toMatchObject({ grant: { id: w.grant.id }, provider: { id: "fake" } });
  });

  it("refuses a duplicate open session id, a denied grant and a disabled provider", async () => {
    const w = await world();
    const ctx = { store: w.store, turns: w.turns };
    w.store.activeSessions.push({
      sessionId: "sess-1",
      grantId: w.grant.id,
      borrowerName: "Friend",
      borrowerPeerId: w.borrower.id,
      providerLabel: "Fake",
      startedAt: nowIso(NOW),
    });
    expect(admit(ctx, w.borrower.id, hello(w.grant.id, w.grant.secret), NOW)).toEqual({
      refuse: { type: "error", message: "This session is already open." },
    });
    w.store.activeSessions.length = 0;

    w.grant.revoked = true;
    expect(admit(ctx, w.borrower.id, hello(w.grant.id, w.grant.secret), NOW)).toMatchObject({
      refuse: { type: "denied", message: "Your friend has stopped sharing this with you." },
    });
    w.grant.revoked = false;

    w.store.state.localProviders[0].enabled = false;
    expect(admit(ctx, w.borrower.id, hello(w.grant.id, w.grant.secret), NOW)).toEqual({
      refuse: { type: "error", message: "Lender's local provider 'fake' is disabled or missing" },
    });
  });

  it("fails closed on a stale plan reading instead of treating it as unused (CRIT-06)", async () => {
    const w = await world();
    w.store.state.issuedGrants.length = 0;
    const grant = createGrant(
      "Lender",
      "Friend",
      "Fake",
      "fake",
      grantPolicy.parse({ mode: "combined", planShare: { window: "session", percent: 50 } }),
      NOW,
    );
    w.store.state.issuedGrants.push(grant);
    w.turns.readings.set("fake", {
      source: "t3Code",
      checkedAt: nowIso(NOW - 61 * 60_000),
      windows: [{ id: "five_hour", label: "Session", usedPercent: 10, resetsAt: null }],
    });
    const judged = judgeNow({ store: w.store, turns: w.turns }, grant, NOW);
    expect(judged.decision).toMatchObject({ allowed: false, reason: { kind: "planUnreadable" } });
  });
});

describe("squad grants", () => {
  async function squadWorld() {
    const w = await world();
    const squad: Squad = {
      id: "squad-abcdef",
      name: "Crew",
      secret: "1234567890abcdef1234567890abcdef",
      members: {},
      t3Tools: [],
      lastUsed: {},
    };
    w.store.state.squads.push(squad);
    const raw: MemberRecord = memberRecord.parse({
      name: "Friend",
      relayUrl: null,
      directAddrs: [],
      shares: [],
      left: false,
      updatedAt: nowIso(NOW),
      sig: "",
    });
    const signed = signRecord(squad.id, w.borrower.id, raw, w.borrower.sign);
    squad.members[w.borrower.id] = signed;
    return { ...w, squad, raw, signed };
  }

  it("only lets in people it was sent to who are still in a squad with you", async () => {
    const { store, turns, grant, borrower, squad, signed, hub } = await squadWorld();
    const outcome = (peerId = borrower.id) => admit({ store, turns }, peerId, hello(grant.id, grant.secret), NOW);
    grant.direct = {
      squadId: squad.id,
      everyone: false,
      startSecs: 3600,
      to: [{ peerId: borrower.id, name: "Friend", answer: "asked" }],
    };
    expect(outcome(hub.peer().id)).toHaveProperty("refuse");
    expect(grant.direct.startSecs).toBe(3600);

    // Using it counts as a yes that didn't get through, so the clock starts.
    expect(outcome()).toHaveProperty("grant");
    expect(grant.direct.to[0].answer).toBe("accepted");
    expect(grant.policy.expiresAt).toBe(nowIso(NOW + 3600_000));

    squad.members[borrower.id] = { ...signed, left: true };
    expect(outcome()).toHaveProperty("refuse");
    squad.members[borrower.id] = signed;
    grant.direct.to[0].answer = "declined";
    expect(outcome()).toHaveProperty("refuse");
  });

  it("does not accept or start the grant clock when admission is refused", async () => {
    const { store, turns, grant, borrower, squad } = await squadWorld();
    grant.direct = {
      squadId: squad.id,
      everyone: false,
      startSecs: 3600,
      to: [{ peerId: borrower.id, name: "Friend", answer: "asked" }],
    };
    const outcome = () => admit({ store, turns }, borrower.id, hello(grant.id, grant.secret), NOW);

    // Paused sharing must not flip "asked" -> "accepted" or start startSecs.
    store.state.lendingEnabled = false;
    expect(outcome()).toMatchObject({ refuse: { type: "denied" } });
    expect(grant.direct.to[0].answer).toBe("asked");
    expect(grant.direct.startSecs).toBe(3600);
    expect(grant.policy.expiresAt).toBeNull();
    store.state.lendingEnabled = true;

    // Duplicate session id must not accept or start the clock either.
    store.activeSessions.push({
      sessionId: "sess-1",
      grantId: grant.id,
      borrowerName: "Friend",
      borrowerPeerId: borrower.id,
      providerLabel: "Fake",
      startedAt: nowIso(NOW),
    });
    expect(outcome()).toMatchObject({ refuse: { type: "error" } });
    expect(grant.direct.to[0].answer).toBe("asked");
    expect(grant.direct.startSecs).toBe(3600);
    store.activeSessions.length = 0;

    // Missing/disabled provider must not accept or start the clock either.
    store.state.localProviders[0].enabled = false;
    expect(outcome()).toMatchObject({ refuse: { type: "error" } });
    expect(grant.direct.to[0].answer).toBe("asked");
    expect(grant.direct.startSecs).toBe(3600);
    store.state.localProviders[0].enabled = true;

    // Once actually admitted, it marks accepted and starts the clock.
    expect(outcome()).toMatchObject({ grant: { id: grant.id }, answered: true });
    expect(grant.direct.to[0].answer).toBe("accepted");
    expect(grant.direct.startSecs).toBeNull();
    expect(grant.policy.expiresAt).toBe(nowIso(NOW + 3600_000));
  });

  it("no longer opens a squad pool", async () => {
    const { store, turns, grant, borrower, squad, signed } = await squadWorld();
    grant.squadId = squad.id;
    const proof = { squadId: squad.id, secret: squad.secret, record: signed };
    expect(admit({ store, turns }, borrower.id, hello(grant.id, grant.secret, { squad: proof }), NOW)).toHaveProperty("refuse");
  });
});
