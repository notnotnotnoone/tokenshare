import { describe, expect, it } from "vitest";
import type { Network } from "../net/channel";
import { memoryHub } from "../net/memory";
import { sharedSlice, type MemberRecord, type SharedSlice } from "../types";
import {
  cleanRecord,
  isSignedBy,
  leaveSquad,
  mergeRemovals,
  mergeSquad,
  newSquad,
  presentMembers,
  removeMember,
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
    expect(newSquad("   ").name).toBe("");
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

  it("removes offline members via signed records and heals if they return", () => {
    const { alice, bo, carol: ghost } = peers();
    const squad = newSquad("goon group");
    updateOwn(squad, alice.id, record("Alice", NOW), NOW, alice.sign);
    updateOwn(squad, bo.id, record("Bo", NOW), NOW, bo.sign);
    updateOwn(squad, ghost.id, record("Ghost", NOW), NOW, ghost.sign);

    expect(removeMember(squad, alice.id, alice.id, NOW + 1_000, alice.sign)).toBe(false);
    expect(removeMember(squad, alice.id, ghost.id, NOW + 1_000, alice.sign)).toBe(true);
    expect(presentMembers(squad).map(([p]) => p)).not.toContain(ghost.id);

    // Bo accepts Alice's signed removal.
    const boCopy = structuredClone({ ...squad, removed: undefined });
    expect(mergeRemovals(boCopy, bo.id, squad.removed, NOW + 2_000)).toBe(true);
    expect(presentMembers(boCopy).map(([p]) => p)).not.toContain(ghost.id);

    // A forged removal is ignored.
    const forged = { [bo.id]: { at: new Date(NOW + 5_000).toISOString(), by: alice.id, sig: "00".repeat(64) } };
    expect(mergeRemovals(boCopy, bo.id, forged, NOW + 5_000)).toBe(false);
    expect(presentMembers(boCopy).map(([p]) => p)).toContain(bo.id);

    // If the removed peer actually comes back online, it automatically bumps its own record past the removal.
    const ghostCopy = structuredClone({ ...squad, removed: undefined });
    expect(mergeRemovals(ghostCopy, ghost.id, squad.removed, NOW + 3_000, undefined, ghost.sign)).toBe(true);
    expect(Date.parse(ghostCopy.members[ghost.id].updatedAt)).toBeGreaterThan(Date.parse(squad.removed![ghost.id].at));
    expect(mergeSquad(boCopy, bo.id, { [ghost.id]: ghostCopy.members[ghost.id] }, NOW + 4_000)).toBe(true);
    expect(presentMembers(boCopy).map(([p]) => p)).toContain(ghost.id);
  });
});
