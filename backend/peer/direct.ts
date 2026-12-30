// Getting shares to the people in a group they were sent to, and keeping the ones sent here.
// The sender repeats an offer until it is answered, so either computer can be off at any point.
import { posesAsEntry } from "../domain/choice";
import { directEntries, entryId, groupMember, hasEnded, noteAnswer, recipientOf } from "../domain/direct";
import { isLive } from "../domain/grant";
import { MAX_ADDRS, type BorrowedGrant, type Grant, type Offer, type PersistedState } from "../types";
import { nowIso, shortName } from "../util";
import type { ControlRequest } from "../wire";
import { answerShare, memberAddr, offerShare, PeerError, pingQuota } from "./client";
import { clock, connectT3, trySave, type PeerContext } from "./context";
import { freshTicket, memberOf } from "./shares";

const MAX_OFFERS_EACH = 32;

/* Sending */

/** Everything sent together with `grant`, as the person it is for gets it. */
function offerOf(context: PeerContext, grants: Grant[]): Pick<Offer, "id" | "startSecs" | "items"> {
  const { store, network } = context;
  const addr = network.addr();
  return {
    id: grants[0].codeId ?? grants[0].id,
    startSecs: grants[0].direct!.startSecs,
    items: grants.map((grant) => ({
      tool: store.state.localProviders.find((p) => p.id === grant.localProviderId)?.displayName ?? grant.label,
      ticket: {
        version: 1,
        grantId: grant.id,
        providerInstanceId: grant.providerInstanceId,
        displayName: grant.label,
        lenderName: grant.lenderName,
        lenderNodeId: network.id,
        lenderRelayUrl: addr.relayUrl,
        lenderDirectAddrs: addr.directAddrs.slice(0, MAX_ADDRS),
        secret: grant.secret,
        policy: grant.policy,
      },
    })),
  };
}

/** Offers every unanswered share again. `only` limits it to what was just sent. */
export async function deliverOffers(context: PeerContext, only?: string): Promise<void> {
  const { store, network, log } = context;
  const now = clock(context);
  const codes = new Map<string, Grant[]>();
  for (const grant of store.state.issuedGrants) {
    const id = grant.codeId ?? grant.id;
    if (!grant.direct || !isLive(grant, now) || (only && id !== only)) continue;
    codes.set(id, [...(codes.get(id) ?? []), grant]);
  }
  let changed = false;
  const send = async (grants: Grant[], peerId: string) => {
    const { squadId } = grants[0].direct!;
    // The group it was sent in, or any other you still share.
    const squad = [...store.state.squads]
      .sort((a, b) => Number(b.id === squadId) - Number(a.id === squadId))
      .find((one) => memberOf(one, peerId)?.left === false);
    const member = squad && memberOf(squad, peerId);
    if (!squad || !member) return;
    let answer: "asked" | "accepted" | "declined" | "outdated";
    try {
      answer = await offerShare(network, memberAddr(peerId, member), squad, offerOf(context, grants));
    } catch (error) {
      if (!(error instanceof PeerError)) return;
      // An app from before 0.4.2 can't read an offer.
      if (error.code !== "badRequest") return log.info(`${member.name} couldn't take a share: ${error.message}`);
      answer = "outdated";
    }
    const current = store.state.issuedGrants.find((one) => one.id === grants[0].id);
    // They may have answered over their own connection (or the grant ended) while this was on its way.
    const known = current && recipientOf(current, peerId)?.answer;
    if (!current || !isLive(current, clock(context)) || known === "accepted" || known === "declined") return;
    if (noteAnswer(store.state, current, peerId, answer, clock(context))) changed = true;
  };
  await Promise.all(
    [...codes.values()].flatMap((grants) =>
      grants[0].direct!.to
        .filter((to) => to.answer !== "accepted" && to.answer !== "declined")
        .map((to) => send(grants, to.peerId)),
    ),
  );
  if (changed) await trySave(context);
}

/** Someone answered an offer. False when there is nothing here for them to answer. */
export async function hearAnswer(context: PeerContext, peerId: string, offerId: string, accept: boolean): Promise<boolean> {
  const { store } = context;
  const now = clock(context);
  const grant = store.state.issuedGrants.find(
    (one) => (one.codeId ?? one.id) === offerId && isLive(one, now) && !!recipientOf(one, peerId),
  );
  if (!grant || groupMember(store.state, peerId) === null) return false;
  if (accept && recipientOf(grant, peerId)?.answer === "declined") return false;
  if (noteAnswer(store.state, grant, peerId, accept ? "accepted" : "declined", now)) await trySave(context);
  return true;
}

