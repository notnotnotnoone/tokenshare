// Squads on this computer: creating and joining them, putting plans in their pools, taking them
// back, and showing what each member offers.
import type { ContributeInput } from "../../src/lib/api";
import type {
  PoolShare as PoolShareView,
  Squad as SquadView,
  SquadMember,
} from "../../src/types";
import {
  borrowedPercent,
  createGrant as makeGrant,
  isLive,
} from "../domain/grant";
import {
  poolId,
  sharesFor,
  offeredTools,
  isExpired,
  isSignedBy,
  leaveSquad as markLeft,
  newSquad,
  nextShare,
  pickShare as pickFromRefs,
  presentMembers,
  type ShareRef,
} from "../domain/squad";
import { encodeSquadInvite } from "../domain/ticket";
import type { PoolAccount } from "../domain/quotas";
import { memberAddr, pingQuota, squadSync } from "../peer/client";
import type { PeerContext } from "../peer/context";
import { refreshOwn, memberOf, ownShares } from "../peer/shares";
import { syncSquad } from "../peer/sync";
import {
  isT3SetUp,
  removeT3AcpProvider,
  upsertT3AcpProvider,
  upsertT3UsageSource,
} from "../t3/config";
import type { Store } from "../store";
import type {
  BorrowedQuota,
  Grant,
  GrantPolicy,
  GrantTicket,
  MemberRecord,
  SharedSlice,
  Squad,
  SquadInvite,
} from "../types";
import { MAX_ADDRS } from "../types";
import { errorText, safeEqual, serial, withTimeout } from "../util";
import type { AcpHello } from "../wire";
import {
  clock,
  daemonPort,
  quotasUrl,
  warnOnce,
  type AppContext,
} from "./context";
import { checkedWindow, endsAt } from "./sharing";
import {
  cleanupUsageSourceIfIdle,
  removeSquadProviders,
  shimExists,
  t3Target,
} from "./t3";

const GONE = "That squad no longer exists here.";
const MINUTE_MS = 60_000;
/** Liquid contributions whose ends are within this long of each other can become one share. */
const SAME_END_MS = 10 * MINUTE_MS;

export function setSquadPoolsAllowed(store: Store, squadId: string, allowed: boolean): void {
  const squad = store.state.squads.find((candidate) => candidate.id === squadId);
  if (!squad) return;
  if (allowed) delete squad.t3OptOut;
  else squad.t3OptOut = true;
}

const liveKey = (squadId: string, peerId: string, grantId: string) => JSON.stringify([squadId, peerId, grantId]);

/** The squad with what live sessions have said since each member last signed their record. */
export function liveSquad(store: Store, squad: Squad): Squad {
  if (store.liveShares.size === 0) return squad;
  const members = Object.fromEntries(
    Object.entries(squad.members).map(([peer, member]) => {
      const shares = member.shares.map((share) => {
        const live = store.liveShares.get(liveKey(squad.id, peer, share.grantId));
        return live && live.asOf === member.updatedAt ? live.share : share;
      });
      return [peer, { ...member, shares }];
    }),
  );
  return { ...squad, members };
}

function poolsAllowed(store: Store, squadId: string): boolean {
  return !store.state.squads.find((candidate) => candidate.id === squadId)?.t3OptOut;
}

/** What this computer's app actions use to talk to other computers. */
export function peerContextFor(context: AppContext): PeerContext {
  return {
    store: context.store,
    network: context.network,
    log: context.log,
    now: context.now,
    connectPools: () => connectSquadPools(context),
  };
}

/* What the window shows */

