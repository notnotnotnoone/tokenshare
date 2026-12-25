// Swapping ledger records after a session, and checking a squad pool's live capacity without
// changing what the window remembers.
import { isSignedBy, pickShare as pickFromRefs, type ShareRef } from "../domain/squad";
import { gossipSync, pingQuota, PEER_TIMEOUT_MS, ticketAddr } from "../peer/client";
import { recordsFor, takeRecords } from "../peer/ledger";
import { memberOf, refreshOwn } from "../peer/shares";
import { liveSquad, squadForPool } from "../app/squads";
import type { BorrowedQuota, GrantTicket, MemberRecord, SharedSlice } from "../types";
import type { Runtime } from "./context";

/** Swaps ledger records with the computer behind a borrowed ticket or squad pool share. */
export async function gossipWithTicket(runtime: Runtime, ticket: GrantTicket): Promise<void> {
  const { store, network } = runtime;
  const auth = { kind: "grant" as const, grantId: ticket.grantId, secret: ticket.secret };
  const sent = recordsFor(store.state, network.id, ticket.lenderNodeId, null);
  const theirs = await gossipSync(network, ticketAddr(ticket), auth, sent);
  const added = takeRecords(store.state, network.id, ticket.lenderNodeId, null, theirs, runtime.now());
  if (added > 0) await store.save();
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

const usable = (quota: BorrowedQuota): boolean =>
  quota.online && !quota.revoked && quota.paused !== true && quota.usedPercent < 100;

/**
 * Picks whose share in a squad pool is usable and returns the quota that computer just reported.
 * Asks every candidate once, and never saves `lastUsed`, so checks stay read-only.
 */
export async function pickPoolForCheck(
  runtime: Runtime,
  pool: string,
): Promise<{ quota: BorrowedQuota } | { error: string } | null> {
  const { store, network } = runtime;
  const squad = squadForPool(store.state.squads, pool);
  if (!squad) return null;
  const now = runtime.now();
  const me = network.id;
  const before = memberOf(squad, me);
  if (!before || before.left || !isSignedBy(squad.id, me, before)) {
    refreshOwn(runtime.peer, now, [squad]);
  }
  const own = memberOf(squad, me);
  if (!own || own.left) return { error: `You're not in ${squad.name} any more.` };
  const quotas = new Map<string, BorrowedQuota>();
  const ask = async (ref: ShareRef): Promise<number | null> => {
    const id = ref.share.grantId;
    const cached = quotas.get(id);
    if (cached) return usable(cached) ? cached.usedPercent : null;
    const ticket = poolTicket(pool, ref.peerId, ref.member, ref.share);
    try {
      const quota = await pingQuota(network, ticket, PEER_TIMEOUT_MS);
      if (!usable(quota)) return null;
      quotas.set(id, quota);
      return quota.usedPercent;
    } catch {
      return null;
    }
  };
  const working = { ...squad, lastUsed: { ...squad.lastUsed }, members: { ...liveSquad(store, squad).members } };
  const result = await pickFromRefs(working, me, pool, now, ask);
  if (!result.ok) return { error: result.message };
  const chosen = result.choice;
  let quota = quotas.get(chosen.share.grantId);
  if (!quota) {
    try {
      quota = await pingQuota(network, poolTicket(pool, chosen.peerId, chosen.member, chosen.share), PEER_TIMEOUT_MS);
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
    if (!usable(quota)) {
      return { error: `Nobody in ${squad.name} is online with anything left to share. Try again later.` };
    }
  }
  return { quota };
}
