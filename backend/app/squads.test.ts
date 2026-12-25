import { afterEach, describe, expect, it, vi } from "vitest";
import type { ContributeInput } from "../../src/lib/api";
import { decodeSquadInvite } from "../domain/ticket";
import { isSignedBy, poolId, presentMembers } from "../domain/squad";
import { syncSquad } from "../peer/sync";
import type { BorrowedQuota, MemberRecord, SharedSlice, Squad } from "../types";
import { nowIso } from "../util";
import { previewCode, redeemCode } from "./codes";
import {
  connectSquadPools,
  contributeToSquad,
  createSquad,
  getSquadCode,
  joinSquad,
  leaveSquad,
  peerContextFor,
  pickSquadShare,
  poolAccounts,
  squadViews,
  takeBackFromSquad,
  undoSquadContribution,
  liveSquad,
  updateSquadShareUsage,
} from "./squads";
import { claudeReading, world } from "./testing";

const computers = world();
afterEach(async () => {
  vi.restoreAllMocks();
  await computers.cleanUp();
});

const weekly = (squadId: string, percent: number, ends: ContributeInput["ends"]): ContributeInput => ({
  squadId,
  localProviderId: "claude-code",
  planShare: { window: "weekly", percent },
  usd: null,
  ends,
});

const dollars = (squadId: string, usd: number, ends: ContributeInput["ends"]): ContributeInput => ({
  squadId,
  localProviderId: "claude-code",
  planShare: null,
  usd,
  ends,
});

function slice(
  grantId: string,
  tool: string,
  percent: number,
  over: Partial<SharedSlice> = {},
): SharedSlice {
  return {
    grantId,
    secret: "s",
    tool,
    planShare: { window: "weekly", percent },
    maxCostUsd: null,
    expiresAt: null,
    usedPercent: 0,
    ownerUsedPercent: 0,
    stopped: null,
    users: [],
    resetsAt: null,
    ...over,
  };
}

function member(name: string, shares: SharedSlice[], over: Partial<MemberRecord> = {}): MemberRecord {
  return {
    name,
    relayUrl: null,
    directAddrs: [],
    shares,
    left: false,
    updatedAt: nowIso(0),
    sig: "",
    ...over,
  };
}

function setMember(squad: Squad, peerId: string, record: MemberRecord) {
  squad.members[peerId] = record;
}

