// Answers what other computers ask outside a coding session: quotas, the ledger and squads.
import { mayUseGrant } from "../domain/direct";
import { isRemoved, isSignedBy, mergeRemovals, mergeSquad } from "../domain/squad";
import type { Channel } from "../net/channel";
import type { Grant, PersistedState, Squad } from "../types";
import { safeEqual, withTimeout } from "../util";
import { controlRequest, MAX_CONTROL_LINE, type ControlRequest, type ControlResponse } from "../wire";
import { MAX_SYNC_MEMBERS, PEER_TIMEOUT_MS } from "./client";
import { clock, trySave, type PeerContext } from "./context";
import { hearAnswer, takeOffer } from "./direct";
import { hearAsk } from "./more";
import { countWrongGuess, isLockedOut, LOCKED_OUT } from "./guard";
import { recordsFor, takeRecords } from "./ledger";
import { notePlans, ownPlans } from "./plans";
import { isMember, judgeForFriend, memberOf, refreshOwn } from "./shares";

type Request<T extends ControlRequest["type"]> = Extract<ControlRequest, { type: T }>;
type Refusal = Extract<ControlResponse, { type: "error" }>;

const refusal = (code: Refusal["code"], message: string): Refusal => ({ type: "error", code, message });
// The same words whether the id or the secret was wrong, so neither can be found out alone.
const unknownGrant = () => refusal("unknownGrant", "invalid grant or secret");
const notMember = () => refusal("notMember", "not in that squad");

const findGrant = (state: PersistedState, id: string, secret: string): Grant | undefined =>
  state.issuedGrants.find((grant) => grant.id === id && safeEqual(grant.secret, secret));

const findSquad = (state: PersistedState, id: string, secret: string): Squad | undefined =>
  state.squads.find((squad) => squad.id === id && safeEqual(squad.secret, secret));

export async function answerControl(channel: Channel, context: PeerContext): Promise<void> {
  const raw = await withTimeout(
    channel.receive(MAX_CONTROL_LINE),
    PEER_TIMEOUT_MS,
    "A friend's computer connected and sent nothing",
  );
  if (raw === null) return;
  const request = controlRequest.safeParse(raw);
  const answer = request.success
    ? await respond(context, channel.peerId, request.data)
    : refusal("badRequest", "TokenShare couldn't understand that request.");
  await withTimeout(channel.send(answer), PEER_TIMEOUT_MS, "A friend's computer stopped listening");
}

async function respond(context: PeerContext, peerId: string, request: ControlRequest): Promise<ControlResponse> {
  const now = clock(context);
  if (isLockedOut(context.store, peerId, now)) return refusal("other", LOCKED_OUT);
  switch (request.type) {
    case "pingQuota":
      return answerPing(context, peerId, request, now);
    case "gossipSync":
      return answerGossip(context, peerId, request, now);
    case "squadSync":
      return answerSquad(context, peerId, request, now);
    case "offerShare":
      return answerOffered(context, peerId, request, now);
    case "answerShare":
      return (await hearAnswer(context, peerId, request.offerId, request.accept))
        ? { type: "offerAnswer", answer: request.accept ? "accepted" : "declined" }
        : unknownGrant();
    case "chatChoice":
      return answerChoice(context, peerId, request, now);
    case "askMore": {
      const grant = findGrant(context.store.state, request.grantId, request.secret);
      if (!grant) countWrongGuess(context.store, peerId, `${request.grantId} ${request.secret}`, now);
      const answer = grant && (await hearAsk(context, peerId, grant, request.askId));
      return answer ? { type: "moreAnswer", answer } : unknownGrant();
    }
  }
}

async function answerChoice(context: PeerContext, peerId: string, { grantId, secret, choice }: Request<"chatChoice">, now: number): Promise<ControlResponse> {
  const { store, chats } = context;
  // Whoever is on the other end of this connection may always take back their own chats, even once the share is over.
  if (choice.share) {
    const grant = findGrant(store.state, grantId, secret);
    if (!grant) countWrongGuess(store, peerId, `${grantId} ${secret}`, now);
    if (!grant || !mayUseGrant(store.state, grant, peerId)) return unknownGrant();
  }
  await chats?.hear(peerId, choice);
  return { type: "noted" };
}

function answerPing(context: PeerContext, peerId: string, request: Request<"pingQuota">, now: number): ControlResponse {
  const { store } = context;
  const grant = findGrant(store.state, request.grantId, request.secret);
  if (!grant) {
    countWrongGuess(store, peerId, `${request.grantId} ${request.secret}`, now);
    return unknownGrant();
  }
  if (!mayUseGrant(store.state, grant, peerId)) return unknownGrant();
  return { type: "quota", quota: judgeForFriend(store, grant, now).quota };
}

