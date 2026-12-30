// What this computer says about what it lends, and about itself in each of its groups.
import { groupMember } from "../domain/direct";
import { judgeGrant, type JudgedGrant } from "../domain/grant";
import { isRemoved, isSignedBy, updateOwn } from "../domain/squad";
import { isReadingCurrent, remainingNow } from "../quota/readings";
import type { Store } from "../store";
import type { Grant, GrantTicket, MemberRecord, PersistedState, Squad } from "../types";
import type { PeerContext } from "./context";

/** A ticket carrying the lender's latest squad address and name when we share a group with them. */
export function freshTicket(state: PersistedState, ticket: GrantTicket): GrantTicket {
  const member = groupMember(state, ticket.lenderNodeId);
  if (!member) return ticket;
  return {
    ...ticket,
    lenderRelayUrl: member.relayUrl ?? ticket.lenderRelayUrl,
    lenderDirectAddrs: member.directAddrs.length > 0 ? [...member.directAddrs] : ticket.lenderDirectAddrs,
    lenderName: member.name || ticket.lenderName,
  };
}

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
  return !!record && !record.left && !isRemoved(squad, peerId, record) && isSignedBy(squad.id, peerId, record);
}

/** Writes down and signs what this computer has to say in each squad now. True if it changed. */
export function refreshOwn(context: PeerContext, now: number, squads = context.store.state.squads): boolean {
  const { store, network } = context;
  const addr = network.addr();
  const direct = [...addr.directAddrs].sort();
  let changed = false;
  for (const squad of squads) {
    const known = memberOf(squad, network.id);
    // Never resurrect our own signed goodbye if a squad hasn't been removed yet.
    if (known?.left) continue;
    const record: MemberRecord = {
      name: store.state.displayName,
      // A network blip must not wipe the addresses friends last reached this computer on.
      relayUrl: addr.relayUrl ?? known?.relayUrl ?? null,
      directAddrs: direct.length ? direct : (known?.directAddrs ?? []),
      // Only pools used these. The field stays because older versions sign and check it.
      shares: [],
      left: false,
      updatedAt: "",
      sig: "",
    };
    changed = updateOwn(squad, network.id, record, now, network.sign) || changed;
  }
  return changed;
}