/** Ends shares that only went to people you no longer share a group with. True if any did. */
export function endOrphans(state: PersistedState): boolean {
  let changed = false;
  for (const grant of state.issuedGrants) {
    if (!grant.direct || grant.revoked) continue;
    if (grant.direct.to.some((to) => groupMember(state, to.peerId) !== null)) continue;
    grant.revoked = true;
    changed = true;
  }
  return changed;
}

/* Receiving */

type OfferRequest = Extract<ControlRequest, { type: "offerShare" }>;

/** Keeps shares sent here. They wait for a yes unless the same tools of theirs already got one. */
export async function takeOffer(
  context: PeerContext,
  peerId: string,
  request: OfferRequest,
): Promise<"asked" | "accepted" | "declined" | null> {
  const { state } = context.store;
  const { offerId: id, squadId, startSecs } = request;
  const items = request.items.map(({ ticket, tool }) => ({ ticket, tool: shortName(tool) }));
  if (items.some(({ ticket, tool }) => ticket.lenderNodeId !== peerId || !tool)) return null;
  const grantIds = new Set(items.map(({ ticket }) => ticket.grantId));
  if (grantIds.size !== items.length || [...grantIds].some(posesAsEntry)) return null;
  // Nobody can stand in for a share somebody else gave.
  const held = state.borrowedGrants.filter(({ ticket }) => grantIds.has(ticket.grantId));
  if (held.some(({ ticket }) => ticket.lenderNodeId !== peerId)) return null;
  if (held.length === items.length) return "accepted";

  const known = state.offers.find((offer) => offer.id === id);
  if (known && known.lenderPeerId !== peerId) return null;
  if (known?.declined) {
    state.offers = state.offers.filter((offer) => offer !== known);
    await trySave(context);
    return "declined";
  }
  if (!known && state.offers.filter((offer) => offer.lenderPeerId === peerId).length >= MAX_OFFERS_EACH) return null;
  const offer: Offer = {
    id,
    squadId,
    lenderPeerId: peerId,
    startSecs,
    receivedAt: known?.receivedAt ?? nowIso(clock(context)),
    items,
  };
  if (items.every(({ tool }) => state.accepted.some((one) => one.peerId === peerId && one.tool === tool))) {
    keepOffer(context, offer);
    await trySave(context);
    void connectT3(context);
    return "accepted";
  }
  if (known) state.offers[state.offers.indexOf(known)] = offer;
  else state.offers.push(offer);
  if (JSON.stringify(known) !== JSON.stringify(offer)) await trySave(context);
  return "asked";
}

/** Turns an offer into tools this computer can use. */
function keepOffer(context: PeerContext, offer: Offer): BorrowedGrant[] {
  const { state } = context.store;
  const lenderName = groupMember(state, offer.lenderPeerId)?.name || offer.items[0].ticket.lenderName;
  const kept = offer.items.map(({ ticket, tool }): BorrowedGrant => {
    // What it is called and where it goes in T3 Code are this computer's to decide.
    const providerInstanceId = entryId(offer.lenderPeerId, tool);
    const displayName = `${lenderName}'s ${tool}`;
    const latest = freshTicket(state, ticket);
    return {
      ticket: { ...latest, providerInstanceId, displayName, lenderName },
      quota: {
        grantId: ticket.grantId,
        providerInstanceId,
        displayName,
        policyMode: ticket.policy.mode,
        usedPercent: 0,
        lenderRemainingPct: null,
        lenderFloorPct: ticket.policy.lenderMinRemainingPct,
        resetsAt: null,
        online: true,
        paused: false,
        revoked: false,
        planShare: ticket.policy.planShare,
        expiresAt: ticket.policy.expiresAt,
      },
      t3Configured: false,
      addedAt: nowIso(clock(context)),
      direct: { tool, squadId: offer.squadId },
    };
  });
  const ids = new Set(kept.map(({ ticket }) => ticket.grantId));
  state.borrowedGrants = [...state.borrowedGrants.filter(({ ticket }) => !ids.has(ticket.grantId)), ...kept];
  state.offers = state.offers.filter((one) => one.id !== offer.id);
  for (const { tool } of offer.items) {
    if (!state.accepted.some((one) => one.peerId === offer.lenderPeerId && one.tool === tool)) {
      state.accepted.push({ peerId: offer.lenderPeerId, tool });
    }
  }
  return kept;
}

