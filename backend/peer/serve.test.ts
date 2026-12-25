import { afterEach, describe, expect, it, vi } from "vitest";
import { signRecord } from "../domain/squad";
import type { Channel } from "../net/channel";
import type { MemberRecord, Squad } from "../types";
import { nowIso } from "../util";
import { ALPN_CONTROL } from "../wire";
import { gossipSync, PeerError, pingQuota, squadSync } from "./client";
import { MAX_WRONG_GUESSES } from "./guard";
import { answerControl } from "./serve";
import { memberOf, refreshOwn } from "./shares";
import {
  found,
  join_,
  lend,
  NOW,
  record,
  recordIds,
  squadOf,
  ticketFor,
  world,
  type Computer,
} from "./testing";

const computers = world();
afterEach(async () => {
  vi.useRealTimers();
  await computers.cleanUp();
});

const failure = (work: Promise<unknown>) =>
  work.then(
    () => {
      throw new Error("expected a refusal");
    },
    (error: PeerError) => error,
  );

const addrOf = (computer: Computer) => computer.network.addr();

/** A squad of two who have met. */
async function pair() {
  const [ana, bo] = [await computers.computer("Ana"), await computers.computer("Bo")];
  const squad = found(ana);
  refreshOwn(ana, NOW);
  join_(bo, ana, squad);
  refreshOwn(bo, NOW);
  await squadSync(bo.network, addrOf(ana), squadOf(bo, squad));
  return { ana, bo, squad };
}

/** A computer that knows the squad's secret, with its own signed record and nothing else. */
async function outsider(squad: Squad, name = "Eve") {
  const eve = await computers.computer(name);
  const copy: Squad = { ...squad, members: {}, t3Tools: [], lastUsed: {} };
  eve.store.state.squads.push(copy);
  return { eve, copy };
}

describe("quota pings", () => {
  it("tells a friend what is left, under the ids from their own code", async () => {
    const [ana, bo] = [await computers.computer("Ana"), await computers.computer("Bo")];
    const grant = lend(ana);
    const ticket = { ...ticketFor(ana, grant), providerInstanceId: "ts-mine" };
    const quota = await pingQuota(bo.network, ticket);
    expect(quota).toMatchObject({ grantId: grant.id, providerInstanceId: "ts-mine", usedPercent: 0, online: true });
  });

  it("reports a paused lender as paused, not offline (MED-01)", async () => {
    const [ana, bo] = [await computers.computer("Ana"), await computers.computer("Bo")];
    const ticket = ticketFor(ana, lend(ana));
    ana.store.state.lendingEnabled = false;
    expect(await pingQuota(bo.network, ticket)).toMatchObject({ online: true, paused: true });
  });

  it("answers a wrong id and a wrong secret in the same words", async () => {
    const [ana, eve] = [await computers.computer("Ana"), await computers.computer("Eve")];
    const ticket = ticketFor(ana, lend(ana));
    const wrongSecret = await failure(pingQuota(eve.network, { ...ticket, secret: "nope" }));
    const wrongId = await failure(pingQuota(eve.network, { ...ticket, grantId: "grant-nope" }));
    expect(wrongSecret.code).toBe("unknownGrant");
    expect(wrongSecret.message).toBe("the other computer said: invalid grant or secret");
    expect(wrongId.message).toBe(wrongSecret.message);
  });

  it("locks out a peer that keeps guessing, and nobody else", async () => {
    const [ana, bo, eve] = [
      await computers.computer("Ana"),
      await computers.computer("Bo"),
      await computers.computer("Eve"),
    ];
    const ticket = ticketFor(ana, lend(ana));
    // One deleted code asked about again and again is not guessing.
    for (let i = 0; i < MAX_WRONG_GUESSES * 2; i++) await failure(pingQuota(bo.network, { ...ticket, secret: "old" }));
    await expect(pingQuota(bo.network, ticket)).resolves.toBeTruthy();

    for (let i = 0; i < MAX_WRONG_GUESSES; i++) await failure(pingQuota(eve.network, { ...ticket, secret: `no-${i}` }));
    expect((await failure(pingQuota(eve.network, ticket))).message).toContain("Too many wrong codes");
    await expect(pingQuota(bo.network, ticket)).resolves.toBeTruthy();

    ana.time += 11 * 60_000;
    await expect(pingQuota(eve.network, ticket)).resolves.toBeTruthy();
  });

  it("counts wrong gossip and squad codes against the same peer limit", async () => {
    const [ana, eve] = [await computers.computer("Ana"), await computers.computer("Eve")];
    const grant = lend(ana);
    const squad = found(ana);
    for (let i = 0; i < MAX_WRONG_GUESSES; i++) {
      const auth =
        i % 2 === 0
          ? ({ kind: "grant", grantId: grant.id, secret: `bad-${i}` } as const)
          : ({ kind: "squad", squadId: squad.id, secret: `bad-${i}` } as const);
      await failure(gossipSync(eve.network, addrOf(ana), auth, []));
    }
    const refused = await failure(
      gossipSync(eve.network, addrOf(ana), { kind: "grant", grantId: grant.id, secret: grant.secret }, []),
    );
    expect(refused.message).toContain("Too many wrong codes");
  });

  it("lets only the people it was sent to use a share, secret or not (CRIT-02)", async () => {
    const { ana, bo, squad } = await pair();
    const ticket = ticketFor(ana, lend(ana, { maxCostUsd: 5 }, { squad, peers: [bo] }));
    const { eve } = await outsider(squad);
    await expect(pingQuota(bo.network, ticket)).resolves.toBeTruthy();
    expect((await failure(pingQuota(eve.network, ticket))).code).toBe("unknownGrant");

    const mine = memberOf(squadOf(ana, squad), bo.network.id)!;
    squadOf(ana, squad).members[bo.network.id] = signRecord(
      squad.id,
      bo.network.id,
      { ...mine, left: true, shares: [] },
      bo.network.sign,
    );
    expect((await failure(pingQuota(bo.network, ticket))).code).toBe("unknownGrant");
  });
});