describe("squads and invites", () => {
  it("creates a squad with its own signed record and gives a readable invite", async () => {
    const ana = await computers.computer("Ana");
    const squad = await createSquad(ana, "  The crew  ");
    expect(squad.id).toMatch(/^squad-[0-9a-f]{12}$/);
    expect(squad.name).toBe("The crew");
    expect(squad.members).toHaveLength(1);
    expect(squad.members[0]).toMatchObject({ peerId: ana.network.id, name: "Ana", online: true, shares: [] });
    expect(squad.tools).toEqual([]);
    const stored = ana.store.state.squads[0];
    expect(isSignedBy(stored.id, ana.network.id, stored.members[ana.network.id])).toBe(true);
    await expect(createSquad(ana, " \x01 ")).rejects.toThrow("Give the squad a name.");

    const code = await getSquadCode(ana, squad.id);
    expect(code.startsWith("SQ-")).toBe(true);
    await expect(previewCode(ana, code)).resolves.toEqual({
      kind: "squad",
      squadName: "The crew",
      invitedBy: "Ana",
      members: 1,
    });
    await expect(getSquadCode(ana, "squad-nope")).rejects.toThrow("That squad no longer exists here.");
    await expect(redeemCode(ana, code, false)).rejects.toThrow(
      "This is your own squad's code. Send it to a friend instead.",
    );
  });

  it("joins a friend with an invite and meets everyone online", async () => {
    const ana = await computers.computer("Ana");
    const bo = await computers.computer("Bo");
    const squad = await createSquad(ana, "The crew");
    const code = await getSquadCode(ana, squad.id);
    const joined = await redeemCode(bo, code, false);
    expect(joined.kind).toBe("squad");
    if (joined.kind === "squad") {
      expect(joined.squad.members.map((m) => m.name).sort()).toEqual(["Ana", "Bo"]);
      expect(joined.squad.members.every((m) => m.online)).toBe(true);
    }
    const onAna = presentMembers(ana.store.state.squads[0]);
    expect(onAna.map(([, m]) => m.name).sort()).toEqual(["Ana", "Bo"]);
    const boRec = ana.store.state.squads[0].members[bo.network.id];
    expect(isSignedBy(squad.id, bo.network.id, boRec)).toBe(true);
  });

  it("rejoining repairs the inviter's stale address but a different secret is refused", async () => {
    const ana = await computers.computer("Ana");
    const bo = await computers.computer("Bo");
    const squad = await createSquad(ana, "The crew");
    const first = await getSquadCode(ana, squad.id);
    await joinSquad(bo, decodeSquadInvite(first), false);
    ana.network.addr = () => ({
      id: ana.network.id,
      relayUrl: "https://new.example/relay/",
      directAddrs: ["10.0.0.9:5000"],
    });
    const fresh = await getSquadCode(ana, squad.id);
    const invite = decodeSquadInvite(fresh);
    await expect(joinSquad(bo, { ...invite, secret: "differentsecret" }, false)).rejects.toThrow(
      "different squad",
    );
    await ana.network.close();
    bo.store.reached.set(ana.network.id, false);
    await joinSquad(bo, invite, false);
    const kept = bo.store.state.squads[0].members[ana.network.id];
    expect(kept.relayUrl).toBe("https://new.example/relay/");
    expect(kept.directAddrs).toEqual(["10.0.0.9:5000"]);
  });

  it("leaves, revokes its grants, and a fresh joiner refuses a departed member's old invite", async () => {
    const ana = await computers.computer("Ana");
    const bo = await computers.computer("Bo");
    const cy = await computers.computer("Cy");
    claudeReading(ana);
    const squad = await createSquad(ana, "The crew");
    const code = await getSquadCode(ana, squad.id);
    await joinSquad(bo, decodeSquadInvite(code), false);
    await contributeToSquad(ana, weekly(squad.id, 20, { kind: "never" }));
    await leaveSquad(ana, squad.id);
    expect(ana.store.state.squads).toEqual([]);
    expect(ana.store.state.issuedGrants.find((g) => g.squadId === squad.id)?.revoked).toBe(true);
    // Bo heard the goodbye over the live connection.
    expect(presentMembers(bo.store.state.squads[0]).map(([, m]) => m.name)).toEqual(["Bo"]);
    await expect(leaveSquad(ana, squad.id)).rejects.toThrow("That squad no longer exists here.");
    await expect(redeemCode(ana, code, false)).rejects.toThrow("You made this code before you left");

    await expect(redeemCode(cy, code, false)).rejects.toThrow(
      "invite code is from someone who has left it",
    );
    expect(cy.store.state.squads).toEqual([]);
  });
});

