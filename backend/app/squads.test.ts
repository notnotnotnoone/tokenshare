import { afterEach, describe, expect, it, vi } from "vitest";
import { decodeSquadInvite } from "../domain/ticket";
import { isSignedBy, presentMembers } from "../domain/squad";
import { previewCode, redeemCode } from "./codes";
import {
  createSquad,
  getSquadCode,
  joinSquad,
  leaveSquad,
  removeSquadMember,
} from "./squads";
import { shareWith } from "./direct";
import { claudeReading, world } from "./testing";

const computers = world();
afterEach(async () => {
  vi.restoreAllMocks();
  await computers.cleanUp();
});

describe("squads and invites", () => {
  it("creates a squad with its own signed record and gives a readable invite", async () => {
    const ana = await computers.computer("Ana");
    const squad = await createSquad(ana, "  The crew  ");
    expect(squad.id).toMatch(/^squad-[0-9a-f]{12}$/);
    expect(squad.name).toBe("The crew");
    expect(squad.members).toHaveLength(1);
    expect(squad.members[0]).toMatchObject({ peerId: ana.network.id, name: "Ana", online: true });
    const stored = ana.store.state.squads[0];
    expect(isSignedBy(stored.id, ana.network.id, stored.members[ana.network.id])).toBe(true);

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

  it("works without a name, even in the invite", async () => {
    const ana = await computers.computer("Ana");
    const bo = await computers.computer("Bo");
    const squad = await createSquad(ana, " \x01 ");
    expect(squad.name).toBe("");
    const code = await getSquadCode(ana, squad.id);
    await expect(previewCode(bo, code)).resolves.toMatchObject({ squadName: "", invitedBy: "Ana" });
    await redeemCode(bo, code, false);
    expect(bo.store.state.squads[0].name).toBe("");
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

  it("leaves, and a fresh joiner refuses a departed member's old invite", async () => {
    const ana = await computers.computer("Ana");
    const bo = await computers.computer("Bo");
    const cy = await computers.computer("Cy");
    const squad = await createSquad(ana, "The crew");
    const code = await getSquadCode(ana, squad.id);
    await joinSquad(bo, decodeSquadInvite(code), false);
    await leaveSquad(ana, squad.id);
    expect(ana.store.state.squads).toEqual([]);
    // Bo heard the goodbye over the live connection.
    expect(presentMembers(bo.store.state.squads[0]).map(([, m]) => m.name)).toEqual(["Bo"]);
    await expect(leaveSquad(ana, squad.id)).rejects.toThrow("That squad no longer exists here.");
    await expect(redeemCode(ana, code, false)).rejects.toThrow("You made this code before you left");

    await expect(redeemCode(cy, code, false)).rejects.toThrow(
      "invite code is from someone who has left it",
    );
    expect(cy.store.state.squads).toEqual([]);
  });

  it("removes a member and immediately revokes direct shares sent only to them", async () => {
    const ana = await computers.computer("Ana");
    const bo = await computers.computer("Bo");
    claudeReading(ana);
    const squad = await createSquad(ana, "The crew");
    const code = await getSquadCode(ana, squad.id);
    await joinSquad(bo, decodeSquadInvite(code), false);
    await shareWith(ana, {
      squadId: squad.id,
      to: bo.network.id,
      localProviderIds: ["claude-code"],
      mode: "perFriendBudget",
      planShare: { window: "weekly", percent: 20 },
      ends: { kind: "never" },
      maxCostUsd: null,
      maxTokens: null,
      lenderMinRemainingPct: null,
      windowSecs: null,
    });
    expect(ana.store.state.issuedGrants[0].revoked).toBe(false);

    // Pause background sync so we verify removeSquadMember itself ends orphan shares synchronously.
    await bo.network.close();
    await removeSquadMember(ana, squad.id, bo.network.id);
    expect(ana.store.state.issuedGrants[0].revoked).toBe(true);
  });

  it("rolls back in-memory state when saving createSquad or leaveSquad fails", async () => {
    const ana = await computers.computer("Ana");
    vi.spyOn(ana.store, "save").mockRejectedValueOnce(new Error("disk full"));
    await expect(createSquad(ana, "Fail")).rejects.toThrow("disk full");
    expect(ana.store.state.squads).toEqual([]);

    const squad = await createSquad(ana, "Keep");
    const bo = await computers.computer("Bo");
    await joinSquad(bo, decodeSquadInvite(await getSquadCode(ana, squad.id)), false);
    claudeReading(ana);
    await shareWith(ana, {
      squadId: squad.id,
      to: bo.network.id,
      localProviderIds: ["claude-code"],
      mode: "perFriendBudget",
      planShare: { window: "weekly", percent: 20 },
      ends: { kind: "never" },
      maxCostUsd: null,
      maxTokens: null,
      lenderMinRemainingPct: null,
      windowSecs: null,
    });
    vi.spyOn(ana.store, "save").mockRejectedValueOnce(new Error("disk full"));
    await expect(leaveSquad(ana, squad.id)).rejects.toThrow("disk full");
    expect(ana.store.state.squads.map((s) => s.id)).toEqual([squad.id]);
    expect(ana.store.state.issuedGrants[0].revoked).toBe(false);
    expect(ana.store.state.squads[0].members[ana.network.id].left).toBe(false);
  });
});

