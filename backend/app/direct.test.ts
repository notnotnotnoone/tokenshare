import { readFile, writeFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ShareWithInput } from "../../src/lib/api";
import { admit } from "../lender/admit";
import { ownPlans, plansOf } from "../peer/plans";
import { syncAll } from "../peer/sync";
import { Turns } from "../quota/turns";
import { controlRequest, type AcpHello } from "../wire";
import { removeBorrowedGrant } from "./borrowed";
import { redeemCode, revokeGrant } from "./codes";
import { dashboardParts } from "./dashboard";
import { answerOffer, pickDirectShare, shareWith } from "./direct";
import { createSquad, getSquadCode, leaveSquad, peerContextFor } from "./squads";
import { claudeReading, world, type Computer } from "./testing";

const computers = world();
afterEach(async () => {
  vi.restoreAllMocks();
  await computers.cleanUp();
});

const HOUR = 3600;

const share = (squadId: string, to: string | null, over: Partial<ShareWithInput> = {}): ShareWithInput => ({
  squadId,
  to,
  localProviderIds: ["claude-code"],
  mode: "perFriendBudget",
  planShare: { window: "weekly", percent: 20 },
  ends: { kind: "never" },
  maxCostUsd: null,
  maxTokens: null,
  lenderMinRemainingPct: null,
  windowSecs: null,
  ...over,
});

const sync = (computer: Computer) => syncAll(peerContextFor(computer));

/** The first person makes the squad and the rest join it. */
async function group(...names: string[]) {
  const people = await Promise.all(names.map((name) => computers.computer(name, { t3: true })));
  for (const { t3 } of people) await writeFile(t3!.settingsPath, "{}");
  const [first, ...others] = people;
  claudeReading(first);
  const squad = await createSquad(first, "");
  const code = await getSquadCode(first, squad.id);
  for (const other of others) await redeemCode(other, code, true);
  for (const person of people) await sync(person);
  return { people, squadId: squad.id };
}

const goOffline = (computer: Computer, others: Computer[]) => {
  const spies = others.map((other) => {
    const connect = other.network.connect.bind(other.network);
    return vi.spyOn(other.network, "connect").mockImplementation((addr, ...rest) =>
      addr.id === computer.network.id ? Promise.reject(new Error("offline")) : connect(addr, ...rest),
    );
  });
  return () => spies.forEach((spy) => spy.mockRestore());
};

const t3Names = async (computer: Computer) => {
  const settings = JSON.parse(await readFile(computer.t3!.settingsPath, "utf8"));
  return Object.values(settings.providerInstances ?? {}).map((entry) => (entry as { displayName: string }).displayName);
};

const answers = (computer: Computer) =>
  computer.store.state.issuedGrants.map((grant) => grant.direct!.to.map((to) => to.answer));

function open(lender: Computer, borrower: Computer, at = 0) {
  const grant = lender.store.state.issuedGrants[at];
  const hello: AcpHello = { grantId: grant.id, secret: grant.secret, sessionId: "sess-1", borrowerName: "x", squad: null };
  const turns = new Turns({ readings: lender.store.quotaReadings });
  return admit({ store: lender.store, turns }, borrower.network.id, hello, lender.time);
}