describe("the pool", () => {
  it("adds to a share with the same end and starts a new one with a different end", async () => {
    const ana = await computers.computer("Ana");
    claudeReading(ana);
    const squad = await createSquad(ana, "The crew");
    const resetWeekly = { kind: "reset" as const, window: "weekly" as const };
    const weeklyReset = new Date(ana.time + 7 * 86_400_000).toISOString();
    await contributeToSquad(ana, weekly(squad.id, 40, resetWeekly));
    expect(ana.store.state.issuedGrants).toHaveLength(1);
    const first = ana.store.state.issuedGrants[0];
    expect(first).toMatchObject({
      borrowerName: "The crew",
      squadId: squad.id,
      policy: { mode: "perFriendBudget", planShare: { window: "weekly", percent: 40 }, expiresAt: weeklyReset },
    });
    await contributeToSquad(ana, weekly(squad.id, 2, resetWeekly));
    expect(ana.store.state.issuedGrants).toHaveLength(1);
    expect(ana.store.state.issuedGrants[0].policy.planShare?.percent).toBe(42);

    await contributeToSquad(ana, weekly(squad.id, 5, { kind: "after", secs: 7200 }));
    expect(ana.store.state.issuedGrants).toHaveLength(2);
    const view = squadViews(ana)[0];
    const mine = view.members.find((m) => m.peerId === ana.network.id)!;
    expect(mine.shares).toHaveLength(2);
    expect(mine.shares.map((s) => s.planShare?.percent).sort()).toEqual([42, 5]);
    expect(view.tools).toEqual([{ tool: "Claude Code", t3Configured: false, nextGrantId: null }]);
  });

  it("keeps the later end when merging two shares that end close together", async () => {
    const ana = await computers.computer("Ana");
    claudeReading(ana);
    const squad = await createSquad(ana, "The crew");
    await contributeToSquad(ana, weekly(squad.id, 5, { kind: "after", secs: 7200 }));
    const longEnd = new Date(ana.time + 7200_000).toISOString();
    ana.advance(5 * 60_000);
    await contributeToSquad(ana, weekly(squad.id, 5, { kind: "after", secs: 114 * 60 }));
    expect(ana.store.state.issuedGrants).toHaveLength(1);
    expect(ana.store.state.issuedGrants[0].policy.planShare?.percent).toBe(10);
    expect(ana.store.state.issuedGrants[0].policy.expiresAt).toBe(longEnd);
  });

  it("never promises a squad more than 100 percent, and clamps float drift", async () => {
    const ana = await computers.computer("Ana");
    claudeReading(ana);
    const a = await createSquad(ana, "A");
    const b = await createSquad(ana, "B");
    await contributeToSquad(ana, weekly(a.id, 80, { kind: "never" }));
    await contributeToSquad(ana, weekly(b.id, 80, { kind: "never" }));
    // Each squad has its own count, as in 0.3.0.
    expect(ana.store.state.issuedGrants.find((g) => g.squadId === b.id)?.policy.planShare?.percent).toBe(80);
    await contributeToSquad(ana, weekly(b.id, 80, { kind: "never" }));
    expect(ana.store.state.issuedGrants.find((g) => g.squadId === b.id)?.policy.planShare?.percent).toBe(100);
    await expect(contributeToSquad(ana, weekly(b.id, 1, { kind: "never" }))).rejects.toThrow(
      "All of that limit is in the pool already.",
    );

    const cy = await computers.computer("Cy");
    claudeReading(cy);
    const c = await createSquad(cy, "C");
    await contributeToSquad(cy, weekly(c.id, 33.3, { kind: "never" }));
    await contributeToSquad(cy, weekly(c.id, 33.3, { kind: "never" }));
    await contributeToSquad(cy, weekly(c.id, 33.4, { kind: "never" }));
    const kept = cy.store.state.issuedGrants.find((g) => g.squadId === c.id)!;
    expect(kept.policy.planShare?.percent).toBe(100);
  });

  it("shares dollars, refilling open-ended ones weekly, and rejects invalid input", async () => {
    const ana = await computers.computer("Ana");
    claudeReading(ana);
    const squad = await createSquad(ana, "The crew");
    await contributeToSquad(ana, dollars(squad.id, 5, { kind: "never" }));
    const open = ana.store.state.issuedGrants[0];
    expect(open.policy).toMatchObject({
      mode: "perFriendBudget",
      maxCostUsd: 5,
      maxTokens: null,
      lenderMinRemainingPct: null,
      planShare: null,
      expiresAt: null,
      windowSecs: 7 * 24 * 3600,
    });
    await contributeToSquad(ana, dollars(squad.id, 6, { kind: "after", secs: 7200 }));
    expect(ana.store.state.issuedGrants).toHaveLength(2);
    expect(ana.store.state.issuedGrants[1].policy.windowSecs).toBeNull();
    expect(ana.store.state.issuedGrants[1].policy.expiresAt).toBe(
      new Date(ana.time + 7200_000).toISOString(),
    );
    expect(squadViews(ana)[0].members[0].shares).toHaveLength(2);

    await expect(contributeToSquad(ana, dollars(squad.id, 0, { kind: "never" }))).rejects.toThrow(
      "Enter a dollar amount above zero.",
    );
    await expect(
      contributeToSquad(ana, {
        squadId: squad.id,
        localProviderId: "claude-code",
        planShare: { window: "weekly", percent: 10 },
        usd: 5,
        ends: { kind: "never" },
      }),
    ).rejects.toThrow("Pick a percentage or a dollar amount.");
    await expect(
      contributeToSquad(ana, {
        squadId: squad.id,
        localProviderId: "claude-code",
        planShare: null,
        usd: null,
        ends: { kind: "never" },
      }),
    ).rejects.toThrow("Pick a percentage or a dollar amount.");
    await expect(contributeToSquad(ana, weekly(squad.id, 0, { kind: "never" }))).rejects.toThrow(
      "Pick a percentage between 1 and 100.",
    );
    await expect(
      contributeToSquad(ana, weekly(squad.id, 10, { kind: "after", secs: 0 })),
    ).rejects.toThrow("Limits have to be above zero.");
    await expect(
      contributeToSquad(ana, { ...weekly(squad.id, 10, { kind: "never" }), squadId: "squad-nope" }),
    ).rejects.toThrow("That squad no longer exists here.");
    await expect(
      contributeToSquad(ana, { ...weekly(squad.id, 10, { kind: "never" }), localProviderId: "nope" }),
    ).rejects.toThrow("Local provider 'nope' not found");
    await expect(
      contributeToSquad(ana, { ...weekly(squad.id, 10, { kind: "never" }), localProviderId: "opencode" }),
    ).rejects.toThrow("OpenCode");

    const sessionShare: ContributeInput = {
      ...weekly(squad.id, 5, { kind: "reset", window: "session" }),
      localProviderId: "opencode",
    };
    await expect(contributeToSquad(ana, sessionShare)).rejects.toThrow("OpenCode");
  });

  it("undoes a new share, restores a grown one, and refuses one already used", async () => {
    const ana = await computers.computer("Ana");
    claudeReading(ana);
    const squad = await createSquad(ana, "The crew");
    await contributeToSquad(ana, weekly(squad.id, 20, { kind: "never" }));
    const fresh = ana.store.state.issuedGrants[0];
    await undoSquadContribution(ana, squad.id, fresh.id, null);
    expect(fresh.revoked).toBe(true);
    expect(squadViews(ana)[0].members[0].shares).toEqual([]);

    await contributeToSquad(ana, weekly(squad.id, 20, { kind: "never" }));
    const grown = ana.store.state.issuedGrants.find((g) => !g.revoked)!;
    await contributeToSquad(ana, weekly(squad.id, 5, { kind: "never" }));
    expect(grown.policy.planShare?.percent).toBe(25);
    await undoSquadContribution(ana, squad.id, grown.id, 20);
    expect(grown.revoked).toBe(false);
    expect(grown.policy.planShare?.percent).toBe(20);

    grown.usage.turns = 1;
    await expect(undoSquadContribution(ana, squad.id, grown.id, 20)).rejects.toThrow(
      "Someone has already started using that share, so it can't be undone.",
    );
    grown.usage.turns = 0;
    grown.usage.planUsedPct = 5;
    await expect(undoSquadContribution(ana, squad.id, grown.id, 20)).rejects.toThrow(
      "Someone has already started using that share, so it can't be undone.",
    );
    grown.usage.planUsedPct = 0;
    ana.store.activeSessions.push({
      sessionId: "s1",
      grantId: grown.id,
      borrowerName: "Bo",
      borrowerPeerId: "bo",
      providerLabel: "Claude Code",
      startedAt: nowIso(ana.time),
    });
    await expect(undoSquadContribution(ana, squad.id, grown.id, 20)).rejects.toThrow(
      "Someone has already started using that share, so it can't be undone.",
    );
    ana.store.activeSessions.pop();

    await expect(undoSquadContribution(ana, "squad-nope", grown.id, null)).rejects.toThrow(
      "That squad no longer exists here.",
    );
    await expect(undoSquadContribution(ana, squad.id, "grant-nope", null)).rejects.toThrow(
      "Grant not found",
    );
    await expect(undoSquadContribution(ana, squad.id, grown.id, 150)).rejects.toThrow(
      "Pick a percentage between 1 and 100.",
    );

    const dollar = await createSquad(ana, "Dollars");
    await contributeToSquad(ana, dollars(dollar.id, 5, { kind: "never" }));
    const dollarGrant = ana.store.state.issuedGrants.find((g) => g.squadId === dollar.id)!;
    await expect(undoSquadContribution(ana, dollar.id, dollarGrant.id, 5)).rejects.toThrow(
      "can't be shrunk",
    );
  });

  it("takes back one share or all of them, and validates the ids", async () => {
    const ana = await computers.computer("Ana");
    claudeReading(ana);
    const squad = await createSquad(ana, "The crew");
    await contributeToSquad(ana, weekly(squad.id, 10, { kind: "never" }));
    await contributeToSquad(ana, weekly(squad.id, 5, { kind: "after", secs: 7200 }));
    const [one, two] = ana.store.state.issuedGrants;
    await takeBackFromSquad(ana, squad.id, one.id);
    expect(one.revoked).toBe(true);
    expect(two.revoked).toBe(false);
    expect(squadViews(ana)[0].members[0].shares).toHaveLength(1);
    await takeBackFromSquad(ana, squad.id, null);
    expect(two.revoked).toBe(true);
    expect(squadViews(ana)[0].members[0].shares).toEqual([]);

    await expect(takeBackFromSquad(ana, "squad-nope", null)).rejects.toThrow(
      "That squad no longer exists here.",
    );
    await expect(takeBackFromSquad(ana, squad.id, "grant-nope")).rejects.toThrow("Grant not found");
  });
});

