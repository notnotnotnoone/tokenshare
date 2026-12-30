import { describe, expect, it } from "vitest";
import { memoryHub } from "../net/memory";
import { defaultState } from "../store";
import type { BorrowedGrant, Grant, MemberRecord } from "../types";
import { createGrant } from "./grant";
import { groupMember, mayUseGrant, noteAnswer, pickDirect } from "./direct";
import { newSquad, removeMember, signRecord } from "./squad";

const NOW = Date.parse("2026-06-01T12:00:00.000Z");

function memberRecord(name: string, updatedAt: string): MemberRecord {
  return {
    name,
    relayUrl: null,
    directAddrs: [],
    shares: [],
    left: false,
    updatedAt,
    sig: "",
  };
}

function directGrant(toPeerId: string, toName: string, squadId: string, over: Partial<Grant> = {}): Grant {
  const grant = createGrant(
    "Ana",
    toName,
    "Claude Code",
    "claude-code",
    {
      mode: "perFriendBudget",
      maxCostUsd: 10,
      maxTokens: null,
      lenderMinRemainingPct: null,
      windowSecs: null,
      planShare: null,
      expiresAt: null,
    },
    NOW,
  );
  return {
    ...grant,
    direct: {
      squadId,
      everyone: false,
      startSecs: 3600,
      to: [{ peerId: toPeerId, name: toName, answer: "waiting" }],
    },
    ...over,
  };
}

function borrowed(grantId: string, over: Partial<BorrowedGrant["quota"]> = {}, policyOver: Partial<BorrowedGrant["ticket"]["policy"]> = {}): BorrowedGrant {
  return {
    ticket: {
      version: 1,
      grantId,
      providerInstanceId: "ts-from-0123456789abcdef01234567",
      displayName: "Ana's Claude Code",
      lenderName: "Ana",
      lenderNodeId: "ana-peer",
      lenderRelayUrl: null,
      lenderDirectAddrs: [],
      secret: "secret",
      policy: {
        mode: "perFriendBudget",
        maxCostUsd: null,
        maxTokens: null,
        lenderMinRemainingPct: null,
        windowSecs: null,
        planShare: null,
        expiresAt: null,
        ...policyOver,
      },
    },
    quota: {
      grantId,
      providerInstanceId: "ts-from-0123456789abcdef01234567",
      displayName: "Ana's Claude Code",
      policyMode: "perFriendBudget",
      usedPercent: 0,
      lenderRemainingPct: null,
      lenderFloorPct: null,
      resetsAt: null,
      online: true,
      paused: false,
      revoked: false,
      planShare: null,
      expiresAt: null,
      ...over,
    },
    t3Configured: true,
    addedAt: new Date(NOW).toISOString(),
    direct: { tool: "Claude Code", squadId: "squad-1" },
  };
}