/** Says yes or no to an offer. Works while the sender is away: they hear the next time they offer it. */
export async function answerOffer(context: PeerContext, offerId: string, accept: boolean): Promise<void> {
  const { store, network } = context;
  const find = () => store.state.offers.find((one) => one.id === offerId && !one.declined);
  const offer = find();
  if (!offer) throw new Error("That share isn't on offer any more.");
  const member = groupMember(store.state, offer.lenderPeerId);
  let told = false;
  try {
    if (member) {
      await answerShare(network, memberAddr(offer.lenderPeerId, member), offerId, accept);
      told = true;
    }
  } catch (error) {
    if (error instanceof PeerError && error.code === "unknownGrant") {
      store.state.offers = store.state.offers.filter((one) => one.id !== offerId);
      await store.save();
      if (accept) throw new Error(`${member!.name} has taken that share back.`);
      return;
    }
  }
  const current = find();
  if (!current) return;
  if (accept) {
    keepOffer(context, current);
    if (told) await refreshDirect(context, current);
  } else if (told) store.state.offers = store.state.offers.filter((one) => one !== current);
  else current.declined = true;
  await store.save();
  if (accept) await connectT3(context);
}

/** Asks what is left and when it ends, now that the clock has started. */
async function refreshDirect(context: PeerContext, offer: Offer): Promise<void> {
  await Promise.all(
    offer.items.map(async ({ ticket }) => {
      const find = () => context.store.state.borrowedGrants.find((one) => one.ticket.grantId === ticket.grantId);
      const kept = find();
      const quota = kept && (await pingQuota(context.network, kept.ticket).catch(() => null));
      const current = find();
      if (quota && current) current.quota = { ...quota, displayName: current.ticket.displayName };
    }),
  );
}

/** Drops offers that were taken back or have ended, and shares there is no way to use again. */
export async function tidyReceived(context: PeerContext): Promise<void> {
  const { store, network } = context;
  const snapshot = () =>
    JSON.stringify([
      store.state.offers,
      store.state.borrowedGrants.map((one) => ({
        id: one.ticket.grantId,
        relay: one.ticket.lenderRelayUrl,
        addrs: one.ticket.lenderDirectAddrs,
        name: one.ticket.lenderName,
      })),
      Object.keys(store.state.lastUsed).sort(),
    ]);
  const before = snapshot();
  const gone = new Set<string>();
  await Promise.all(
    store.state.offers.map(async (offer) => {
      if (groupMember(store.state, offer.lenderPeerId) === null) return gone.add(offer.id);
      try {
        const quota = await pingQuota(network, freshTicket(store.state, offer.items[0].ticket));
        if (quota.revoked) gone.add(offer.id);
      } catch (error) {
        if (error instanceof PeerError && error.code === "unknownGrant") gone.add(offer.id);
      }
    }),
  );
  const now = clock(context);
  const { state } = store;
  state.offers = state.offers.filter(({ id, items }) => {
    const ends = items.map(({ ticket }) => ticket.policy.expiresAt);
    return !gone.has(id) && !ends.every((at) => at !== null && Date.parse(at) <= now);
  });
  state.borrowedGrants = state.borrowedGrants.filter((borrowed) => {
    if (!borrowed.direct) return true;
    if (groupMember(state, borrowed.ticket.lenderNodeId) === null) return false;
    const ends = borrowed.quota.expiresAt ?? borrowed.ticket.policy.expiresAt;
    if (ends !== null && Date.parse(ends) <= now) return false;
    return !hasEnded(borrowed, now) || borrowed.unknownToLender === true;
  });
  for (const { direct, ticket } of state.borrowedGrants) {
    const member = direct && groupMember(state, ticket.lenderNodeId);
    if (!member) continue;
    // Their group record has where they are now, which can be newer than what the share came with.
    ticket.lenderRelayUrl = member.relayUrl ?? ticket.lenderRelayUrl;
    if (member.directAddrs.length > 0) ticket.lenderDirectAddrs = [...member.directAddrs];
    ticket.lenderName = member.name || ticket.lenderName;
  }
  const entries = directEntries(state, now);
  for (const id of Object.keys(state.lastUsed)) if (!entries.has(id)) delete state.lastUsed[id];
  if (snapshot() !== before) await trySave(context);
}