describe("sharing with someone in a squad", () => {
  it("arrives as an offer, and goes into T3 Code under their name once accepted", async () => {
    const { people: [ana, bo], squadId } = await group("Ana", "Bo");
    await shareWith(ana, share(squadId, bo.network.id));
    expect(answers(ana)).toEqual([["asked"]]);
    expect(bo.store.state.borrowedGrants).toEqual([]);
    expect(await t3Names(bo)).toEqual([]);

    const [offer] = dashboardParts(bo).offers;
    expect(offer).toMatchObject({ lenderName: "Ana", tools: ["Claude Code"], policy: { planShare: { percent: 20 } } });
    expect(JSON.stringify(offer)).not.toContain(ana.store.state.issuedGrants[0].secret);

    await answerOffer(bo, offer.id, true);
    expect(answers(ana)).toEqual([["accepted"]]);
    expect(bo.store.state.offers).toEqual([]);
    expect(await t3Names(bo)).toEqual(["Ana's Claude Code", "Squad's Claude Code"]);
    expect(dashboardParts(bo).borrowedGrants[0]).toMatchObject({ t3Configured: true, quota: { online: true } });
  });

  it("starts the clock at the yes, not when it was sent", async () => {
    const { people: [ana, bo], squadId } = await group("Ana", "Bo");
    await shareWith(ana, share(squadId, bo.network.id, { ends: { kind: "after", secs: 2 * HOUR } }));
    ana.advance(10 * HOUR * 1000);
    bo.advance(10 * HOUR * 1000);
    claudeReading(ana);
    await sync(ana);
    await answerOffer(bo, bo.store.state.offers[0].id, true);
    const ends = new Date(ana.time + 2 * HOUR * 1000).toISOString();
    expect(ana.store.state.issuedGrants[0].policy.expiresAt).toBe(ends);
    expect(bo.store.state.borrowedGrants[0].quota.expiresAt).toBe(ends);
  });

  it("puts more of an accepted tool straight in, behind the same T3 Code entry", async () => {
    const { people: [ana, bo], squadId } = await group("Ana", "Bo");
    await shareWith(ana, share(squadId, bo.network.id));
    await answerOffer(bo, bo.store.state.offers[0].id, true);
    await shareWith(ana, share(squadId, bo.network.id, { planShare: { window: "weekly", percent: 5 } }));
    await sync(bo);
    expect(answers(ana)).toEqual([["accepted"], ["accepted"]]);
    expect(bo.store.state.offers).toEqual([]);
    expect(bo.store.state.borrowedGrants).toHaveLength(2);
    expect(await t3Names(bo)).toEqual(["Ana's Claude Code", "Squad's Claude Code"]);

    const [big, small] = bo.store.state.borrowedGrants;
    const entry = big.ticket.providerInstanceId;
    expect(small.ticket.providerInstanceId).toBe(entry);
    expect(await pickDirectShare(bo, entry)).toMatchObject({ ticket: { grantId: big.ticket.grantId } });
    big.quota.usedPercent = 100;
    expect(await pickDirectShare(bo, entry)).toMatchObject({ ticket: { grantId: small.ticket.grantId } });
  });

  it("asks again after the tool was removed", async () => {
    const { people: [ana, bo], squadId } = await group("Ana", "Bo");
    await shareWith(ana, share(squadId, bo.network.id));
    await answerOffer(bo, bo.store.state.offers[0].id, true);
    await removeBorrowedGrant(bo, bo.store.state.borrowedGrants[0].ticket.grantId);
    expect(await t3Names(bo)).toEqual([]);
    await shareWith(ana, share(squadId, bo.network.id));
    expect(bo.store.state.offers).toHaveLength(1);
  });

  it("only works for the person it was sent to", async () => {
    const { people: [ana, bo, cy], squadId } = await group("Ana", "Bo", "Cy");
    await shareWith(ana, share(squadId, bo.network.id));
    await sync(cy);
    expect(cy.store.state.offers).toEqual([]);
    expect(open(ana, bo)).toHaveProperty("grant");
    expect(open(ana, cy)).toHaveProperty("refuse");
  });

  it("gives everyone in the squad then one amount to draw from, and nobody who joins later", async () => {
    const { people: [ana, bo, cy], squadId } = await group("Ana", "Bo", "Cy");
    await shareWith(ana, share(squadId, null));
    expect(ana.store.state.issuedGrants).toHaveLength(1);
    expect(answers(ana)).toEqual([["asked", "asked"]]);
    await answerOffer(bo, bo.store.state.offers[0].id, true);
    await answerOffer(cy, cy.store.state.offers[0].id, false);
    expect(ana.store.state.issuedGrants[0].direct!.to.map(({ name, answer }) => [name, answer]).sort()).toEqual([
      ["Bo", "accepted"],
      ["Cy", "declined"],
    ]);
    expect(open(ana, cy)).toHaveProperty("refuse");

    const di = await computers.computer("Di");
    await redeemCode(di, await getSquadCode(ana, squadId), false);
    await sync(ana);
    await sync(di);
    expect(di.store.state.offers).toEqual([]);
    expect(open(ana, di)).toHaveProperty("refuse");
  });

  it("waits for a computer that is off", async () => {
    const { people: [ana, bo], squadId } = await group("Ana", "Bo");
    const back = goOffline(bo, [ana]);
    await shareWith(ana, share(squadId, bo.network.id));
    expect(answers(ana)).toEqual([["waiting"]]);
    back();
    await sync(ana);
    expect(answers(ana)).toEqual([["asked"]]);
    expect(bo.store.state.offers).toHaveLength(1);
  });

  it.each([true, false])("hears an answer (%s) given while the sender was off", async (accept) => {
    const { people: [ana, bo], squadId } = await group("Ana", "Bo");
    await shareWith(ana, share(squadId, bo.network.id));
    const back = goOffline(ana, [bo]);
    await answerOffer(bo, bo.store.state.offers[0].id, accept);
    expect(answers(ana)).toEqual([["asked"]]);
    expect(dashboardParts(bo).offers).toEqual([]);
    expect(bo.store.state.borrowedGrants).toHaveLength(accept ? 1 : 0);
    back();
    await sync(ana);
    expect(answers(ana)).toEqual([[accept ? "accepted" : "declined"]]);
    expect(bo.store.state.offers).toEqual([]);
  });

  it("can be taken back before and after a yes", async () => {
    const { people: [ana, bo], squadId } = await group("Ana", "Bo");
    await shareWith(ana, share(squadId, bo.network.id));
    await revokeGrant(ana, ana.store.state.issuedGrants[0].id);
    await expect(answerOffer(bo, bo.store.state.offers[0].id, true)).rejects.toThrow("Ana has taken that share back.");
    expect(bo.store.state.offers).toEqual([]);

    await shareWith(ana, share(squadId, bo.network.id));
    await answerOffer(bo, bo.store.state.offers[0].id, true);
    await revokeGrant(ana, ana.store.state.issuedGrants[1].id);
    await sync(bo);
    expect(bo.store.state.borrowedGrants).toEqual([]);
    expect(await t3Names(bo)).toEqual([]);
  });

  it("clears an offer that was taken back without anyone answering it", async () => {
    const { people: [ana, bo], squadId } = await group("Ana", "Bo");
    await shareWith(ana, share(squadId, bo.network.id));
    await revokeGrant(ana, ana.store.state.issuedGrants[0].id);
    await sync(bo);
    expect(bo.store.state.offers).toEqual([]);
  });

  it("ends both ways when someone leaves, unless they still share another squad", async () => {
    const { people: [ana, bo], squadId } = await group("Ana", "Bo");
    const other = await createSquad(ana, "Other");
    await redeemCode(bo, await getSquadCode(ana, other.id), true);
    await shareWith(ana, share(squadId, bo.network.id));
    await answerOffer(bo, bo.store.state.offers[0].id, true);

    await leaveSquad(bo, squadId);
    await sync(bo);
    expect(bo.store.state.borrowedGrants).toHaveLength(1);
    expect(open(ana, bo)).toHaveProperty("grant");

    await leaveSquad(bo, other.id);
    expect(bo.store.state.borrowedGrants).toEqual([]);
    expect(await t3Names(bo)).toEqual([]);
    await sync(ana);
    expect(ana.store.state.issuedGrants[0].revoked).toBe(true);
    expect(open(ana, bo)).toHaveProperty("refuse");
  });

  it("tells two people with the same name apart", async () => {
    const { people: [sam, bo, sam2], squadId } = await group("Sam", "Bo", "Sam");
    claudeReading(sam2);
    for (const from of [sam, sam2]) {
      bo.advance(1000);
      await shareWith(from, share(squadId, bo.network.id));
      await answerOffer(bo, bo.store.state.offers[0].id, true);
    }
    expect((await t3Names(bo)).sort()).toEqual(["Sam (2)'s Claude Code", "Sam's Claude Code", "Squad's Claude Code"]);
  });

  it("takes squad pools from 0.4.1 out of T3 Code, and leaves T3 Code alone when asked to", async () => {
    const { people: [ana, bo], squadId } = await group("Ana", "Bo");
    const squad = bo.store.state.squads[0];
    squad.t3Tools = ["Claude Code"];
    squad.t3OptOut = true;
    const pool = { driver: "acpRegistry", displayName: "Claude Code (Crew)", enabled: true, config: {} };
    await writeFile(bo.t3!.settingsPath, JSON.stringify({ providerInstances: { [`${squad.id}-claude-code`]: pool } }));
    await shareWith(ana, share(squadId, bo.network.id));
    await answerOffer(bo, bo.store.state.offers[0].id, true);
    expect(await t3Names(bo)).toEqual([]);
    expect(squad.t3Tools).toEqual([]);
    expect(bo.store.state.borrowedGrants[0].t3Configured).toBe(false);
  });

  it("removes existing T3 Code entries when a squad opts out of T3 Code", async () => {
    const { people: [ana, bo], squadId } = await group("Ana", "Bo");
    await shareWith(ana, share(squadId, bo.network.id));
    await answerOffer(bo, bo.store.state.offers[0].id, true);
    expect((await t3Names(bo)).sort()).toEqual(["Ana's Claude Code", "Squad's Claude Code"]);

    // Opt out on rejoin / settings flip.
    bo.store.state.squads[0].t3OptOut = true;
    const { connectDirectT3 } = await import("./t3");
    await connectDirectT3(bo);
    expect(await t3Names(bo)).toEqual([]);
    expect(bo.store.state.t3Direct).toEqual({});
    expect(bo.store.state.borrowedGrants[0].t3Configured).toBe(false);
  });

  it("says when the other app is too old to take it", async () => {
    const { people: [ana, bo], squadId } = await group("Ana", "Bo");
    const { ALPN_CONTROL } = await import("../wire");
    bo.network.listen({
      [ALPN_CONTROL]: async (channel) => {
        await channel.receive(100_000);
        await channel.send({ type: "error", code: "badRequest", message: "What?" });
      },
    });
    await shareWith(ana, share(squadId, bo.network.id));
    expect(answers(ana)).toEqual([["outdated"]]);
  });

  it("refuses a share that claims to be someone else's", async () => {
    const { people: [ana, bo, cy], squadId } = await group("Ana", "Bo", "Cy");
    await shareWith(ana, share(squadId, bo.network.id));
    const { offerShare } = await import("../peer/client");
    const { items } = bo.store.state.offers[0];
    const squad = cy.store.state.squads[0];
    const addr = { id: bo.network.id, relayUrl: null, directAddrs: [] };
    await expect(offerShare(cy.network, addr, squad, { id: "code-x", startSecs: null, items })).rejects.toThrow("couldn't take");
    expect(bo.store.state.offers).toHaveLength(1);

    // Nor may it be named after someone's T3 Code entry, which would be opened instead of theirs.
    const { entryId } = await import("../domain/direct");
    const { choiceId } = await import("../domain/choice");
    for (const grantId of [entryId(ana.network.id, "Claude Code"), choiceId("Claude Code")]) {
      const posing = items.map((item) => ({ ...item, ticket: { ...item.ticket, lenderNodeId: cy.network.id, grantId } }));
      await expect(offerShare(cy.network, addr, squad, { id: "code-y", startSecs: null, items: posing })).rejects.toThrow("couldn't take");
    }
    expect(bo.store.state.offers).toHaveLength(1);
  });

  it("says so when there's nobody to share with", async () => {
    const ana = await computers.computer("Ana");
    claudeReading(ana);
    const squad = await createSquad(ana, "");
    await expect(shareWith(ana, share(squad.id, null))).rejects.toThrow("Add someone to the squad first.");
    await expect(shareWith(ana, share(squad.id, "peer-nobody"))).rejects.toThrow("aren't in that squad");
  });

  it("changes what someone has when asked to replace it, keeping what they used", async () => {
    const { people: [ana, bo], squadId } = await group("Ana", "Bo");
    const weekly = (percent: number) => share(squadId, bo.network.id, { planShare: { window: "weekly", percent }, replace: true });
    await shareWith(ana, weekly(20));
    ana.store.state.issuedGrants[0].usage.planUsedPct = 5;
    await shareWith(ana, weekly(30));

    const live = ana.store.state.issuedGrants.filter((grant) => !grant.revoked);
    expect(live).toHaveLength(1);
    expect(live[0].policy.planShare?.percent).toBe(30);
    expect(live[0].usage.planUsedPct).toBe(5);
  });

  it("retires a permanently used-up dollar share when sharing more of the same tool to the same person", async () => {
    const { people: [ana, bo], squadId } = await group("Ana", "Bo");
    const dollarShare = (maxCostUsd: number) =>
      share(squadId, bo.network.id, { planShare: null, maxCostUsd, mode: "combined", lenderMinRemainingPct: 30 });

    await shareWith(ana, dollarShare(25));
    await answerOffer(bo, bo.store.state.offers[0].id, true);

    // Also give a repeating plan share that must NOT be retired (it refills on reset).
    await shareWith(ana, share(squadId, bo.network.id, { planShare: { window: "weekly", percent: 20 } }));
    await sync(bo);

    // Exhaust the fixed $25 share (past cap, no windowSecs) and the weekly plan share.
    ana.store.state.issuedGrants[0].usage.usedCostUsd = 27.49;
    ana.store.state.issuedGrants[1].usage.planUsedPct = 20;
    await ana.store.save();

    // Share $15 more of the same tool to Bo.
    await shareWith(ana, dollarShare(15));
    await sync(bo);

    expect(ana.store.state.issuedGrants[0].revoked).toBe(true);
    expect(ana.store.state.issuedGrants[1].revoked).toBe(false);
    expect(ana.store.state.issuedGrants[2].revoked).toBe(false);
    // Auto-accepted without prompting again, and Bo drops the old dead share while keeping T3 configured.
    expect(bo.store.state.offers).toEqual([]);
    const byId = new Map(bo.store.state.borrowedGrants.map((g) => [g.ticket.grantId, g]));
    expect(byId.has(ana.store.state.issuedGrants[0].id)).toBe(false);
    expect(byId.get(ana.store.state.issuedGrants[1].id)!.quota.revoked).toBe(false);
    expect(byId.get(ana.store.state.issuedGrants[2].id)!.quota.revoked).toBe(false);
    expect(await t3Names(bo)).toEqual(["Ana's Claude Code", "Squad's Claude Code"]);
  });
});