async function answerGossip(
  context: PeerContext,
  peerId: string,
  { auth, records }: Request<"gossipSync">,
  now: number,
): Promise<ControlResponse> {
  const { store, network } = context;
  let squad: Squad | null = null;
  if (auth.kind === "grant") {
    const grant = findGrant(store.state, auth.grantId, auth.secret);
    if (!grant) {
      countWrongGuess(store, peerId, `${auth.grantId} ${auth.secret}`, now);
      return unknownGrant();
    }
    // Stopping a share ends the relationship, so nothing more is taken from them.
    if (grant.revoked || !mayUseGrant(store.state, grant, peerId)) return unknownGrant();
  } else {
    const found = findSquad(store.state, auth.squadId, auth.secret);
    if (!found) {
      countWrongGuess(store, peerId, `${auth.squadId} ${auth.secret}`, now);
      return notMember();
    }
    if (!isMember(found, peerId)) return notMember();
    squad = found;
  }
  const added = takeRecords(store.state, network.id, peerId, squad, records, now);
  const answer = recordsFor(store.state, network.id, peerId, squad);
  if (added) await trySave(context);
  return { type: "gossipAck", records: answer };
}

async function answerSquad(
  context: PeerContext,
  peerId: string,
  { squadId, secret, members, removed, plans }: Request<"squadSync">,
  now: number,
): Promise<ControlResponse> {
  const { store, network } = context;
  const squad = findSquad(store.state, squadId, secret);
  if (!squad) {
    countWrongGuess(store, peerId, `${squadId} ${secret}`, now);
    return notMember();
  }
  // Nobody reads a squad without showing up in it.
  const claim = Object.hasOwn(members, peerId) ? members[peerId] : undefined;
  if (Object.keys(members).length > MAX_SYNC_MEMBERS || !claim || !isSignedBy(squad.id, peerId, claim)) {
    return refusal("badRequest", "TokenShare couldn't check who you are in that squad.");
  }
  const own = memberOf(squad, network.id);
  if (own?.left) {
    return { type: "squad", members: { [network.id]: own }, plans: [] };
  }
  const known = memberOf(squad, peerId);
  const previousKnown = known ? { ...known } : null;
  if (known?.left && !claim.left) {
    // Their own goodbye stands until they sign something newer. One that was only guessed at
    // (see markGone) gives way to their own word.
    const guessed = !isSignedBy(squad.id, peerId, known);
    const at = Date.parse(claim.updatedAt);
    const was = Date.parse(known.updatedAt) || 0;
    if (!(at > was || (guessed && at >= was))) {
      return refusal("other", "You left this squad. Ask someone in it for a new code.");
    }
    if (guessed) squad.members[peerId] = { ...known, sig: "" };
  }
  let changed = refreshOwn(context, now, [squad]);
  changed = mergeSquad(squad, network.id, members, now) || changed;
  changed = mergeRemovals(squad, network.id, removed, now, undefined, network.sign) || changed;
  const gone = memberOf(squad, peerId)?.left === true;
  if (!gone && !isMember(squad, peerId)) {
    const removal = squad.removed && Object.hasOwn(squad.removed, peerId) ? squad.removed[peerId] : undefined;
    const peerRecord = memberOf(squad, peerId);
    const removedClaim = removal && peerRecord && isRemoved(squad, peerId, peerRecord);
    if (previousKnown) squad.members[peerId] = previousKnown;
    if (removedClaim && removal) {
      // Send only their own removal record so an active computer that was removed offline can self-heal.
      return { type: "squad", members: {}, removed: { [peerId]: removal }, plans: [] };
    }
    return refusal("other", "That squad has no room for you, or your computer's clock is wrong.");
  }
  if (!gone) {
    store.reached.set(peerId, true);
    notePlans(store, peerId, plans, now);
  }
  if (changed) await trySave(context);
  // Someone saying goodbye needs nothing back.
  return gone
    ? { type: "squad", members: {}, plans: [] }
    : {
        type: "squad",
        members: squad.members,
        ...(squad.removed && Object.keys(squad.removed).length > 0 ? { removed: squad.removed } : {}),
        plans: ownPlans(store, now),
      };
}

/** Shares from someone in a group. Only people both computers know are in it can offer any. */
async function answerOffered(
  context: PeerContext,
  peerId: string,
  request: Request<"offerShare">,
  now: number,
): Promise<ControlResponse> {
  const squad = findSquad(context.store.state, request.squadId, request.secret);
  if (!squad) {
    countWrongGuess(context.store, peerId, `${request.squadId} ${request.secret}`, now);
    return notMember();
  }
  if (!isMember(squad, peerId)) return notMember();
  const answer = await takeOffer(context, peerId, request);
  // Not "badRequest", which is how a version too old for offers answers.
  return answer ? { type: "offerAnswer", answer } : refusal("other", "TokenShare couldn't take that share.");
}