describe("what a squad shows", () => {
  it("lists members, clears offline users, drops expired shares and resets old windows", async () => {
    const ana = await computers.computer("Ana");
    await createSquad(ana, "The crew");
    const stored = ana.store.state.squads[0];
    const boId = "bo-peer";
    const cyId = "cy-peer";
    setMember(
      stored,
      boId,
      member("Bo", [
        slice("g-bo", "Claude Code", 40),
        slice("g-old", "Claude Code", 10, { expiresAt: nowIso(ana.time - 1000) }),
        slice("g-reset", "OpenCode", 30, {
          usedPercent: 100,
          ownerUsedPercent: 10,
          stopped: "used",
          resetsAt: nowIso(ana.time - 1),
        }),
        slice("g-paused", "OpenCode", 5, {
          usedPercent: 100,
          stopped: "paused",
          resetsAt: nowIso(ana.time - 1),
        }),
      ]),
    );
    setMember(
      stored,
      cyId,
      member("Cy", [
        slice("g-cy", "Claude Code", 30, {
          users: [{ peerId: "u", name: "U", since: nowIso(ana.time) }],
        }),
      ]),
    );
    stored.t3Tools = ["Claude Code"];
    ana.store.reached.set(boId, true);
    ana.store.reached.set(cyId, false);

    const view = squadViews(ana)[0];
    expect(view.members.map((m) => m.name)).toEqual(["Ana", "Bo", "Cy"]);
    const bo = view.members.find((m) => m.name === "Bo")!;
    expect(bo.online).toBe(true);
    expect(bo.shares.map((s) => s.grantId)).toEqual(["g-bo", "g-reset", "g-paused"]);
    const reset = bo.shares.find((s) => s.grantId === "g-reset")!;
    expect(reset).toMatchObject({
      usedPercent: 0,
      ownerUsedPercent: 0,
      stopped: null,
      resetsAt: null,
    });
    const paused = bo.shares.find((s) => s.grantId === "g-paused")!;
    expect(paused).toMatchObject({ stopped: "paused", usedPercent: 100, resetsAt: null });
    const cy = view.members.find((m) => m.name === "Cy")!;
    expect(cy.online).toBe(false);
    expect(cy.shares[0].users).toEqual([]);
    expect(view.tools).toEqual([
      { tool: "Claude Code", t3Configured: true, nextGrantId: "g-bo" },
      { tool: "OpenCode", t3Configured: false, nextGrantId: null },
    ]);
  });

  it("weights pool accounts by share size and labels paused, empty and offline pools", async () => {
    const ana = await computers.computer("Ana");
    await createSquad(ana, "The crew");
    const stored = ana.store.state.squads[0];
    stored.t3Tools = ["Claude Code"];
    const pool = poolId(stored, "Claude Code");
    setMember(
      stored,
      "bo-peer",
      member("Bo", [slice("g-bo", "Claude Code", 10, { usedPercent: 100, stopped: "used" })]),
    );
    setMember(stored, "cy-peer", member("Cy", [slice("g-cy", "Claude Code", 80)]));
    ana.store.reached.set("bo-peer", true);
    ana.store.reached.set("cy-peer", true);
    let [account] = poolAccounts(ana);
    expect(account).toMatchObject({
      id: pool,
      label: "Claude Code (The crew)",
      anyoneOnline: true,
      paused: false,
      empty: false,
      next: "Cy",
    });
    expect(account.usedPercent).toBeCloseTo((10 * 100 + 80 * 0) / 90, 9);

    stored.members["bo-peer"].shares[0].stopped = "paused";
    stored.members["cy-peer"].shares[0].stopped = "paused";
    [account] = poolAccounts(ana);
    expect(account).toMatchObject({ paused: true, next: null, usedPercent: 100 });

    ana.store.reached.set("bo-peer", false);
    ana.store.reached.set("cy-peer", false);
    stored.members["bo-peer"].shares[0].stopped = null;
    stored.members["cy-peer"].shares[0].stopped = null;
    [account] = poolAccounts(ana);
    expect(account).toMatchObject({ anyoneOnline: false, empty: false, next: null, usedPercent: 100 });

    setMember(stored, "bo-peer", member("Bo", []));
    setMember(stored, "cy-peer", member("Cy", []));
    ana.store.reached.set("bo-peer", true);
    ana.store.reached.set("cy-peer", false);
    [account] = poolAccounts(ana);
    expect(account).toMatchObject({ anyoneOnline: true, empty: true, next: null });
  });

  it("updates a squad share from a live frame and saves it", async () => {
    const ana = await computers.computer("Ana");
    await createSquad(ana, "The crew");
    const stored = ana.store.state.squads[0];
    const pool = poolId(stored, "Claude Code");
    setMember(stored, "bo-peer", member("Bo", [slice("g-bo", "Claude Code", 40)]));
    const quota: BorrowedQuota = {
      grantId: "g-bo",
      providerInstanceId: pool,
      displayName: "Bo's Claude Code",
      policyMode: "perFriendBudget",
      usedPercent: 42,
      lenderRemainingPct: null,
      lenderFloorPct: null,
      resetsAt: nowIso(ana.time + 60_000),
      online: true,
      paused: false,
      revoked: false,
      planShare: { window: "weekly", percent: 40 },
      expiresAt: null,
    };
    await updateSquadShareUsage(ana, { poolId: pool, peerId: "bo-peer", grantId: "g-bo" }, quota);
    const updated = liveSquad(ana.store, stored).members["bo-peer"].shares[0];
    expect(updated).toMatchObject({ usedPercent: 42, stopped: null, resetsAt: quota.resetsAt });
    expect(updated.ownerUsedPercent).toBeLessThanOrEqual(42);
    expect(ana.store.reached.get("bo-peer")).toBe(true);
    // Bo signed their record, so it is left exactly as they sent it.
    expect(stored.members["bo-peer"].shares[0].usedPercent).not.toBe(42);
  });
});

