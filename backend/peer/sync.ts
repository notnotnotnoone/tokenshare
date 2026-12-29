// Keeps borrowed quotas, the ledger and squads in step with friends. Each friend is asked on their
// own, so a slow or offline one never holds up the others.
import { mergeRemovals, mergeSquad, presentMembers } from "../domain/squad";
import type { PeerAddr } from "../net/channel";
import type { BorrowedQuota, GrantTicket, MemberRecord, MemberRemoval, PlanLeft, Squad } from "../types";
import type { GossipAuth } from "../wire";
import { gossipSync, memberAddr, PeerError, pingQuota, squadSwap, ticketAddr } from "./client";
import { clock, connectT3, trySave, type PeerContext } from "./context";
import { recordsFor, takeRecords } from "./ledger";
import { tellChoices } from "./choices";
import { deliverOffers, endOrphans, tidyReceived } from "./direct";
import { repeatAsks } from "./more";
import { notePlans, ownPlans } from "./plans";
import { memberOf, refreshOwn } from "./shares";

export const SYNC_EVERY_MS = 20_000;

export async function syncAll(context: PeerContext): Promise<void> {
  await Promise.all([syncBorrowed(context), syncSquads(context)]);
  // After the groups, so shares go to where people are now.
  await Promise.all([deliverOffers(context), tidyReceived(context), tellChoices(context), repeatAsks(context)]);
  await connectT3(context);
}