describe("what people in a squad have left", () => {
  it("reaches everyone in it, as each person last said it", async () => {
    const { people: [ana, bo, cy], squadId } = await group("Ana", "Bo", "Cy");
    const seenBy = (computer: Computer, who: Computer) =>
      dashboardParts(computer).squads.find((s) => s.id === squadId)!.members.find((m) => m.peerId === who.network.id)!.plans;

    expect(seenBy(bo, ana)).toEqual(ownPlans(ana.store, ana.time));
    expect(seenBy(cy, ana)).toEqual(ownPlans(ana.store, ana.time));
    expect(seenBy(bo, ana)![0].tool).toBe("Claude Code");
    // Bo's own limits were never read, so there is nothing to say about them.
    expect(seenBy(ana, bo)).toEqual([]);

    ana.store.quotaReadings.clear();
    await sync(bo);
    expect(seenBy(bo, ana)).toEqual([]);
  });

  it("stops telling someone who left", async () => {
    const { people: [ana, bo], squadId } = await group("Ana", "Bo");
    await leaveSquad(bo, squadId);
    bo.store.plans.clear();
    await sync(ana);
    await sync(bo);
    expect(bo.store.plans.size).toBe(0);
  });

  it("forgets a limit once it has started over", async () => {
    const { people: [ana, bo] } = await group("Ana", "Bo");
    const resets = ownPlans(ana.store, ana.time)[0].windows.map((w) => Date.parse(w.resetsAt!));
    expect(plansOf(bo.store, ana.network.id, Math.max(...resets) + 1)).toBeNull();
  });

  it("still syncs when the numbers make no sense", () => {
    const request = { type: "squadSync", squadId: "squad-1", secret: "s", members: {}, plans: [{ tool: "", windows: "x" }] };
    expect(controlRequest.parse(request)).toMatchObject({ plans: [] });
    expect(controlRequest.parse({ ...request, plans: undefined })).toMatchObject({ plans: [] });
  });
});