describe("choosing a share from a pool", () => {
  async function pair() {
    const ana = await computers.computer("Ana");
    const bo = await computers.computer("Bo");
    claudeReading(ana);
    const squad = await createSquad(ana, "The crew");
    const code = await getSquadCode(ana, squad.id);
    await joinSquad(bo, decodeSquadInvite(code), false);
    await contributeToSquad(ana, weekly(squad.id, 50, { kind: "never" }));
    await syncSquad(peerContextFor(ana), squad.id);
    return { ana, bo, squadId: squad.id };
  }

  it("picks the member with something left, remembers them, and proves membership", async () => {
    const { ana, bo, squadId } = await pair();
    const stored = bo.store.state.squads.find((s) => s.id === squadId)!;
    const pool = poolId(stored, "Claude Code");
    const anaGrant = ana.store.state.issuedGrants[0];
    const picked = await pickSquadShare(bo, pool);
    expect(picked && !("error" in picked)).toBe(true);
    if (!picked || "error" in picked) return;
    expect(picked.ticket).toMatchObject({
      grantId: anaGrant.id,
      providerInstanceId: pool,
      displayName: "Ana's Claude Code",
      lenderName: "Ana",
      lenderNodeId: ana.network.id,
      secret: anaGrant.secret,
    });
    expect(picked.ticket.policy.planShare).toEqual({ window: "weekly", percent: 50 });
    expect(picked.squad.squadId).toBe(squadId);
    expect(picked.squad.secret).toBe(stored.secret);
    expect(isSignedBy(squadId, bo.network.id, picked.squad.record)).toBe(true);
    expect(stored.lastUsed[pool]).toBe(anaGrant.id);

    const skipped = await pickSquadShare(bo, pool, new Set([anaGrant.id]));
    expect(skipped && "error" in skipped).toBe(true);
    await expect(pickSquadShare(bo, "squad-nope-claude-code")).resolves.toBeNull();

    ana.store.state.lendingEnabled = false;
    const paused = await pickSquadShare(bo, pool);
    expect(paused && "error" in paused).toBe(true);
    if (paused && "error" in paused) expect(paused.error).toContain("Nobody in The crew");
  });
});

describe("connecting pools to T3 Code", () => {
  it("does nothing when T3 Code isn't configured", async () => {
    const ana = await computers.computer("Ana");
    await createSquad(ana, "The crew");
    ana.store.state.squads[0].members["bo-peer"] = member("Bo", [
      slice("g-bo", "Claude Code", 10),
    ]);
    await expect(connectSquadPools(ana)).resolves.toBeUndefined();
    expect(ana.store.state.squads[0].t3Tools).toEqual([]);
  });
});
