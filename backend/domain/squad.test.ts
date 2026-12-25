import { describe, expect, it } from "vitest";
import type { Network } from "../net/channel";
import { memoryHub } from "../net/memory";
import { sharedSlice, type MemberRecord, type SharedSlice } from "../types";
import { sanitizeT3Id } from "../util";
import {
  cleanRecord,
  isExpired,
  isSignedBy,
  leaveSquad,
  mergeSquad,
  newSquad,
  nextShare,
  offeredTools,
  pickShare,
  poolId,
  presentMembers,
  shareLeft,
  sharesFor,
  signRecord,
  updateOwn,
} from "./squad";

const NOW = 1_800_000_000_000;
const iso = (ms: number) => new Date(ms).toISOString();

function record(name: string, updatedAt: number): MemberRecord {
  return {
    name,
    relayUrl: null,
    directAddrs: [],
    shares: [],
    left: false,
    updatedAt: iso(updatedAt),
    sig: "",
  };
}

function share(
  grantId: string,
  tool: string,
  percent: number,
  overrides: Partial<SharedSlice> = {},
): SharedSlice {
  return {
    grantId,
    secret: "s",
    tool,
    planShare: { window: "weekly", percent },
    maxCostUsd: null,
    expiresAt: null,
    usedPercent: 25,
    ownerUsedPercent: 0,
    stopped: null,
    users: [],
    resetsAt: null,
    ...overrides,
  };
}

function peers() {
  const hub = memoryHub();
  return { alice: hub.peer(), bo: hub.peer(), carol: hub.peer() };
}

const signed = (net: Network, squadId: string, rec: MemberRecord) =>
  signRecord(squadId, net.id, rec, net.sign);