describe("ledger gossip (CRIT-01)", () => {
  it("gives a stranger nothing and takes nothing from them", async () => {
    const [ana, bo, eve] = [
      await computers.computer("Ana"),
      await computers.computer("Bo"),
      await computers.computer("Eve"),
    ];
    const grant = lend(ana);
    record(ana, bo, grant.id);
    const squad = found(ana);
    const forged = record(eve, ana);
    const byGrant = await failure(
      gossipSync(eve.network, addrOf(ana), { kind: "grant", grantId: grant.id, secret: "guess" }, [forged]),
    );
    const bySquad = await failure(
      gossipSync(eve.network, addrOf(ana), { kind: "squad", squadId: squad.id, secret: "guess" }, [forged]),
    );
    expect([byGrant.code, bySquad.code]).toEqual(["unknownGrant", "notMember"]);
    expect(recordIds(ana)).not.toContain(forged.recordId);
  });

  it("swaps with a friend only what involves the two of them", async () => {
    const [ana, bo, cy] = [
      await computers.computer("Ana"),
      await computers.computer("Bo"),
      await computers.computer("Cy"),
    ];
    const grant = lend(ana);
    const toBo = record(ana, bo, grant.id);
    record(ana, cy);
    record(cy, ana);
    const toAna = record(bo, ana);
    const toCy = record(bo, cy);
    const forged = record(cy, ana);
    delete ana.store.state.ledger.records[forged.recordId];
    const auth = { kind: "grant", grantId: grant.id, secret: grant.secret } as const;
    const before = recordIds(ana);

    const answer = await gossipSync(bo.network, addrOf(ana), auth, [toAna, toCy, forged]);

    expect(answer.map((r) => r.recordId)).toEqual([toBo.recordId]);
    expect(recordIds(ana)).toEqual([...before, toAna.recordId].sort());
  });

  it("stops swapping once the share is stopped", async () => {
    const [ana, bo] = [await computers.computer("Ana"), await computers.computer("Bo")];
    const grant = lend(ana);
    grant.revoked = true;
    const auth = { kind: "grant", grantId: grant.id, secret: grant.secret } as const;
    expect((await failure(gossipSync(bo.network, addrOf(ana), auth, []))).code).toBe("unknownGrant");
  });

  it("needs signed membership as well as the squad's secret", async () => {
    const { ana, bo, squad } = await pair();
    const { eve } = await outsider(squad);
    const auth = { kind: "squad", squadId: squad.id, secret: squad.secret } as const;
    record(ana, bo, lend(ana, { maxCostUsd: 5 }, { squad, peers: [bo] }).id);
    await expect(gossipSync(bo.network, addrOf(ana), auth, [])).resolves.toHaveLength(1);
    expect((await failure(gossipSync(eve.network, addrOf(ana), auth, []))).code).toBe("notMember");
  });
});

