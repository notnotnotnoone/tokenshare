// What this computer says about what it lends: to one friend, and to each of its squads.
import { borrowedPercent, isLive, judgeGrant, type DenyReason, type JudgedGrant } from "../domain/grant";
import { isSignedBy, updateOwn } from "../domain/squad";
import { isReadingCurrent, remainingNow } from "../quota/readings";
import type { Store } from "../store";
import type { Grant, MemberRecord, PersistedState, SharedSlice, ShareStop, Squad } from "../types";
import type { PeerContext } from "./context";

/** Judges a grant on the lender's current plan numbers. Old readings count as unknown. */
export function judgeForFriend(store: Store, grant: Grant, now: number): JudgedGrant {
  const { state } = store;
  const last = store.quotaReadings.get(grant.localProviderId);
  return judgeGrant({
    grant,
    allGrants: state.issuedGrants,
    lendingEnabled: state.lendingEnabled,
    lenderRemainingPct: (last ? remainingNow(last, now) : null) ?? state.lenderRemainingPct,
    reading: last && isReadingCurrent(last, now) ? last : null,
    now,
  });
}

export const memberOf = (squad: Squad, peerId: string): MemberRecord | undefined =>
  Object.hasOwn(squad.members, peerId) ? squad.members[peerId] : undefined;

/** In the squad by their own signed word. */
export function isMember(squad: Squad, peerId: string): boolean {
  const record = memberOf(squad, peerId);
  return !!record && !record.left && isSignedBy(squad.id, peerId, record);
}

/** A squad share's secret travels to every member, so it also takes being one to use it. */
export function mayUseGrant(state: PersistedState, grant: Grant, peerId: string): boolean {
  if (grant.squadId === null) return true;
  const squad = state.squads.find((candidate) => candidate.id === grant.squadId);
  return !!squad && isMember(squad, peerId);
}

const STOPS: Partial<Record<DenyReason["kind"], ShareStop>> = {
  lendingPaused: "paused",
  planUsedUp: "planEmpty",
  planEmpty: "planEmpty",
  planUnreadable: "unreadable",
  usageUnreadable: "unreadable",
};

/** What this computer has in one squad's pool right now. */
export function ownShares(store: Store, squadId: string, now: number): SharedSlice[] {
  const { state, activeSessions } = store;
  return state.issuedGrants
    .filter((grant) => grant.squadId === squadId && isLive(grant, now))
    .flatMap((grant) => {
      const provider = state.localProviders.find((p) => p.id === grant.localProviderId && p.enabled);
      if (!provider) return [];
      const { decision, quota } = judgeForFriend(store, grant, now);
      const stopped = decision.allowed ? null : (STOPS[decision.reason.kind] ?? "used");
      const counted = stopped === null || stopped === "planEmpty";
      return [
        {
          grantId: grant.id,
          secret: grant.secret,
          tool: provider.displayName,
          planShare: grant.policy.planShare,
          maxCostUsd: grant.policy.maxCostUsd,
          expiresAt: grant.policy.expiresAt,
          usedPercent: quota.usedPercent,
          ownerUsedPercent: counted ? Math.max(0, quota.usedPercent - borrowedPercent(grant, now)) : 0,
          stopped,
          users: activeSessions
            .filter((session) => session.grantId === grant.id)
            .map((s) => ({ peerId: s.borrowerPeerId, name: s.borrowerName, since: s.startedAt })),
          resetsAt: quota.resetsAt,
        },
      ];
    });
}

/** Writes down and signs what this computer has to say in each squad now. True if it changed. */
export function refreshOwn(context: PeerContext, now: number, squads = context.store.state.squads): boolean {
  const { store, network } = context;
  const addr = network.addr();
  const direct = [...addr.directAddrs].sort();
  let changed = false;
  for (const squad of squads) {
    const known = memberOf(squad, network.id);
    const record: MemberRecord = {
      name: store.state.displayName,
      // A network blip must not wipe the addresses friends last reached this computer on.
      relayUrl: addr.relayUrl ?? known?.relayUrl ?? null,
      directAddrs: direct.length ? direct : (known?.directAddrs ?? []),
      shares: ownShares(store, squad.id, now),
      left: false,
      updatedAt: "",
      sig: "",
    };
    changed = updateOwn(squad, network.id, record, now, network.sign) || changed;
  }
  return changed;
}