describe("domain/direct", () => {
  it("treats a removed squad member as gone in groupMember and mayUseGrant", () => {
    const hub = memoryHub();
    const ana = hub.peer();
    const bo = hub.peer();
    const state = defaultState();
    const squad = newSquad("Crew");
    squad.members[ana.id] = signRecord(squad.id, ana.id, memberRecord("Ana", new Date(NOW - 5000).toISOString()), ana.sign);
    squad.members[bo.id] = signRecord(squad.id, bo.id, memberRecord("Bo", new Date(NOW - 5000).toISOString()), bo.sign);
    state.squads.push(squad);

    const grant = directGrant(bo.id, "Bo", squad.id);
    state.issuedGrants.push(grant);
    expect(groupMember(state, bo.id)?.name).toBe("Bo");
    expect(mayUseGrant(state, grant, bo.id)).toBe(true);

    expect(removeMember(squad, ana.id, bo.id, NOW, ana.sign)).toBe(true);
    expect(groupMember(state, bo.id)).toBeNull();
    expect(mayUseGrant(state, grant, bo.id)).toBe(false);
  });

  it("picks the newest member record by instant across timezone offsets", () => {
    const state = defaultState();
    const older = newSquad("A");
    // 11:00Z
    older.members["peer-bo"] = memberRecord("Older", "2026-06-01T13:00:00+02:00");
    const newer = newSquad("B");
    // 12:00Z (lexicographically smaller than "2026-06-01T13:00:00+02:00")
    newer.members["peer-bo"] = memberRecord("Newer", "2026-06-01T12:00:00Z");
    state.squads.push(older, newer);
    expect(groupMember(state, "peer-bo")?.name).toBe("Newer");
  });

  it("does not downgrade terminal answers or start the clock on revoked sibling grants", () => {
    const state = defaultState();
    const first = directGrant("peer-bo", "Bo", "squad-1");
    first.codeId = "code-1";
    const revokedSibling = directGrant("peer-bo", "Bo", "squad-1", { id: "grant-revoked", revoked: true });
    revokedSibling.codeId = "code-1";
    state.issuedGrants.push(first, revokedSibling);

    expect(noteAnswer(state, first, "peer-bo", "asked", NOW)).toBe(true);
    expect(noteAnswer(state, first, "peer-bo", "outdated", NOW)).toBe(false);
    expect(first.direct!.to[0].answer).toBe("asked");

    expect(noteAnswer(state, first, "peer-bo", "accepted", NOW)).toBe(true);
    expect(first.direct!.to[0].answer).toBe("accepted");
    expect(first.policy.expiresAt).toBe(new Date(NOW + 3600 * 1000).toISOString());
    // Revoked sibling must not have its clock started.
    expect(revokedSibling.policy.expiresAt).toBeNull();
    expect(revokedSibling.direct!.startSecs).toBe(3600);

    // Delayed/stale non-terminal answers must never overwrite accepted.
    expect(noteAnswer(state, first, "peer-bo", "asked", NOW + 1000)).toBe(false);
    expect(noteAnswer(state, first, "peer-bo", "waiting", NOW + 1000)).toBe(false);
    expect(noteAnswer(state, first, "peer-bo", "outdated", NOW + 1000)).toBe(false);
    expect(first.direct!.to[0].answer).toBe("accepted");

    // Declined must also stay terminal.
    const second = directGrant("peer-cy", "Cy", "squad-1", { id: "grant-2" });
    state.issuedGrants.push(second);
    expect(noteAnswer(state, second, "peer-cy", "declined", NOW)).toBe(true);
    expect(noteAnswer(state, second, "peer-cy", "accepted", NOW + 1000)).toBe(false);
    expect(noteAnswer(state, second, "peer-cy", "asked", NOW + 1000)).toBe(false);
    expect(second.direct!.to[0].answer).toBe("declined");
  });

  it("pickDirect prefers online, unpaused shares over paused or offline ones and uses policy.planShare fallback", () => {
    const paused = borrowed("grant-paused", { paused: true, online: true, usedPercent: 0 }, { planShare: { window: "weekly", percent: 50 } });
    const offline = borrowed("grant-offline", { paused: false, online: false, usedPercent: 0 }, { planShare: { window: "weekly", percent: 50 } });
    const ready = borrowed("grant-ready", { paused: false, online: true, usedPercent: 10 }, { planShare: { window: "weekly", percent: 20 } });
    expect(pickDirect([paused, offline, ready], "grant-paused")?.ticket.grantId).toBe("grant-ready");

    const smallPlan = borrowed("grant-small", { planShare: null, usedPercent: 0 }, { planShare: { window: "weekly", percent: 10 } });
    const bigPlan = borrowed("grant-big", { planShare: null, usedPercent: 0 }, { planShare: { window: "weekly", percent: 40 } });
    expect(pickDirect([smallPlan, bigPlan], undefined)?.ticket.grantId).toBe("grant-big");
  });
});
