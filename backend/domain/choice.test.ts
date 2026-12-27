import { describe, expect, it } from "vitest";
import { borrowedGrant, persistedState, type BorrowedGrant, type BorrowedQuota, type GrantPolicy } from "../types";
import { choiceId, choices, isChoice, rank, roomLeft, trimChats, whyNot } from "./choice";
import { choiceAccounts } from "./quotas";

const NOW = 1_800_000_000_000;
const HOUR = 3600_000;
const iso = (ms: number) => new Date(NOW + ms).toISOString();

interface Over {
  policy?: Partial<GrantPolicy>;
  quota?: Partial<BorrowedQuota>;
  tool?: string;
  squadId?: string;
}

function share(name: string, { policy = {}, quota = {}, tool = "Claude Code", squadId = "s1" }: Over = {}): BorrowedGrant {
  const grantId = `grant-${name.toLowerCase()}`;
  const providerInstanceId = `ts-from-${name.toLowerCase()}`;
  const displayName = `${name}'s ${tool}`;
  const full = { mode: "perFriendBudget", planShare: null, maxCostUsd: null, maxTokens: null, lenderMinRemainingPct: null, windowSecs: null, expiresAt: null, ...policy };
  return borrowedGrant.parse({
    ticket: {
      version: 1, grantId, providerInstanceId, displayName, lenderName: name, lenderNodeId: name.toLowerCase(),
      lenderRelayUrl: null, lenderDirectAddrs: [], secret: "s".repeat(32), policy: full,
    },
    quota: {
      grantId, providerInstanceId, displayName, policyMode: full.mode, usedPercent: 0, lenderRemainingPct: null, lenderFloorPct: null,
      resetsAt: null, online: true, paused: false, revoked: false, planShare: full.planShare, expiresAt: full.expiresAt, ...quota,
    },
    t3Configured: true,
    addedAt: iso(0),
    direct: { tool, squadId },
  });
}

const weekly = (percent: number) => ({ planShare: { window: "weekly" as const, percent } });
const session = (percent: number) => ({ planShare: { window: "session" as const, percent } });
const order = (shares: BorrowedGrant[], busy: string[] = []) =>
  rank(shares, { now: NOW, plans: () => null, busy: (id) => busy.includes(id) }).map((one) => one.share.ticket.lenderName);

const stateWith = (borrowedGrants: BorrowedGrant[], squads: unknown[] = []) =>
  persistedState.parse({ displayName: "Bo", lendingEnabled: true, lenderRemainingPct: null, borrowedGrants, squads });

describe("who gets the next chat", () => {
  it("compares different kinds of shares by how much of them can still be used", () => {
    // $30 is worth more than 10% of a week, which is worth more than 40% of five hours.
    const shares = [share("Ana", { policy: session(40) }), share("Cy", { policy: weekly(10) }), share("Di", { policy: { maxCostUsd: 30 } })];
    expect(order(shares)).toEqual(["Di", "Cy", "Ana"]);
  });

  it("goes by what is left, not by how big the share was", () => {
    expect(order([share("Ana", { policy: weekly(40), quota: { usedPercent: 95 } }), share("Cy", { policy: weekly(10) })])).toEqual(["Cy", "Ana"]);
  });

  it("counts no more than their own plan has left, when they said so lately", () => {
    const windows = [{ window: "session" as const, left: 6, resetsAt: null }, { window: "weekly" as const, left: 80, resetsAt: null }];
    const plans = [{ tool: "claude code", windows }];
    const big = share("Ana", { policy: weekly(50) });
    expect(roomLeft(big, { plans, at: NOW - 1000 }, NOW)).toBe(6);
    expect(roomLeft(big, { plans, at: NOW - HOUR }, NOW)).toBe(500);
  });

  it("doesn't count what they keep for themselves", () => {
    const plans = [{ tool: "Claude Code", windows: [{ window: "weekly" as const, left: 80, resetsAt: null }] }];
    const keeps = share("Ana", { quota: { lenderFloorPct: 50, lenderRemainingPct: 70 } });
    expect(roomLeft(keeps, { plans, at: NOW }, NOW)).toBe(300);
    expect(roomLeft(keeps, null, NOW)).toBe(20);
  });

  it("prefers someone who isn't already working for you, and puts those who can't last", () => {
    const shares = [
      share("Off", { policy: weekly(90), quota: { online: false } }),
      share("Empty", { policy: weekly(80), quota: { usedPercent: 100 } }),
      share("Busy", { policy: weekly(70) }),
      share("Small", { policy: session(5) }),
      share("Paused", { policy: weekly(95), quota: { online: false, paused: true } }),
      share("Ended", { policy: { ...weekly(99), expiresAt: iso(-1) } }),
    ];
    expect(order(shares, ["grant-busy"])).toEqual(["Small", "Busy", "Empty", "Paused", "Off"]);
  });

  it("goes by the share itself when their own plans are level", () => {
    const fresh = { plans: [{ tool: "Claude Code", windows: [{ window: "session" as const, left: 100, resetsAt: null }] }], at: NOW };
    const about = { now: NOW, plans: () => fresh, busy: () => false };
    // Named so that the ids alone would put them the other way round.
    const ranked = rank([share("Ana", { policy: weekly(20) }), share("Cy", { policy: weekly(30) })], about);
    expect(ranked.map(({ room }) => room)).toEqual([100, 100]);
    expect(ranked.map((one) => one.share.ticket.lenderName)).toEqual(["Cy", "Ana"]);
  });

  it("says why someone can't", () => {
    const why = (quota: Partial<BorrowedQuota>) => whyNot(rank([share("Ana", { quota })], { now: NOW, plans: () => null, busy: () => false })[0], NOW);
    expect(why({ online: false })).toBe("is offline");
    expect(why({ online: false, paused: true })).toBe("has paused sharing");
    expect(why({ usedPercent: 100, resetsAt: iso(3 * HOUR) })).toBe("has nothing left for you until it refills in 3 h");
    expect(why({ usedPercent: 100, resetsAt: iso(-HOUR) })).toBe("has nothing left for you");
  });
});