describe("squads", () => {
  it("creates a squad with a safe name and fresh ids", () => {
    const squad = newSquad("  The boys  ");
    expect(squad.id).toMatch(/^squad-[0-9a-f]{12}$/);
    expect(squad.name).toBe("The boys");
    expect(squad.secret).toMatch(/^[0-9a-f]{32}$/);
    expect(squad.members).toEqual({});
    expect(squad.t3Tools).toEqual([]);
    expect(squad.lastUsed).toEqual({});
    expect(newSquad("x".repeat(100)).name.length).toBe(40);
    expect(() => newSquad(" \x01 ")).toThrow("Give the squad a name.");
  });

  it("only you can change your own record, and only with a valid signature", () => {
    const { alice, bo } = peers();
    const squad = newSquad("Friends");
    expect(updateOwn(squad, alice.id, record("Me", NOW), NOW, alice.sign)).toBe(true);
    const own = squad.members[alice.id];
    expect(own.name).toBe("Me");
    expect(isSignedBy(squad.id, alice.id, own)).toBe(true);

    const ahead = NOW + 3 * 60_000;
    const forged = signRecord(squad.id, alice.id, record("Fake", ahead), bo.sign);
    expect(mergeSquad(squad, alice.id, { [alice.id]: forged }, NOW)).toBe(false);
    expect(squad.members[alice.id].name).toBe("Me");
    expect(Date.parse(squad.members[alice.id].updatedAt)).toBe(NOW);

    const from = (rec: MemberRecord) => ({ [bo.id]: signed(bo, squad.id, rec) });
    expect(mergeSquad(squad, alice.id, from(record("Bo", NOW)), NOW)).toBe(true);
    expect(mergeSquad(squad, alice.id, from(record("Old", NOW - 3_600_000)), NOW)).toBe(false);
    expect(mergeSquad(squad, alice.id, from(record("Far", NOW + 900 * 86_400_000)), NOW)).toBe(false);
    expect(squad.members[bo.id].name).toBe("Bo");
    const gone = { ...record("Bo", NOW + 1_000), left: true };
    expect(mergeSquad(squad, alice.id, from(gone), NOW)).toBe(true);
    expect(presentMembers(squad).length).toBe(1);
  });

  it("ignores unsigned and tampered records, and accepts a signed record over an unsigned one", () => {
    const { alice, bo } = peers();
    const squad = newSquad("Friends");
    const stale = record("Old v0.3.0 name", NOW);
    squad.members[bo.id] = stale;
    const incoming = signed(bo, squad.id, record("Bo", NOW));
    const snapshot = JSON.stringify(incoming);

    const attack = record("Mallory", NOW + 1000);
    const attackSnapshot = JSON.stringify(attack);
    expect(mergeSquad(squad, alice.id, { [bo.id]: attack }, NOW)).toBe(false);
    expect(squad.members[bo.id]).toBe(stale);
    expect(JSON.stringify(attack)).toBe(attackSnapshot);

    expect(mergeSquad(squad, alice.id, { [bo.id]: incoming }, NOW)).toBe(true);
    expect(squad.members[bo.id].name).toBe("Bo");
    expect(isSignedBy(squad.id, bo.id, squad.members[bo.id])).toBe(true);
    expect(JSON.stringify(incoming)).toBe(snapshot);

    const kicked = {
      ...signed(bo, squad.id, { ...record("Bo", NOW + 5_000), left: true }),
      updatedAt: iso(NOW + 6_000),
    };
    expect(isSignedBy(squad.id, bo.id, kicked)).toBe(false);
    expect(mergeSquad(squad, alice.id, { [bo.id]: kicked }, NOW)).toBe(false);
    expect(presentMembers(squad).some(([peer]) => peer === bo.id)).toBe(true);

    const otherSquad = signRecord("squad-other", bo.id, record("Bo", NOW + 7_000), bo.sign);
    expect(isSignedBy(squad.id, bo.id, otherSquad)).toBe(false);
    const wrongKey = signRecord(squad.id, bo.id, record("Bo", NOW + 7_000), alice.sign);
    expect(isSignedBy(squad.id, bo.id, wrongKey)).toBe(false);
    expect(mergeSquad(squad, alice.id, { [bo.id]: wrongKey }, NOW)).toBe(false);
  });

  it("drops nonsense from other computers", () => {
    const { alice, bo } = peers();
    const squad = newSquad("Friends");
    const bad = record("x".repeat(500), NOW);
    bad.shares = [
      share("grant-1", "Claude Code", 40),
      share("grant-1", "Claude Code", 900),
      share("grant-1", "", 5),
      share("grant-2", "\x01", 5),
      { ...share("grant-3", "OpenCode", 5), grantId: "../up" },
    ];
    bad.relayUrl = "https://relay.example/" + "a".repeat(400);
    bad.directAddrs = ["192.168.1.2:4433", "not an addr", "1.2.3.4:99999", "[2001:db8::1]:4433"];
    const signedBad = signed(bo, squad.id, bad);
    expect(
      mergeSquad(squad, alice.id, { [bo.id]: signedBad, "../up": signedBad }, NOW),
    ).toBe(true);

    expect(Object.keys(squad.members).length).toBe(1);
    const stored = squad.members[bo.id];
    expect(stored.name.length).toBe(40);
    expect(stored.shares).toEqual([share("grant-1", "Claude Code", 40)]);
    expect(stored.relayUrl).toBeNull();
    expect(stored.directAddrs).toEqual(["192.168.1.2:4433", "[2001:db8::1]:4433"]);
    expect(offeredTools(squad, alice.id, NOW)).toEqual(["Claude Code"]);
    expect(offeredTools(squad, bo.id, NOW)).toEqual([]);
    expect(shareLeft(stored.shares[0])).toBe(30.0);
  });

  it("signs canonical sorted JSON over fixed fields and every field is tamper evident", () => {
    const { bo } = peers();
    const squad = newSquad("Friends");
    const rec = record("Bo", NOW);
    rec.relayUrl = "https://relay.example";
    rec.directAddrs = ["192.168.1.2:4433"];
    rec.shares = [share("grant-1", "Claude Code", 40)];
    let seen = "";
    const signedBy = signRecord(squad.id, bo.id, rec, (data) => {
      seen = new TextDecoder().decode(data);
      return bo.sign(data);
    });
    const parsed = JSON.parse(seen) as { squadId: string; peerId: string; record: Record<string, unknown> };
    expect(Object.keys(parsed)).toEqual(["peerId", "record", "squadId"]);
    expect(parsed.squadId).toBe(squad.id);
    expect(parsed.peerId).toBe(bo.id);
    expect(parsed.record.sig).toBeUndefined();
    expect(Object.keys(parsed.record)).toEqual([
      "directAddrs",
      "left",
      "name",
      "relayUrl",
      "shares",
      "updatedAt",
    ]);
    const shares = parsed.record.shares as Array<Record<string, unknown>>;
    expect(Object.keys(shares[0])).toEqual([
      "expiresAt",
      "grantId",
      "maxCostUsd",
      "ownerUsedPercent",
      "planShare",
      "resetsAt",
      "secret",
      "stopped",
      "tool",
      "usedPercent",
      "users",
    ]);
    expect(isSignedBy(squad.id, bo.id, signedBy)).toBe(true);

    expect(isSignedBy(squad.id, bo.id, { ...signedBy, name: "Evil" })).toBe(false);
    expect(isSignedBy(squad.id, bo.id, { ...signedBy, relayUrl: "https://evil.example" })).toBe(false);
    expect(isSignedBy(squad.id, bo.id, { ...signedBy, directAddrs: ["10.0.0.1:4433"] })).toBe(false);
    expect(isSignedBy(squad.id, bo.id, { ...signedBy, left: true })).toBe(false);
    expect(isSignedBy(squad.id, bo.id, { ...signedBy, updatedAt: iso(NOW + 1) })).toBe(false);
    expect(
      isSignedBy(squad.id, bo.id, {
        ...signedBy,
        shares: [{ ...signedBy.shares[0], usedPercent: 26 }],
      }),
    ).toBe(false);
    expect(
      isSignedBy(squad.id, bo.id, {
        ...signedBy,
        shares: [{ ...signedBy.shares[0], planShare: { window: "session", percent: 40 } }],
      }),
    ).toBe(false);
  });

  it("keeps tombstones from blocking active joins", () => {
    const { alice } = peers();
    const squad = newSquad("Friends");
    const active: Record<string, MemberRecord> = {};
    for (let i = 0; i < 64; i++) active[`peer-${i}`] = { ...record(`P${i}`, NOW), sig: "x" };
    expect(mergeSquad(squad, alice.id, active, NOW, () => true)).toBe(true);
    expect(presentMembers(squad).length).toBe(64);
    const extra = { "peer-extra": { ...record("X", NOW), sig: "x" } };
    expect(mergeSquad(squad, alice.id, extra, NOW, () => true)).toBe(false);
    const tombstone = { "gone-1": { ...record("G", NOW), left: true, sig: "x" } };
    expect(mergeSquad(squad, alice.id, tombstone, NOW, () => true)).toBe(true);
  });

  it("reads shares from another version", () => {
    const old = sharedSlice.parse(JSON.parse('{"grantId":"g","secret":"s","tool":"Claude Code","usedPercent":5.0}'));
    expect(old.users).toEqual([]);
    expect(old.stopped).toBeNull();
    expect(old.ownerUsedPercent).toBe(0);
    const newer = sharedSlice.parse(
      JSON.parse('{"grantId":"g","secret":"s","tool":"Claude Code","usedPercent":5.0,"stopped":"holiday"}'),
    );
    expect(newer.stopped).toBe("other");
  });

  it("accepts float-drifted 100 percent shares and clamps them", () => {
    const nearly = share("grant-1", "Claude Code", 100.00000000000001);
    const rec = record("Bo", NOW);
    rec.shares = [nearly];
    const cleaned = cleanRecord(rec);
    expect(cleaned.shares.length).toBe(1);
    expect(cleaned.shares[0].planShare?.percent).toBe(100);
    const weird = record("Bo", NOW);
    weird.shares = [share("grant-2", "\x01", 5)];
    expect(cleanRecord(weird).shares).toEqual([]);
  });

  it("builds pools from other members' live shares", () => {
    const { alice, bo, carol } = peers();
    const squad = newSquad("Friends");
    const own = record("Alice", NOW);
    own.shares = [share("g-alice", "OpenCode", 10)];
    updateOwn(squad, alice.id, own, NOW, alice.sign);
    const boRec = record("Bo", NOW);
    boRec.shares = [
      share("g-bo", "Claude Code", 40),
      share("g-old", "Claude Code", 10, { expiresAt: iso(NOW - 1) }),
      share("g-bo-oc", "OpenCode", 20),
    ];
    const carolRec = record("Carol", NOW);
    carolRec.shares = [share("g-carol", "Claude Code", 50)];
    expect(mergeSquad(squad, alice.id, { [bo.id]: signed(bo, squad.id, boRec) }, NOW)).toBe(true);
    expect(mergeSquad(squad, alice.id, { [carol.id]: signed(carol, squad.id, carolRec) }, NOW)).toBe(true);

    const claude = poolId(squad, "Claude Code");
    expect(claude).toBe(sanitizeT3Id(`${squad.id}-Claude Code`));
    const refs = sharesFor(squad, alice.id, claude, NOW);
    expect(refs.map((ref) => ref.share.grantId).sort()).toEqual(["g-bo", "g-carol"]);
    expect(isExpired(boRec.shares[1], NOW)).toBe(true);
    expect(isExpired(boRec.shares[0], NOW)).toBe(false);
    expect(offeredTools(squad, alice.id, NOW)).toEqual(["Claude Code", "OpenCode"]);
    expect(offeredTools(squad, bo.id, NOW)).toEqual(["Claude Code", "OpenCode"]);
  });

  it("predicts the next share and skips stopped or empty ones", () => {
    const { alice, bo, carol } = peers();
    const squad = newSquad("Friends");
    const boRec = record("Bo", NOW);
    boRec.shares = [share("g-bo", "Claude Code", 20, { usedPercent: 0 })];
    const carolRec = record("Carol", NOW);
    carolRec.shares = [share("g-carol", "Claude Code", 50, { usedPercent: 0 })];
    mergeSquad(squad, alice.id, { [bo.id]: signed(bo, squad.id, boRec) }, NOW);
    mergeSquad(squad, alice.id, { [carol.id]: signed(carol, squad.id, carolRec) }, NOW);
    const pool = poolId(squad, "Claude Code");

    expect(nextShare(squad, alice.id, pool, NOW)?.share.grantId).toBe("g-carol");
    squad.lastUsed[pool] = "g-bo";
    expect(nextShare(squad, alice.id, pool, NOW)?.share.grantId).toBe("g-bo");
    squad.lastUsed[pool] = "missing";
    expect(nextShare(squad, alice.id, pool, NOW)?.share.grantId).toBe("g-carol");
    expect(nextShare(squad, alice.id, pool, NOW, (peer) => peer === bo.id)?.share.grantId).toBe("g-bo");
    expect(nextShare(squad, alice.id, pool, NOW, () => false)).toBeNull();

    squad.members[carol.id].shares[0].stopped = "paused";
    expect(nextShare(squad, alice.id, pool, NOW)?.share.grantId).toBe("g-bo");
    squad.members[carol.id].shares[0].stopped = null;
    squad.members[carol.id].shares[0].usedPercent = 100;
    expect(nextShare(squad, alice.id, pool, NOW)?.share.grantId).toBe("g-bo");
  });

  it("prefers a plan share over a larger dollar number", () => {
    const { alice, bo, carol } = peers();
    const squad = newSquad("Friends");
    const boRec = record("Bo", NOW);
    boRec.shares = [share("g-plan", "Claude Code", 15, { usedPercent: 0 })];
    const carolRec = record("Carol", NOW);
    carolRec.shares = [
      share("g-usd", "Claude Code", 0, { planShare: null, maxCostUsd: 20, usedPercent: 0 }),
    ];
    mergeSquad(squad, alice.id, { [bo.id]: signed(bo, squad.id, boRec) }, NOW);
    mergeSquad(squad, alice.id, { [carol.id]: signed(carol, squad.id, carolRec) }, NOW);
    const pool = poolId(squad, "Claude Code");
    expect(nextShare(squad, alice.id, pool, NOW)?.share.grantId).toBe("g-plan");
  });

  it("asks members and picks the share with the most left, falling back from last used", async () => {
    const { alice, bo, carol } = peers();
    const squad = newSquad("Friends");
    const boRec = record("Bo", NOW);
    boRec.shares = [share("g-bo", "Claude Code", 20, { usedPercent: 10 })];
    const carolRec = record("Carol", NOW);
    carolRec.shares = [share("g-carol", "Claude Code", 50, { usedPercent: 10 })];
    mergeSquad(squad, alice.id, { [bo.id]: signed(bo, squad.id, boRec) }, NOW);
    mergeSquad(squad, alice.id, { [carol.id]: signed(carol, squad.id, carolRec) }, NOW);
    const pool = poolId(squad, "Claude Code");

    const pinged: string[] = [];
    const first = await pickShare(squad, alice.id, pool, NOW, async (choice) => {
      pinged.push(choice.share.grantId);
      return choice.share.grantId === "g-bo" ? 50 : 5;
    });
    expect(first).toMatchObject({ ok: true, changed: true });
    if (first.ok) expect(first.choice.share.grantId).toBe("g-carol");
    expect(squad.lastUsed[pool]).toBe("g-carol");

    pinged.length = 0;
    const sticky = await pickShare(squad, alice.id, pool, NOW, async (choice) => {
      pinged.push(choice.share.grantId);
      return choice.share.grantId === "g-carol" ? 40 : 0;
    });
    expect(sticky).toMatchObject({ ok: true, changed: false });
    if (sticky.ok) expect(sticky.choice.share.grantId).toBe("g-carol");
    expect(pinged).toEqual(["g-carol"]);

    pinged.length = 0;
    const failover = await pickShare(squad, alice.id, pool, NOW, async (choice) => {
      pinged.push(choice.share.grantId);
      return choice.share.grantId === "g-carol" ? null : 20;
    });
    expect(failover).toMatchObject({ ok: true, changed: true });
    if (failover.ok) expect(failover.choice.share.grantId).toBe("g-bo");
    expect(pinged).toEqual(["g-carol", "g-bo"]);
    expect(squad.lastUsed[pool]).toBe("g-bo");

    const offline = await pickShare(squad, alice.id, pool, NOW, async () => null);
    expect(offline).toEqual({
      ok: false,
      message: "Nobody in Friends is online with anything left to share. Try again later.",
    });
    const empty = await pickShare(squad, alice.id, poolId(squad, "Nothing"), NOW, async () => 0);
    expect(empty).toEqual({
      ok: false,
      message: "Nobody else in Friends has put this in the pool right now.",
    });
    squad.members[bo.id].shares[0].stopped = "paused";
    squad.members[carol.id].shares[0].stopped = "paused";
    const stopped = await pickShare(squad, alice.id, pool, NOW, async () => 0);
    expect(stopped).toEqual({
      ok: false,
      message: "Nobody in Friends is online with anything left to share. Try again later.",
    });
  });

  it("leaving writes a signed tombstone that old copies cannot undo", () => {
    const { alice, bo } = peers();
    const squad = newSquad("Friends");
    const boRec = record("Bo", NOW);
    boRec.shares = [share("g-bo", "Claude Code", 10)];
    const boSigned = signed(bo, squad.id, boRec);
    expect(mergeSquad(squad, alice.id, { [bo.id]: boSigned }, NOW)).toBe(true);
    expect(presentMembers(squad).some(([peer]) => peer === bo.id)).toBe(true);

    expect(leaveSquad(squad, bo.id, NOW + 5_000, bo.sign)).toBe(true);
    const gone = squad.members[bo.id];
    expect(gone.left).toBe(true);
    expect(gone.shares).toEqual([]);
    expect(gone.name).toBe("Bo");
    expect(isSignedBy(squad.id, bo.id, gone)).toBe(true);
    expect(presentMembers(squad).some(([peer]) => peer === bo.id)).toBe(false);
    expect(mergeSquad(squad, alice.id, { [bo.id]: boSigned }, NOW + 5_000)).toBe(false);
    expect(squad.members[bo.id].left).toBe(true);
    expect(leaveSquad(squad, bo.id, NOW + 6_000, bo.sign)).toBe(false);
  });
});