function showShare(share: SharedSlice, online: boolean, now: number): PoolShareView {
  let usedPercent = Number.isFinite(share.usedPercent) ? Math.min(100, Math.max(0, share.usedPercent)) : 100;
  let ownerUsedPercent = Number.isFinite(share.ownerUsedPercent)
    ? Math.min(100, Math.max(0, share.ownerUsedPercent))
    : 0;
  let stopped = share.stopped ?? null;
  let resetsAt = share.resetsAt ?? null;
  const resetMs = resetsAt === null ? NaN : Date.parse(resetsAt);
  if (Number.isFinite(resetMs) && resetMs <= now) {
    resetsAt = null;
    if (stopped === null || stopped === "used" || stopped === "planEmpty") {
      usedPercent = 0;
      ownerUsedPercent = 0;
      stopped = null;
    }
  }
  ownerUsedPercent = Math.min(ownerUsedPercent, usedPercent);
  return {
    grantId: share.grantId,
    tool: share.tool,
    planShare: share.planShare ? { ...share.planShare } : null,
    maxCostUsd: share.maxCostUsd ?? null,
    expiresAt: share.expiresAt ?? null,
    usedPercent,
    ownerUsedPercent,
    stopped,
    users: online
      ? (share.users ?? []).map((user) => ({ peerId: user.peerId, name: user.name, since: user.since }))
      : [],
    resetsAt,
  };
}

function buildSquadView(context: AppContext, squad: Squad, now: number): SquadView {
  const state = context.store.state;
  const me = context.network.id;
  const own = ownShares(context.store, squad.id, now).filter((share) => !isExpired(share, now));
  const members: SquadMember[] = [
    {
      peerId: me,
      name: state.displayName,
      online: true,
      shares: own.map((share) => showShare(share, true, now)),
    },
  ];
  for (const [peer, member] of presentMembers(squad)) {
    if (peer === me) continue;
    const online = context.store.reached.get(peer) === true;
    const shares = member.shares
      .filter((share) => !isExpired(share, now))
      .map((share) => showShare(share, online, now));
    members.push({ peerId: peer, name: member.name, online, shares });
  }

  const added = new Set(squad.t3Tools.map((tool) => poolId(squad, tool)));
  const byId = new Map<string, string>();
  const addTool = (tool: string) => {
    const id = poolId(squad, tool);
    if (!byId.has(id)) byId.set(id, tool);
  };
  for (const tool of offeredTools(squad, me, now)) addTool(tool);
  for (const share of own) addTool(share.tool);
  for (const tool of squad.t3Tools) addTool(tool);
  const reached = (peer: string) => context.store.reached.get(peer) === true;
  const tools = [...byId.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([id, tool]) => {
      const next = nextShare(squad, me, id, now, reached);
      return { tool, t3Configured: added.has(id), nextGrantId: next ? next.share.grantId : null };
    });

  return { id: squad.id, name: squad.name, members, tools };
}

/** Every squad as the window's pool view shows it. */
export function squadViews(context: AppContext): SquadView[] {
  const now = clock(context);
  return context.store.state.squads.map((squad) => buildSquadView(context, squad, now));
}

function viewOf(context: AppContext, squadId: string): SquadView {
  const squad = context.store.state.squads.find((candidate) => candidate.id === squadId);
  if (!squad) throw new Error(GONE);
  return buildSquadView(context, squad, clock(context));
}

/* Being in a squad */

export async function createSquad(context: AppContext, name: string): Promise<SquadView> {
  if (typeof name !== "string") throw new Error("Give the squad a name.");
  const squad = newSquad(name);
  const { store } = context;
  store.state.squads.push(squad);
  refreshOwn(peerContextFor(context), clock(context));
  await store.save();
  return viewOf(context, squad.id);
}

export async function getSquadCode(context: AppContext, squadId: string): Promise<string> {
  const state = context.store.state;
  const squad = state.squads.find((candidate) => candidate.id === squadId);
  if (!squad) throw new Error(GONE);
  const addr = context.network.addr();
  if (!addr.relayUrl) {
    warnOnce(
      context,
      "no-relay-invite",
      "TokenShare doesn't have a relay address yet, so this invite may only work on this network.",
    );
  }
  const invite: SquadInvite = {
    version: 1,
    squadId: squad.id,
    name: squad.name,
    secret: squad.secret,
    members: presentMembers(squad).length,
    inviterId: context.network.id,
    inviterName: state.displayName,
    relayUrl: addr.relayUrl,
    directAddrs: addr.directAddrs.slice(0, MAX_ADDRS),
  };
  return encodeSquadInvite(invite);
}