/** Runs `syncAll` now and then every 20 seconds. Returns what stops it. */
export function startSyncLoop(context: PeerContext, everyMs = SYNC_EVERY_MS): () => void {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const tick = async () => {
    const started = Date.now();
    await syncAll(context).catch((error) => context.log.warn("Syncing with friends failed", error));
    if (!stopped) {
      timer = setTimeout(tick, Math.max(0, everyMs - (Date.now() - started)));
      timer.unref?.();
    }
  };
  void tick();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

/** Swaps ledger records with one peer. True if any new ones were kept. */
async function swapLedger(
  context: PeerContext,
  addr: PeerAddr,
  auth: GossipAuth,
  squad: Squad | null,
): Promise<boolean> {
  const { store, network } = context;
  const sent = recordsFor(store.state, network.id, addr.id, squad);
  const theirs = await gossipSync(network, addr, auth, sent);
  return takeRecords(store.state, network.id, addr.id, squad, theirs, clock(context)) > 0;
}

/* Borrowed tools */

const hasEnded = ({ policy }: GrantTicket, now: number) =>
  policy.expiresAt !== null && Date.parse(policy.expiresAt) <= now;

/** Asks one friend what is left of a share. True if that changed anything. */
export async function refreshQuota(context: PeerContext, ticket: GrantTicket, timeoutMs?: number): Promise<boolean> {
  const find = () => context.store.state.borrowedGrants.find((b) => b.ticket.grantId === ticket.grantId);
  const before = JSON.stringify(find()?.quota);
  let change: Partial<BorrowedQuota> = {};
  let unknown = false;
  try {
    change = await pingQuota(context.network, ticket, timeoutMs);
  } catch (error) {
    if (!(error instanceof PeerError)) change = { online: false, paused: false };
    else if (error.code === "unknownGrant") {
      unknown = true;
      change = { online: true, paused: false, revoked: true };
    }
  }
  const borrowed = find();
  // A coding session may have brought newer numbers while this was on its way.
  if (!borrowed || JSON.stringify(borrowed.quota) !== before) return false;
  // What it is called here isn't theirs to change.
  const next = { ...borrowed.quota, ...change, displayName: borrowed.quota.displayName };
  if (JSON.stringify(next) === before) return false;
  if (next.revoked) borrowed.unknownToLender = unknown || undefined;
  else delete borrowed.unknownToLender;
  if (next.revoked && !borrowed.quota.revoked) context.log.info(`${ticket.displayName} is no longer shared`);
  else if (!next.online && borrowed.quota.online) context.log.info(`${ticket.lenderName} can't be reached`);
  borrowed.quota = next;
  return true;
}

async function syncBorrowed(context: PeerContext): Promise<void> {
  const { store } = context;
  const now = clock(context);
  const live = store.state.borrowedGrants.filter(
    ({ ticket, quota, unknownToLender }) => (!quota.revoked || unknownToLender) && !hasEnded(ticket, now),
  );
  let changed = false;
  const quotas = live.map(async ({ ticket }) => {
    if (await refreshQuota(context, ticket)) changed = true;
  });
  // One ledger swap per friend, with the newest code they sent.
  const newest = new Map(
    live
      .toSorted((a, b) => Date.parse(a.addedAt) - Date.parse(b.addedAt))
      .map(({ ticket }) => [ticket.lenderNodeId, ticket]),
  );
  const ledgers = [...newest.values()].map(async (ticket) => {
    const auth = { kind: "grant", grantId: ticket.grantId, secret: ticket.secret } as const;
    // Someone who can't be reached is already shown that way by the quota check.
    if (await swapLedger(context, ticketAddr(ticket), auth, null).catch(() => false)) changed = true;
  });
  await Promise.all([...quotas, ...ledgers]);
  if (changed) await trySave(context);
}

/* Squads */

/**
 * They answered over their own connection that they don't have the squad, so they left while this
 * computer was away. Their signature no longer fits the record: their own word replaces it, while
 * an older copy of them from somebody else can't.
 */
function markGone(squad: Squad, peerId: string): boolean {
  const record = memberOf(squad, peerId);
  if (!record || record.left) return false;
  squad.members[peerId] = { ...record, left: true, shares: [], sig: record.sig || "gone" };
  return true;
}

/** Swaps notes with one member, and the ledger with them too. True if anything changed. */
async function exchange(context: PeerContext, squadId: string, peerId: string): Promise<boolean> {
  const { store, network, log } = context;
  const find = () => store.state.squads.find((s) => s.id === squadId);
  const squad = find();
  const member = squad && memberOf(squad, peerId);
  if (!squad || !member) return false;
  const addr = memberAddr(peerId, member);
  let members: Record<string, MemberRecord>;
  let removed: Record<string, MemberRemoval> | undefined;
  let plans: PlanLeft[];
  try {
    ({ members, removed, plans } = await squadSwap(network, addr, squad, ownPlans(store, clock(context))));
  } catch (error) {
    // Only silence means offline. A refusal in one squad says nothing about the others.
    if (!(error instanceof PeerError)) {
      store.reached.set(peerId, false);
      return false;
    }
    const current = find();
    if (error.code === "notMember" && current && markGone(current, peerId)) return true;
    log.info(`${member.name} didn't sync ${squad.name}: ${error.message}`);
    return false;
  }
  const current = find();
  // Left the squad while waiting.
  if (!current) return false;
  const now = clock(context);
  const changed = mergeSquad(current, network.id, members, now);
  const removalsChanged = mergeRemovals(current, network.id, removed, now, undefined, network.sign);
  store.reached.set(peerId, true);
  notePlans(store, peerId, plans, now);
  const auth = { kind: "squad", squadId, secret: current.secret } as const;
  const added = await swapLedger(context, addr, auth, current).catch(() => false);
  return changed || removalsChanged || added;
}

/** Every member of one squad, including ones first heard about from another along the way. */
async function exchangeAll(context: PeerContext, squadId: string): Promise<boolean> {
  const { store, network } = context;
  const tried = new Map<string, string>();
  const address = (member: MemberRecord) => JSON.stringify([member.relayUrl, member.directAddrs]);
  let changed = false;
  const visitDue = async (): Promise<void> => {
    const squad = store.state.squads.find((s) => s.id === squadId);
    if (!squad) return;
    // Also anyone who didn't answer at an address that has turned out to be old.
    const due = presentMembers(squad).filter(
      ([peer, member]) =>
        peer !== network.id &&
        (!tried.has(peer) || (!store.reached.get(peer) && tried.get(peer) !== address(member))),
    );
    for (const [peer, member] of due) tried.set(peer, address(member));
    await Promise.all(
      due.map(async ([peer]) => {
        if (await exchange(context, squadId, peer)) changed = true;
        await visitDue();
      }),
    );
  };
  await visitDue();
  return changed;
}

async function syncThese(context: PeerContext, ids: string[]): Promise<void> {
  const squads = context.store.state.squads.filter((s) => ids.includes(s.id));
  if (squads.length === 0) return;
  const refreshed = refreshOwn(context, clock(context), squads);
  const results = await Promise.all(squads.map((s) => exchangeAll(context, s.id)));
  const ended = endOrphans(context.store.state);
  if (refreshed || ended || results.includes(true)) await trySave(context);
}

export const syncSquads = (context: PeerContext) =>
  syncThese(context, context.store.state.squads.map((s) => s.id));

/** For right after something changed, like joining. */
export const syncSquad = (context: PeerContext, squadId: string) => syncThese(context, [squadId]);