describe("squad sync (CRIT-02)", () => {
  it("says the same for an unknown squad and a wrong secret", async () => {
    const { ana, bo, squad } = await pair();
    const mine = squadOf(bo, squad);
    const wrong = await failure(squadSync(bo.network, addrOf(ana), { ...mine, secret: "nope" }));
    const unknown = await failure(squadSync(bo.network, addrOf(ana), { ...mine, id: "squad-nope" }));
    expect(wrong.message).toBe("the other computer said: not in that squad");
    expect(unknown.message).toBe(wrong.message);
  });

  it("shows nothing to a caller who doesn't show up in the squad themselves", async () => {
    const { ana, squad } = await pair();
    const { eve, copy } = await outsider(squad);
    const refused = await failure(squadSync(eve.network, addrOf(ana), copy));
    expect(refused.message).toContain("couldn't check who you are");
    expect(Object.keys(squadOf(ana, squad).members)).not.toContain(eve.network.id);
  });

  it("ignores what a member says about somebody else", async () => {
    const { ana, bo, squad } = await pair();
    const mine = squadOf(bo, squad);
    const anas = memberOf(mine, ana.network.id)!;
    const kicked: MemberRecord = { ...anas, left: true, updatedAt: nowIso(NOW + 60_000) };
    const cy = await computers.computer("Cy");
    const fake = signRecord(squad.id, cy.network.id, { ...anas, name: "Cy" }, bo.network.sign);
    mine.members[ana.network.id] = signRecord(squad.id, ana.network.id, kicked, bo.network.sign);
    mine.members[cy.network.id] = fake;

    await squadSync(bo.network, addrOf(ana), mine);

    expect(memberOf(squadOf(ana, squad), ana.network.id)!.left).toBe(false);
    expect(memberOf(squadOf(ana, squad), cy.network.id)).toBeUndefined();
  });

  it("keeps someone who left out until they sign something newer", async () => {
    const { ana, bo, squad } = await pair();
    const mine = squadOf(bo, squad);
    const present = memberOf(mine, bo.network.id)!;
    const goodbye = { ...present, left: true, shares: [], updatedAt: nowIso(NOW + 1) };
    mine.members[bo.network.id] = signRecord(squad.id, bo.network.id, goodbye, bo.network.sign);
    await expect(squadSync(bo.network, addrOf(ana), mine)).resolves.toEqual({});

    mine.members[bo.network.id] = present;
    expect((await failure(squadSync(bo.network, addrOf(ana), mine))).message).toContain("You left this squad");

    const back = { ...present, updatedAt: nowIso(NOW + 2) };
    mine.members[bo.network.id] = signRecord(squad.id, bo.network.id, back, bo.network.sign);
    await expect(squadSync(bo.network, addrOf(ana), mine)).resolves.toHaveProperty([ana.network.id]);
  });
});

describe("hostile callers", () => {
  it("answers nonsense with a refusal", async () => {
    const [ana, eve] = [await computers.computer("Ana"), await computers.computer("Eve")];
    const channel = await eve.network.connect(addrOf(ana), ALPN_CONTROL);
    await channel.send({ type: "everything" });
    await expect(channel.receive(10_000)).resolves.toMatchObject({ type: "error", code: "badRequest" });
  });

  it("gives up on one that never says anything (HIGH-11)", async () => {
    const ana = await computers.computer("Ana");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const silent = { peerId: "eve", receive: () => new Promise(() => {}) } as unknown as Channel;
    const answered = expect(answerControl(silent, ana)).rejects.toThrow("sent nothing");
    await vi.advanceTimersByTimeAsync(8_000);
    await answered;
  });

  it("gives up on one that stops listening (HIGH-11)", async () => {
    const ana = await computers.computer("Ana");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stuck = {
      peerId: "eve",
      receive: async () => ({ type: "pingQuota", grantId: "grant-missing", secret: "guess" }),
      send: () => new Promise(() => {}),
    } as unknown as Channel;
    const answered = expect(answerControl(stuck, ana)).rejects.toThrow("stopped listening");
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(8_000);
    await answered;
  });
});