/** Joins with a squad code. Works while the inviter is away: they hear about it once they are back. */
export async function joinSquad(
  context: AppContext,
  invite: SquadInvite,
  autoConfigureT3 = true,
): Promise<SquadView> {
  const { store, network } = context;
  const state = store.state;
  const me = network.id;
  const existing = state.squads.find((squad) => squad.id === invite.squadId);
  const mine = invite.inviterId === me;
  if (existing && mine) throw new Error("This is your own squad's code. Send it to a friend instead.");
  if (!existing && mine) {
    throw new Error("You made this code before you left. Ask someone in the squad for a new one.");
  }
  let created = false;
  if (!existing) {
    const members: Record<string, MemberRecord> = {};
    const inviter: MemberRecord = {
      name: invite.inviterName,
      relayUrl: invite.relayUrl,
      directAddrs: [...invite.directAddrs],
      shares: [],
      left: false,
      updatedAt: new Date(0).toISOString(),
      sig: "",
    };
    // Keep ids like "__proto__" as ordinary keys.
    Object.defineProperty(members, invite.inviterId, {
      value: inviter,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    state.squads.push({
      id: invite.squadId,
      name: invite.name,
      secret: invite.secret,
      members,
      t3Tools: [],
      lastUsed: {},
    });
    created = true;
  } else {
    if (!safeEqual(existing.secret, invite.secret)) {
      throw new Error("That squad's code is from a different squad. Ask someone in it for a new one.");
    }
    const inviter = Object.hasOwn(existing.members, invite.inviterId)
      ? existing.members[invite.inviterId]
      : undefined;
    if (inviter && !inviter.left && store.reached.get(invite.inviterId) !== true) {
      const relayUrl = invite.relayUrl ?? inviter.relayUrl;
      const directAddrs = invite.directAddrs.length > 0 ? [...invite.directAddrs] : inviter.directAddrs;
      if (
        relayUrl !== inviter.relayUrl ||
        JSON.stringify(directAddrs) !== JSON.stringify(inviter.directAddrs)
      ) {
        // Fresh contact data from the inviter, unsigned until their own signed record arrives.
        Object.defineProperty(existing.members, invite.inviterId, {
          value: { ...inviter, relayUrl, directAddrs, sig: "" },
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }
  }
  setSquadPoolsAllowed(store, invite.squadId, autoConfigureT3 !== false);
  await store.save();
  await syncSquad(peerContextFor(context), invite.squadId);

  if (created) {
    const current = state.squads.find((squad) => squad.id === invite.squadId);
    const inviter = current ? memberOf(current, invite.inviterId) : undefined;
    const others = current ? presentMembers(current).filter(([peer]) => peer !== me) : [];
    if (current && inviter?.left === true && others.length === 0) {
      state.squads = state.squads.filter((squad) => squad.id !== invite.squadId);
      await store.save();
      throw new Error(
        "That squad's invite code is from someone who has left it. Ask a current member for a new one.",
      );
    }
  }
  return viewOf(context, invite.squadId);
}

export async function leaveSquad(context: AppContext, squadId: string): Promise<void> {
  const { store, network } = context;
  const state = store.state;
  const at = state.squads.findIndex((squad) => squad.id === squadId);
  if (at < 0) throw new Error(GONE);
  const squad = state.squads[at];
  const me = network.id;
  const now = clock(context);
  const others = presentMembers(squad).filter(([peer]) => peer !== me);
  for (const grant of state.issuedGrants) {
    if (grant.squadId === squadId) grant.revoked = true;
  }
  markLeft(squad, me, now, network.sign);
  state.squads.splice(at, 1);
  await store.save();
  await removeSquadProviders(context, squad);
  if (others.length > 0) {
    const goodbyes = others.map(([peer, member]) =>
      squadSync(network, memberAddr(peer, member), squad, 3_000).catch(() => undefined),
    );
    await withTimeout(Promise.all(goodbyes), 3_000, "Leaving timed out").catch(() => undefined);
  }
  await cleanupUsageSourceIfIdle(context, now);
}

/* The pool */

export async function contributeToSquad(context: AppContext, input: ContributeInput): Promise<void> {
  const { store } = context;
  const state = store.state;
  const now = clock(context);
  const squad = state.squads.find((candidate) => candidate.id === input.squadId);
  if (!squad) throw new Error(GONE);
  const provider = state.localProviders.find(
    (candidate) => candidate.id === input.localProviderId && candidate.enabled,
  );
  if (!provider) throw new Error(`Local provider '${input.localProviderId}' not found`);

  let policy: GrantPolicy;
  if (input.planShare != null && input.usd == null) {
    checkedWindow(context, provider, input.planShare);
    policy = {
      mode: "perFriendBudget",
      maxCostUsd: null,
      maxTokens: null,
      lenderMinRemainingPct: null,
      windowSecs: null,
      planShare: { ...input.planShare },
      expiresAt: null,
    };
  } else if (input.planShare == null && input.usd != null) {
    if (typeof input.usd !== "number" || !Number.isFinite(input.usd) || input.usd <= 0) {
      throw new Error("Enter a dollar amount above zero.");
    }
    policy = {
      mode: "perFriendBudget",
      maxCostUsd: input.usd,
      maxTokens: null,
      lenderMinRemainingPct: null,
      windowSecs: input.ends.kind === "never" ? 7 * 24 * 3600 : null,
      planShare: null,
      expiresAt: null,
    };
  } else {
    throw new Error("Pick a percentage or a dollar amount.");
  }
  policy.expiresAt = endsAt(context, provider, input.ends, now);

  const ownWindow = policy.planShare?.window ?? null;
  if (policy.planShare != null) {
    let given = 0;
    for (const grant of state.issuedGrants) {
      if (!isLive(grant, now) || grant.squadId !== input.squadId) continue;
      if (grant.localProviderId !== input.localProviderId) continue;
      const share = grant.policy.planShare;
      if (!share || share.window !== ownWindow) continue;
      given += share.percent;
    }
    const free = 100 - given;
    if (free <= 0) throw new Error("All of that limit is in the pool already.");
    policy.planShare.percent = Math.min(policy.planShare.percent, free);
  }

  const sameKind = (grant: Grant) =>
    isLive(grant, now) &&
    grant.squadId === input.squadId &&
    grant.localProviderId === input.localProviderId &&
    (grant.policy.planShare?.window ?? null) === ownWindow;
  const together = (grant: Grant): boolean => {
    const ours = policy.expiresAt;
    const theirs = grant.policy.expiresAt;
    if (theirs === null && ours === null) return true;
    if (theirs === null || ours === null) return false;
    const a = Date.parse(theirs);
    const b = Date.parse(ours);
    return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) < SAME_END_MS;
  };
  const existing = state.issuedGrants.find((grant) => sameKind(grant) && together(grant));
  if (existing) {
    if (existing.policy.planShare && policy.planShare) {
      existing.policy.planShare = {
        window: existing.policy.planShare.window,
        percent: Math.min(100, existing.policy.planShare.percent + policy.planShare.percent),
      };
    }
    if (existing.policy.maxCostUsd != null && policy.maxCostUsd != null) {
      existing.policy.maxCostUsd += policy.maxCostUsd;
    }
    const oldAt = existing.policy.expiresAt;
    const newAt = policy.expiresAt;
    if (oldAt !== null && newAt !== null) {
      existing.policy.expiresAt = Date.parse(newAt) >= Date.parse(oldAt) ? newAt : oldAt;
    } else {
      existing.policy.expiresAt = newAt ?? oldAt;
    }
  } else {
    const grant = makeGrant(
      state.displayName,
      squad.name,
      provider.displayName,
      provider.id,
      policy,
      now,
    );
    grant.squadId = input.squadId;
    state.issuedGrants.push(grant);
  }
  await publishSquad(context, input.squadId);
}

/** Remembers which grant a just-finished contribution produced, for the window's Undo button. */
export async function undoSquadContribution(
  context: AppContext,
  squadId: string,
  grantId: string,
  previousPercent: number | null,
): Promise<void> {
  const { store } = context;
  const state = store.state;
  const now = clock(context);
  const squad = state.squads.find((candidate) => candidate.id === squadId);
  if (!squad) throw new Error(GONE);
  const grant = state.issuedGrants.find(
    (candidate) => candidate.id === grantId && candidate.squadId === squadId,
  );
  if (!grant) throw new Error("Grant not found");
  if (previousPercent !== null) {
    if (
      typeof previousPercent !== "number" ||
      !Number.isFinite(previousPercent) ||
      previousPercent > 100
    ) {
      throw new Error("Pick a percentage between 1 and 100.");
    }
    if (previousPercent > 0 && !grant.policy.planShare) {
      throw new Error("This share can't be shrunk. Take it back instead.");
    }
  }
  const active = store.activeSessions.some((session) => session.grantId === grantId);
  const used =
    active ||
    borrowedPercent(grant, now) > 0 ||
    grant.usage.usedCostUsd > 0 ||
    grant.usage.usedTokens > 0 ||
    grant.usage.turns > 0;
  if (used) throw new Error("Someone has already started using that share, so it can't be undone.");

  if (previousPercent === null || previousPercent <= 0) {
    grant.revoked = true;
  } else if (grant.policy.planShare) {
    grant.policy.planShare = {
      window: grant.policy.planShare.window,
      percent: Math.min(grant.policy.planShare.percent, previousPercent),
    };
  }
  await publishSquad(context, squadId);
}

export async function takeBackFromSquad(
  context: AppContext,
  squadId: string,
  grantId: string | null,
): Promise<void> {
  const state = context.store.state;
  const squad = state.squads.find((candidate) => candidate.id === squadId);
  if (!squad) throw new Error(GONE);
  if (grantId !== null) {
    const grant = state.issuedGrants.find(
      (candidate) => candidate.id === grantId && candidate.squadId === squadId,
    );
    if (!grant) throw new Error("Grant not found");
  }
  for (const grant of state.issuedGrants) {
    if (grant.squadId !== squadId) continue;
    if (grantId === null || grant.id === grantId) grant.revoked = true;
  }
  await publishSquad(context, squadId, 2_000);
}

/** Saves what changed and tells the squad in the background. */
export async function publishSquad(
  context: AppContext,
  squadId: string,
  waitMs = 0,
): Promise<void> {
  const peer = peerContextFor(context);
  refreshOwn(peer, clock(context));
  await context.store.save();
  const work = syncSquad(peer, squadId).catch((error) => {
    context.log.warn("Couldn't tell the squad right away", error);
  });
  if (waitMs > 0) await withTimeout(work, waitMs, "Sync timed out").catch(() => undefined);
  else void work;
}

/* Using a pool */

/** Finds the squad whose pool has this T3 Code/provider id. */
export function squadForPool(squads: readonly Squad[], pool: string): Squad | null {
  let found: Squad | null = null;
  for (const squad of squads) {
    if (pool.startsWith(`${squad.id}-`) && (!found || squad.id.length > found.id.length)) found = squad;
  }
  return found;
}

function poolTicket(
  pool: string,
  peerId: string,
  member: MemberRecord,
  share: SharedSlice,
): GrantTicket {
  return {
    version: 1,
    grantId: share.grantId,
    providerInstanceId: pool,
    displayName: `${member.name}'s ${share.tool}`,
    lenderName: member.name,
    lenderNodeId: peerId,
    lenderRelayUrl: member.relayUrl,
    lenderDirectAddrs: [...member.directAddrs],
    secret: share.secret,
    policy: {
      mode: "perFriendBudget",
      maxCostUsd: share.maxCostUsd,
      maxTokens: null,
      lenderMinRemainingPct: null,
      windowSecs: null,
      planShare: share.planShare ? { ...share.planShare } : null,
      expiresAt: share.expiresAt,
    },
  };
}

const usableQuota = (quota: BorrowedQuota): boolean =>
  quota.online && !quota.revoked && quota.paused !== true && quota.usedPercent < 100;

/**
 * Picks whose share a new session runs on for a squad pool. Asks members for their live usage,
 * remembers the choice, and returns the ticket and proof of membership for the friend's computer.
 */
export async function pickSquadShare(
  context: AppContext,
  pool: string,
  skip: ReadonlySet<string> = new Set(),
): Promise<{ ticket: GrantTicket; squad: NonNullable<AcpHello["squad"]> } | { error: string } | null> {
  const { store, network } = context;
  const squad = squadForPool(store.state.squads, pool);
  if (!squad) return null;
  const now = clock(context);
  const me = network.id;
  const peer = peerContextFor(context);
  const before = memberOf(squad, me);
  if (!before || before.left || !isSignedBy(squad.id, me, before)) {
    if (refreshOwn(peer, now, [squad])) {
      await store.save().catch((error) => context.log.warn("Couldn't save this squad", error));
    }
  }
  const own = memberOf(squad, me);
  if (!own || own.left) return { error: `You're not in ${squad.name} any more.` };

  const quotas = new Map<string, BorrowedQuota>();
  const ask = async (ref: ShareRef): Promise<number | null> => {
    const id = ref.share.grantId;
    if (skip.has(id)) return null;
    const cached = quotas.get(id);
    if (cached) return usableQuota(cached) ? cached.usedPercent : null;
    const ticket = poolTicket(pool, ref.peerId, ref.member, ref.share);
    try {
      const quota = await pingQuota(network, ticket);
      if (!usableQuota(quota)) return null;
      quotas.set(id, quota);
      return quota.usedPercent;
    } catch {
      return null;
    }
  };
  const result = await pickFromRefs(liveSquad(store, squad), me, pool, now, ask);
  if (!result.ok) return { error: result.message };
  const chosen = result.choice;
  if (result.changed) {
    await store.save().catch((error) => context.log.warn("Couldn't save which share a squad used", error));
  }
  const ticket = poolTicket(pool, chosen.peerId, chosen.member, chosen.share);
  let quota = quotas.get(chosen.share.grantId);
  if (!quota) {
    try {
      quota = await pingQuota(network, ticket);
    } catch (error) {
      return { error: errorText(error) };
    }
    if (!usableQuota(quota)) {
      return { error: `Nobody in ${squad.name} is online with anything left to share. Try again later.` };
    }
  }
  return {
    ticket,
    squad: { squadId: squad.id, secret: squad.secret, record: own },
  };
}

/** Applies a live session's quota frame to the squad pool share it is using. */
export async function updateSquadShareUsage(
  context: AppContext,
  at: { poolId: string; peerId: string; grantId: string },
  quota: BorrowedQuota,
): Promise<void> {
  const { store } = context;
  const stored = squadForPool(store.state.squads, at.poolId);
  if (!stored) return;
  const squad = liveSquad(store, stored);
  const member = Object.hasOwn(squad.members, at.peerId) ? squad.members[at.peerId] : undefined;
  const before = member?.shares.find((share) => share.grantId === at.grantId);
  if (!member || !before) return;
  const slice = { ...before };
  slice.usedPercent = Math.min(
    100,
    Math.max(0, Number.isFinite(quota.usedPercent) ? quota.usedPercent : 100),
  );
  slice.resetsAt = quota.resetsAt ?? null;
  slice.planShare = quota.planShare ?? slice.planShare;
  slice.ownerUsedPercent = Math.min(slice.ownerUsedPercent ?? 0, slice.usedPercent);
  slice.stopped = quota.revoked
    ? "used"
    : quota.paused === true
      ? "paused"
      : quota.usedPercent >= 100
        ? slice.stopped === "planEmpty" || slice.stopped === "unreadable"
          ? slice.stopped
          : "used"
        : null;
  store.liveShares.set(liveKey(squad.id, at.peerId, at.grantId), { asOf: member.updatedAt, share: slice });
  store.reached.set(at.peerId, true);
}

/** What `/quotas` shows for squads: one capacity-weighted account per pool T3 Code knows. */
export function poolAccounts(context: AppContext): PoolAccount[] {
  const { store, network } = context;
  const now = clock(context);
  const me = network.id;
  const reached = (peer: string) => store.reached.get(peer) === true;
  const accounts: PoolAccount[] = [];
  for (const stored of store.state.squads) {
    const squad = liveSquad(store, stored);
    const tools = new Map<string, string>();
    for (const tool of squad.t3Tools) {
      const id = poolId(squad, tool);
      if (!tools.has(id)) tools.set(id, tool);
    }
    for (const [id, tool] of tools) {
      const shares = sharesFor(squad, me, id, now);
      const online = shares.filter((ref) => reached(ref.peerId));
      const anyoneOnline = presentMembers(squad).some(([peer]) => peer !== me && reached(peer));
      const paused = online.length > 0 && online.every((ref) => ref.share.stopped === "paused");
      let weight = 0;
      let usedWeighted = 0;
      for (const ref of online) {
        const share = ref.share;
        const size = share.planShare ? share.planShare.percent : (share.maxCostUsd ?? 0);
        const w = Number.isFinite(size) && size > 0 ? size : 1;
        const used =
          share.stopped != null
            ? 100
            : Math.min(100, Math.max(0, Number.isFinite(share.usedPercent) ? share.usedPercent : 100));
        weight += w;
        usedWeighted += w * used;
      }
      const usedPercent = weight > 0 ? usedWeighted / weight : 100;
      const next = nextShare(squad, me, id, now, reached);
      accounts.push({
        id,
        label: `${tool} (${squad.name})`,
        usedPercent,
        anyoneOnline,
        next: next ? next.member.name : null,
        paused,
        empty: shares.length === 0,
      });
    }
  }
  return accounts;
}

/* Keeping T3 Code's pool providers in step */

const connectQueues = new WeakMap<Store, ReturnType<typeof serial>>();

/** Adds each pool that has something from someone else in it to T3 Code, and prunes dead ones. */
export function connectSquadPools(context: AppContext): Promise<void> {
  let queue = connectQueues.get(context.store);
  if (!queue) connectQueues.set(context.store, (queue = serial()));
  return queue(() => connectPoolsNow(context)).catch((error) => {
    context.log.warn("Couldn't add a squad pool to T3 Code yet", error);
  });
}

async function connectPoolsNow(context: AppContext): Promise<void> {
  const { store, network, log } = context;
  const me = network.id;
  const now = clock(context);
  const target = t3Target(context);
  if (!target) return;

  const removals: Array<{ squadId: string; pool: string; tool: string; label: string }> = [];
  const changes: Array<{ squadId: string; pool: string; tool: string; label: string }> = [];
  for (const squad of store.state.squads) {
    if (!poolsAllowed(store, squad.id)) continue;
    const desired = new Map<string, string>();
    for (const tool of offeredTools(squad, me, now)) desired.set(poolId(squad, tool), tool);
    const seen = new Set<string>();
    for (const tool of squad.t3Tools) {
      const pool = poolId(squad, tool);
      if (seen.has(pool)) continue;
      seen.add(pool);
      const wanted = desired.get(pool);
      if (wanted === undefined) {
        removals.push({ squadId: squad.id, pool, tool, label: `${tool} (${squad.name})` });
      } else if (wanted !== tool) {
        changes.push({ squadId: squad.id, pool, tool: wanted, label: `${wanted} (${squad.name})` });
      }
    }
    for (const [pool, tool] of desired) {
      if (!seen.has(pool)) changes.push({ squadId: squad.id, pool, tool, label: `${tool} (${squad.name})` });
    }
  }
  if (removals.length === 0 && changes.length === 0) return;
  if (changes.length > 0 && !shimExists(target.shimPath)) {
    warnOnce(
      context,
      "missing-shim-pools",
      "TokenShare's connector is missing, so squad pools can't be added to T3 Code",
      new Error(String(target.shimPath ?? "no connector path")),
    );
    changes.length = 0;
  }
  if (removals.length === 0 && changes.length === 0) return;
  try {
    if (!(await isT3SetUp(target.settingsPath))) return;
  } catch {
    return;
  }
  const port = daemonPort(context);
  const usageUrl = quotasUrl(context);
  let changed = false;

  for (const remove of removals) {
    const squad = store.state.squads.find((candidate) => candidate.id === remove.squadId);
    if (squad && !poolsAllowed(store, squad.id)) continue;
    try {
      await removeT3AcpProvider(target.settingsPath, remove.pool);
    } catch (error) {
      warnOnce(
        context,
        `remove-pool:${remove.pool}:${errorText(error)}`,
        `Couldn't take ${remove.label} out of T3 Code`,
        error,
      );
      continue;
    }
    const current = store.state.squads.find((candidate) => candidate.id === remove.squadId);
    if (!current) continue;
    const nextTools = current.t3Tools.filter((tool) => poolId(current, tool) !== remove.pool);
    if (nextTools.length !== current.t3Tools.length) {
      current.t3Tools = nextTools;
      changed = true;
    }
  }

  for (const action of changes) {
    if (!shimExists(target.shimPath)) break;
    try {
      await upsertT3AcpProvider(
        target.settingsPath,
        action.pool,
        action.label,
        target.shimPath,
        action.pool,
        port,
      );
    } catch (error) {
      warnOnce(
        context,
        `add-pool:${action.pool}:${errorText(error)}`,
        `Couldn't add ${action.label} to T3 Code yet`,
        error,
      );
      continue;
    }
    try {
      await upsertT3UsageSource(target.settingsPath, usageUrl);
    } catch (error) {
      warnOnce(
        context,
        `usage-source:${errorText(error)}`,
        "Couldn't add TokenShare's usage limits to T3 Code",
        error,
      );
    }
    const current = store.state.squads.find((candidate) => candidate.id === action.squadId);
    if (!current || !poolsAllowed(store, current.id)) {
      // Left, or opted out, while T3 Code was being written.
      await removeT3AcpProvider(target.settingsPath, action.pool).catch((error) =>
        log.warn(`Couldn't remove ${action.label} from T3 Code`, error),
      );
      continue;
    }
    const nextTools: string[] = [];
    let placed = false;
    for (const tool of current.t3Tools) {
      if (poolId(current, tool) !== action.pool) {
        nextTools.push(tool);
        continue;
      }
      if (!placed) {
        nextTools.push(action.tool);
        placed = true;
      }
    }
    if (!placed) nextTools.push(action.tool);
    if (JSON.stringify(nextTools) !== JSON.stringify(current.t3Tools)) {
      current.t3Tools = nextTools;
      changed = true;
    }
  }
  if (changed) {
    await store.save().catch((error) => log.warn("Couldn't save squad settings", error));
  }
}

export const create = createSquad;
export const inviteCode = getSquadCode;
export const join = joinSquad;
export const leave = leaveSquad;
export const contribute = contributeToSquad;
export const undoContribution = undoSquadContribution;
export const takeBack = takeBackFromSquad;
export const views = squadViews;
export const pickShare = pickSquadShare;
export const notePoolUsage = updateSquadShareUsage;
export const connectPools = connectSquadPools;
