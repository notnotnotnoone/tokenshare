import { readFile, writeFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { choiceId } from "../domain/choice";
import { syncAll } from "../peer/sync";
import { findSquadChat, noteSquadChat, pickSquad, squadChoices } from "./choice";
import { redeemCode, revokeGrant } from "./codes";
import { answerOffer, shareWith } from "./direct";
import { createSquad, getSquadCode, peerContextFor } from "./squads";
import { claudeReading, world, type Computer } from "./testing";

const computers = world();
afterEach(async () => {
  vi.restoreAllMocks();
  await computers.cleanUp();
});

const ENTRY = choiceId("Claude Code");
const sync = (computer: Computer) => syncAll(peerContextFor(computer));
const ticketFrom = (bo: Computer, lender: Computer) => bo.store.state.borrowedGrants.find((one) => one.ticket.lenderNodeId === lender.network.id)!.ticket;
const quotaFrom = (bo: Computer, lender: Computer) => bo.store.state.borrowedGrants.find((one) => one.ticket.lenderNodeId === lender.network.id)!.quota;
const takeBack = (lender: Computer) => revokeGrant(lender, lender.store.state.issuedGrants[0].id);
/** Only their own computer knows until it is asked. */
const useUp = (lender: Computer, percent: number) => (lender.store.state.issuedGrants[0].usage.planUsedPct = percent);

const t3Names = async (computer: Computer) => {
  const settings = JSON.parse(await readFile(computer.t3!.settingsPath, "utf8"));
  return Object.values(settings.providerInstances ?? {}).map((entry) => (entry as { displayName: string }).displayName).sort();
};

/** Bo borrows this much of a week from each of the others. */
async function squadOf(lends: Record<string, number>) {
  const bo = await computers.computer("Bo", { t3: true });
  await writeFile(bo.t3!.settingsPath, "{}");
  const squad = await createSquad(bo, "");
  const code = await getSquadCode(bo, squad.id);
  const lenders: Computer[] = [];
  for (const [name, percent] of Object.entries(lends)) {
    const lender = await computers.computer(name);
    lenders.push(lender);
    claudeReading(lender, lender.time, { sessionUsed: 0, weeklyUsed: 0 });
    await redeemCode(lender, code, false);
    await shareWith(lender, {
      squadId: squad.id, to: bo.network.id, localProviderIds: ["claude-code"], mode: "perFriendBudget", planShare: { window: "weekly", percent },
      ends: { kind: "never" }, maxCostUsd: null, maxTokens: null, lenderMinRemainingPct: null, windowSecs: null,
    });
    await answerOffer(bo, bo.store.state.offers[0].id, true);
  }
  await sync(bo);
  return { bo, lenders };
}

const goOffline = (from: Computer, lender: Computer) => {
  const connect = from.network.connect.bind(from.network);
  vi.spyOn(from.network, "connect").mockImplementation((addr, ...rest) =>
    addr.id === lender.network.id ? Promise.reject(new Error("offline")) : connect(addr, ...rest),
  );
};

describe("a Squad chat", () => {
  it("has one entry in T3 Code beside everyone's own, for as long as someone shares", async () => {
    const { bo, lenders: [ana, cy] } = await squadOf({ Ana: 10, Cy: 20 });
    expect(await t3Names(bo)).toEqual(["Ana's Claude Code", "Cy's Claude Code", "Squad's Claude Code"]);
    await takeBack(ana);
    await sync(bo);
    expect(await t3Names(bo)).toEqual(["Cy's Claude Code", "Squad's Claude Code"]);
    await takeBack(cy);
    await sync(bo);
    expect(await t3Names(bo)).toEqual([]);
  });

  it("goes to whoever has the most left by what they say now, not by what was last heard", async () => {
    const { bo, lenders: [ana] } = await squadOf({ Ana: 30, Cy: 20 });
    expect((await pickSquad(bo, ENTRY, [], false)).pick).toEqual({ grantId: ticketFrom(bo, ana).grantId, name: "Ana" });
    useUp(ana, 29);
    expect((await pickSquad(bo, ENTRY, [], false)).pick?.name).toBe("Cy");
  });

  it("sends two chats opened together to different people", async () => {
    const { bo } = await squadOf({ Ana: 30, Cy: 20 });
    const both = await Promise.all([pickSquad(bo, ENTRY), pickSquad(bo, ENTRY)]);
    expect(both.map(({ pick }) => pick?.name).sort()).toEqual(["Ana", "Cy"]);
    // With everyone taken, it is still better to share someone than to stop.
    expect((await pickSquad(bo, ENTRY)).pick?.name).toBe("Ana");
  });

  it("holds nobody for a chat that never sent anything", async () => {
    const { bo } = await squadOf({ Ana: 30, Cy: 20 });
    expect((await pickSquad(bo, ENTRY)).pick?.name).toBe("Ana");
    bo.advance(61_000);
    expect((await pickSquad(bo, ENTRY)).pick?.name).toBe("Ana");
  });

  it("skips whoever just failed, and says why nobody is left", async () => {
    const { bo, lenders: [ana, cy, di] } = await squadOf({ Ana: 30, Cy: 20, Di: 10 });
    useUp(cy, 20);
    di.store.state.lendingEnabled = false;
    const { pick } = await pickSquad(bo, ENTRY);
    expect(pick?.name).toBe("Ana");
    const rest = [{ name: "Cy", why: expect.stringMatching(/^has nothing left for you/) }, { name: "Di", why: "has paused sharing" }];
    expect(await pickSquad(bo, ENTRY, [pick!.grantId])).toEqual({ pick: null, others: rest });
    goOffline(bo, ana);
    expect(await pickSquad(bo, ENTRY)).toEqual({ pick: null, others: [...rest, { name: "Ana", why: "is offline" }] });
  });

  it("finds someone who came back online when nobody else can take it", async () => {
    const { bo, lenders: [ana] } = await squadOf({ Ana: 30 });
    quotaFrom(bo, ana).online = false;
    expect((await pickSquad(bo, ENTRY)).pick?.name).toBe("Ana");
  });

  it("remembers who has it once something was sent, and only goes back to them", async () => {
    const { bo, lenders: [, cy] } = await squadOf({ Ana: 30, Cy: 20 });
    const { grantId, providerInstanceId } = ticketFrom(bo, cy);
    const chat = { thread: "squad-1", grantId, inner: "their-id" };
    expect(await noteSquadChat(bo, { ...chat, started: false })).toEqual({ share: false });
    expect(squadChoices(bo)[0].last).toBeNull();
    bo.store.state.chatChoices[cy.network.id] = { share: true, at: 1, told: true };
    expect(await noteSquadChat(bo, { ...chat, started: true })).toEqual({ share: true });

    expect(findSquadChat(bo, "squad-1")).toMatchObject({ entry: providerInstanceId, name: "Cy", inner: "their-id", started: true, why: null });
    expect(findSquadChat(bo, "squad-2")).toBeNull();
    expect(findSquadChat(bo, "constructor")).toBeNull();

    // Prototype keys must not corrupt squadChats or get lost.
    await noteSquadChat(bo, { ...chat, thread: "__proto__", started: false });
    expect(Object.getPrototypeOf(bo.store.state.squadChats)).toBe(Object.prototype);
    expect(findSquadChat(bo, "__proto__")).toMatchObject({ entry: providerInstanceId, name: "Cy" });

    await takeBack(cy);
    await sync(bo);
    expect(findSquadChat(bo, "squad-1")?.why).toBe("Cy has this chat, and isn't sharing Claude Code with you any more. Start a new chat to use someone else's.");
  });

  it("shows the board who is next and who got the last one", async () => {
    const { bo, lenders: [ana, cy] } = await squadOf({ Ana: 30, Cy: 20 });
    await noteSquadChat(bo, { thread: "squad-1", grantId: ticketFrom(bo, cy).grantId, inner: "x", started: true });
    goOffline(bo, ana);
    await sync(bo);
    const [choice, ...more] = squadChoices(bo);
    expect(more).toEqual([]);
    expect(choice).toMatchObject({ id: ENTRY, name: "Squad's Claude Code", inT3: true, last: { peerId: cy.network.id, name: "Cy" } });
    expect(choice.people.map(({ name, standing }) => [name, standing])).toEqual([["Cy", "ready"], ["Ana", "offline"]]);
  });

  it("isn't offered from a squad kept out of T3 Code", async () => {
    const { bo } = await squadOf({ Ana: 30 });
    bo.store.state.squads[0].t3OptOut = true;
    expect((await pickSquad(bo, ENTRY)).pick).toBeNull();
    expect(squadChoices(bo)).toEqual([]);
  });
});