describe("the Squad entries", () => {
  it("are one per tool, however people write it", () => {
    const state = stateWith([share("Ana"), share("Cy", { tool: "claude code " }), share("Di", { tool: "OpenCode" })]);
    const found = [...choices(state, NOW).values()];
    expect(found.map(({ name, shares }) => [name, shares.length])).toEqual([["Squad's Claude Code", 2], ["Squad's OpenCode", 1]]);
    expect(isChoice(choiceId("OpenCode"))).toBe(true);
  });

  it("can't be taken over by what a friend sends", () => {
    const ana = share("Ana");
    const posing = { ...ana, ticket: { ...ana.ticket, providerInstanceId: choiceId("Claude Code") } };
    expect(borrowedGrant.safeParse(ana).success).toBe(true);
    expect(borrowedGrant.safeParse(posing).success).toBe(false);
  });

  it("leave out one-time codes, ended shares and squads kept out of T3 Code", () => {
    const code = share("Ana");
    delete code.direct;
    const squad = { id: "s2", name: "", secret: "s".repeat(32), members: {}, t3OptOut: true };
    const state = stateWith([code, share("Cy", { policy: { expiresAt: iso(-1) } }), share("Di", { squadId: "s2" })], [squad]);
    expect(choices(state, NOW).size).toBe(0);
  });

  it("show T3 Code a line for everyone who can take a chat", () => {
    const state = stateWith([share("Ana", { policy: weekly(20), quota: { usedPercent: 30 } }), share("Cy", { quota: { online: false } })]);
    const [account] = choiceAccounts(state, NOW);
    expect(account).toMatchObject({ label: "Squad's Claude Code", providerInstanceId: choiceId("Claude Code") });
    expect(account.windows).toMatchObject([{ label: "Ana: your 20% of their weekly limit", usedPercent: 30 }]);
    state.borrowedGrants[0].quota.usedPercent = 100;
    expect(choiceAccounts(state, NOW)[0].windows).toMatchObject([{ label: "Nobody can take a chat right now", usedPercent: 100 }]);
  });

  it("forget only the oldest chats", () => {
    const chat = (i: number) => ({ entry: "ts-from-a", peerId: "a", name: "Ana", tool: "x", inner: "t", started: true, at: iso(i * 1000) });
    const chats = Object.fromEntries(Array.from({ length: 2_005 }, (_, i) => [`squad-${i}`, chat(i)]));
    trimChats(chats);
    expect(Object.keys(chats)).toHaveLength(2_000);
    expect(chats["squad-4"]).toBeUndefined();
    expect(chats["squad-5"]).toBeDefined();
  });
});
