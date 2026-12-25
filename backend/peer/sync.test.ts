import { afterEach, describe, expect, it, vi } from "vitest";
import { presentMembers } from "../domain/squad";
import { Store } from "../store";
import type { Squad } from "../types";
import { nowIso } from "../util";
import { ALPN_CONTROL } from "../wire";
import { memberOf, refreshOwn } from "./shares";
import { startSyncLoop, syncAll, syncSquad, syncSquads } from "./sync";
import {
  borrow,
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

const names = (computer: Computer, squad: Squad) =>
  presentMembers(squadOf(computer, squad))
    .map(([, member]) => member.name)
    .sort();

/** Ana made it, Bo joined, then Cy: nobody has been told about anybody by hand. */
async function crew() {
  const [ana, bo, cy] = [
    await computers.computer("Ana"),
    await computers.computer("Bo"),
    await computers.computer("Cy"),
  ];
  const squad = found(ana);
  refreshOwn(ana, NOW);
  join_(bo, ana, squad);
  await syncSquad(bo, squad.id);
  join_(cy, ana, squad);
  await syncSquad(cy, squad.id);
  return { ana, bo, cy, squad };
}

describe("borrowed tools", () => {
  it("keeps quotas up to date and saves them (HIGH-06)", async () => {
    const [ana, bo] = [await computers.computer("Ana"), await computers.computer("Bo")];
    const grant = lend(ana);
    grant.usage.usedCostUsd = 5;
    const borrowed = borrow(bo, ticketFor(ana, grant));

    await syncAll(bo);

    expect(borrowed.quota.usedPercent).toBe(50);
    const reopened = await Store.open(bo.store.dataDir);
    expect(reopened.state.borrowedGrants[0].quota.usedPercent).toBe(50);
  });

  it("tells offline, paused and unrecognised apart (MED-01)", async () => {
    const [ana, cy, di, bo] = [
      await computers.computer("Ana"),
      await computers.computer("Cy"),
      await computers.computer("Di"),
      await computers.computer("Bo"),
    ];
    const paused = borrow(bo, ticketFor(ana, lend(ana)));
    const offline = borrow(bo, ticketFor(cy, lend(cy)));
    const gone = borrow(bo, ticketFor(di, lend(di)));
    ana.store.state.lendingEnabled = false;
    await cy.network.close();
    di.store.state.issuedGrants = [];

    await syncAll(bo);

    expect(paused.quota).toMatchObject({ online: true, paused: true, revoked: false });
    expect(offline.quota).toMatchObject({ online: false, paused: false, revoked: false });
    expect(gone.quota).toMatchObject({ online: true, revoked: true });
  });

  it("stops asking about codes that are over (HIGH-06)", async () => {
    const [ana, bo] = [await computers.computer("Ana"), await computers.computer("Bo")];
    borrow(bo, ticketFor(ana, lend(ana))).quota.revoked = true;
    borrow(bo, ticketFor(ana, lend(ana, { maxCostUsd: 1, expiresAt: nowIso(NOW - 1) })));
    const connect = vi.spyOn(bo.network, "connect");

    await syncAll(bo);

    expect(connect).not.toHaveBeenCalled();
  });

  it("never replaces numbers that arrived while it was asking (MED-17)", async () => {
    const [ana, bo] = [await computers.computer("Ana"), await computers.computer("Bo")];
    const borrowed = borrow(bo, ticketFor(ana, lend(ana)));
    const connect = bo.network.connect.bind(bo.network);
    vi.spyOn(bo.network, "connect").mockImplementation(async (...args) => {
      borrowed.quota = { ...borrowed.quota, usedPercent: 90 };
      return connect(...args);
    });

    await syncAll(bo);

    expect(borrowed.quota.usedPercent).toBe(90);
  });

  it("doesn't let a silent friend hold up the others", async () => {
    const [ana, cy, bo] = [
      await computers.computer("Ana"),
      await computers.computer("Cy"),
      await computers.computer("Bo"),
    ];
    const grant = lend(ana);
    grant.usage.usedCostUsd = 5;
    const fast = borrow(bo, ticketFor(ana, grant));
    const slow = borrow(bo, ticketFor(cy, lend(cy)));
    cy.network.listen({ [ALPN_CONTROL]: () => new Promise(() => {}) });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    const done = syncAll(bo);
    await vi.advanceTimersByTimeAsync(100);
    expect(fast.quota.usedPercent).toBe(50);
    expect(slow.quota.online).toBe(true);

    await vi.advanceTimersByTimeAsync(8_000);
    await done;
    expect(slow.quota.online).toBe(false);
  });

  it("swaps the ledger with each friend, using the newest code", async () => {
    const [ana, bo] = [await computers.computer("Ana"), await computers.computer("Bo")];
    const old = lend(ana);
    const current = lend(ana);
    old.revoked = true;
    borrow(bo, ticketFor(ana, current), NOW);
    borrow(bo, ticketFor(ana, old), NOW - 1_000);
    const lent = record(ana, bo, current.id);
    const returned = record(bo, ana);

    await syncAll(bo);

    expect(recordIds(bo)).toEqual([lent.recordId, returned.recordId].sort());
    expect(recordIds(ana)).toEqual(recordIds(bo));
  });

  it("logs a failed save instead of failing the sync (HIGH-15)", async () => {
    const [ana, bo] = [await computers.computer("Ana"), await computers.computer("Bo")];
    const grant = lend(ana);
    grant.usage.usedCostUsd = 5;
    const borrowed = borrow(bo, ticketFor(ana, grant));
    const warn = vi.fn();
    bo.log = { info: () => {}, warn, error: () => {} };
    vi.spyOn(bo.store, "save").mockRejectedValue(new Error("disk full"));

    await expect(syncAll(bo)).resolves.toBeUndefined();

    expect(borrowed.quota.usedPercent).toBe(50);
    expect(warn).toHaveBeenCalled();
  });
});

describe("squads", () => {
  it("meets members it only hears about along the way", async () => {
    const { ana, bo, cy, squad } = await crew();
    expect(names(cy, squad)).toEqual(["Ana", "Bo", "Cy"]);
    expect(names(bo, squad)).toEqual(["Ana", "Bo", "Cy"]);
    expect(names(ana, squad)).toEqual(["Ana", "Bo", "Cy"]);
    expect(cy.store.reached.get(bo.network.id)).toBe(true);
  });

  it("carries what was lent from the pool, and nothing about outside friends", async () => {
    const { ana, bo, cy, squad } = await crew();
    const outsider = await computers.computer("Zed");
    const pooled = record(ana, cy, lend(ana, { maxCostUsd: 5 }, squad.id).id);
    const private_ = record(ana, outsider, lend(ana).id);

    await syncSquad(bo, squad.id);

    expect(recordIds(bo)).toEqual([pooled.recordId]);
    expect(recordIds(bo)).not.toContain(private_.recordId);
  });

  it("only writes to disk when something changed (MED-04)", async () => {
    const { bo } = await crew();
    await syncSquads(bo);
    const save = vi.spyOn(bo.store, "save");
    await syncSquads(bo);
    expect(save).not.toHaveBeenCalled();
  });

  it("asks T3 Code to be updated, and carries on when that fails", async () => {
    const { bo } = await crew();
    bo.connectPools = vi.fn().mockRejectedValue(new Error("settings are locked"));
    await expect(syncSquads(bo)).resolves.toBeUndefined();
    expect(bo.connectPools).toHaveBeenCalled();
  });

  it("drops someone whose own computer says they left, in that squad only (HIGH-05, MED-06)", async () => {
    const { ana, bo, cy, squad } = await crew();
    const other = found(ana, "Other");
    refreshOwn(ana, NOW, [other]);
    join_(bo, ana, other);
    await syncSquad(bo, other.id);
    // Bo left while nobody was listening, so the goodbye never arrived.
    bo.store.state.squads = bo.store.state.squads.filter((s) => s.id !== squad.id);

    await syncSquad(ana, squad.id);

    expect(names(ana, squad)).toEqual(["Ana", "Cy"]);
    expect(names(ana, other)).toEqual(["Ana", "Bo"]);
    expect(ana.store.reached.get(bo.network.id)).toBe(true);
    // Cy still holds Bo's old record, which must not bring them back.
    await syncSquad(cy, squad.id);
    await syncSquad(ana, squad.id);
    expect(names(ana, squad)).toEqual(["Ana", "Cy"]);
  });

  it("takes someone back on their own word after guessing they had left", async () => {
    const { ana, bo, squad } = await crew();
    const lost = squadOf(bo, squad);
    bo.store.state.squads = [];
    await syncSquad(ana, squad.id);
    expect(names(ana, squad)).toEqual(["Ana", "Cy"]);
    bo.store.state.squads = [lost];

    await syncSquad(bo, squad.id);

    expect(names(ana, squad)).toEqual(["Ana", "Bo", "Cy"]);
  });

  it("marks a member who can't be reached offline", async () => {
    const { ana, bo, squad } = await crew();
    await bo.network.close();
    await syncSquad(ana, squad.id);
    expect(ana.store.reached.get(bo.network.id)).toBe(false);
    expect(names(ana, squad)).toContain("Bo");
  });

  it("tries the new address of a member who moved (MED-05)", async () => {
    const { ana, bo, cy, squad } = await crew();
    cy.network.addr = () => ({ id: cy.network.id, relayUrl: "https://relay.example/", directAddrs: [] });
    refreshOwn(cy, NOW + 1_000);
    await syncSquad(bo, squad.id);
    const connect = ana.network.connect.bind(ana.network);
    const tried: (string | null)[] = [];
    vi.spyOn(ana.network, "connect").mockImplementation(async (to, ...rest) => {
      if (to.id !== cy.network.id) return connect(to, ...rest);
      tried.push(to.relayUrl);
      if (!to.relayUrl) throw new Error("Couldn't reach the other computer in time");
      return connect(to, ...rest);
    });
    // Ana still has Cy's old address; Bo has the new one.
    const stale = memberOf(squadOf(bo, squad), cy.network.id)!;
    expect(stale.relayUrl).toBe("https://relay.example/");
    expect(memberOf(squadOf(ana, squad), cy.network.id)!.relayUrl).toBeNull();

    await syncSquad(ana, squad.id);

    expect(tried).toContain("https://relay.example/");
    expect(ana.store.reached.get(cy.network.id)).toBe(true);
  });
});

describe("own records", () => {
  it("keeps the last addresses through a network blip (HIGH-13)", async () => {
    const ana = await computers.computer("Ana");
    const squad = found(ana);
    const real = ana.network.addr.bind(ana.network);
    ana.network.addr = () => ({ ...real(), relayUrl: "https://relay.example/", directAddrs: ["10.0.0.2:5000"] });
    refreshOwn(ana, NOW);
    ana.network.addr = real;

    expect(refreshOwn(ana, NOW + 1_000)).toBe(false);
    expect(memberOf(squad, ana.network.id)).toMatchObject({
      relayUrl: "https://relay.example/",
      directAddrs: ["10.0.0.2:5000"],
    });
  });

  it("says a paused share is paused, and who is on it", async () => {
    const ana = await computers.computer("Ana");
    const bo = await computers.computer("Bo");
    const squad = found(ana);
    const grant = lend(ana, { maxCostUsd: 5 }, squad.id);
    ana.store.activeSessions.push({
      sessionId: "s1",
      grantId: grant.id,
      borrowerName: "Bo",
      borrowerPeerId: bo.network.id,
      providerLabel: "Claude Code",
      startedAt: nowIso(NOW),
    });
    ana.store.state.lendingEnabled = false;

    refreshOwn(ana, NOW);

    const [share] = memberOf(squad, ana.network.id)!.shares;
    expect(share).toMatchObject({ grantId: grant.id, stopped: "paused", tool: "Claude Code" });
    expect(share.users.map((user) => user.name)).toEqual(["Bo"]);
  });
});

describe("the background loop", () => {
  it("syncs at once, then every 20 seconds until stopped", async () => {
    const [ana, bo] = [await computers.computer("Ana"), await computers.computer("Bo")];
    borrow(bo, ticketFor(ana, lend(ana)));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const connect = vi.spyOn(bo.network, "connect");

    const stop = startSyncLoop(bo);
    await vi.advanceTimersByTimeAsync(1);
    const once = connect.mock.calls.length;
    expect(once).toBeGreaterThan(0);
    await vi.waitFor(() => expect(vi.getTimerCount()).toBeGreaterThan(0));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(connect.mock.calls.length).toBe(once * 2);

    stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connect.mock.calls.length).toBe(once * 2);
  });
});
