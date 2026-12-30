// Squads on this computer: creating, inviting, joining and leaving. What people in them send each
// other is in direct.ts.
import type { Squad as SquadView } from "../../src/types";
import { groupKey } from "../lender/extras";
import { endOrphans } from "../peer/direct";
import { leaveSquad as markLeft, newSquad, presentMembers, removeMember as markRemoved } from "../domain/squad";
import { encodeSquadInvite } from "../domain/ticket";
import { memberAddr, squadSync } from "../peer/client";
import type { PeerContext } from "../peer/context";
import { plansOf } from "../peer/plans";
import { memberOf, refreshOwn } from "../peer/shares";
import { syncSquad } from "../peer/sync";
import type { Store } from "../store";
import { MAX_ADDRS, type MemberRecord, type Squad, type SquadInvite } from "../types";
import { safeEqual, withTimeout } from "../util";
import { clock, warnOnce, type AppContext } from "./context";
import { cleanupUsageSourceIfIdle, connectDirectT3 } from "./t3";

const GONE = "That squad no longer exists here.";

/** Whether tools from people in a squad go into T3 Code by themselves. */
export function setT3Allowed(store: Store, squadId: string, allowed: boolean): void {
  const squad = store.state.squads.find((candidate) => candidate.id === squadId);
  if (!squad) return;
  if (allowed) delete squad.t3OptOut;
  else squad.t3OptOut = true;
}

/** What this computer's app actions use to talk to other computers. */
export function peerContextFor(context: AppContext): PeerContext {
  return {
    store: context.store,
    network: context.network,
    log: context.log,
    now: context.now,
    connectT3: () => connectDirectT3(context),
  };
}

function buildSquadView(context: AppContext, squad: Squad): SquadView {
  const me = context.network.id;
  return {
    id: squad.id,
    name: squad.name,
    members: [
      { peerId: me, name: context.store.state.displayName, online: true },
      ...presentMembers(squad)
        .filter(([peer]) => peer !== me)
        .map(([peer, { name }]) => {
          const said = plansOf(context.store, peer, clock(context));
          return {
            peerId: peer,
            name,
            online: context.store.reached.get(peer) === true,
            plans: said?.plans ?? [],
            plansAt: said ? new Date(said.at).toISOString() : null,
          };
        }),
    ],
  };
}

export function squadViews(context: AppContext): SquadView[] {
  return context.store.state.squads.map((squad) => buildSquadView(context, squad));
}

function viewOf(context: AppContext, squadId: string): SquadView {
  const squad = context.store.state.squads.find((candidate) => candidate.id === squadId);
  if (!squad) throw new Error(GONE);
  return buildSquadView(context, squad);
}

/** The name can be empty: it is then shown as the people in it. */
export async function createSquad(context: AppContext, name: string): Promise<SquadView> {
  const squad = newSquad(typeof name === "string" ? name : "");
  const { store } = context;
  store.state.squads.push(squad);
  refreshOwn(peerContextFor(context), clock(context));
  try {
    await store.save();
  } catch (error) {
    store.state.squads = store.state.squads.filter((one) => one.id !== squad.id);
    throw error;
  }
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
  setT3Allowed(store, invite.squadId, autoConfigureT3 !== false);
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

/** Removes an offline or dead member from a squad; they rejoin automatically if they return with a newer record. */
export async function removeSquadMember(context: AppContext, squadId: string, peerId: string): Promise<void> {
  const { store, network } = context;
  const squad = store.state.squads.find((one) => one.id === squadId);
  if (!squad) throw new Error(GONE);
  if (peerId === network.id) throw new Error("Use Leave squad to remove yourself.");
  const hadRemoved = squad.removed !== undefined;
  const prevRemoved = squad.removed && Object.hasOwn(squad.removed, peerId) ? squad.removed[peerId] : undefined;
  if (!markRemoved(squad, network.id, peerId, clock(context), network.sign)) return;
  const unrevoked = store.state.issuedGrants.filter((grant) => grant.direct && !grant.revoked);
  endOrphans(store.state);
  const flipped = unrevoked.filter((grant) => grant.revoked);
  try {
    await store.save();
  } catch (error) {
    if (prevRemoved !== undefined && squad.removed) squad.removed[peerId] = prevRemoved;
    else if (squad.removed) {
      delete squad.removed[peerId];
      if (!hadRemoved && Object.keys(squad.removed).length === 0) delete squad.removed;
    }
    for (const grant of flipped) grant.revoked = false;
    throw error;
  }
  void syncSquad(peerContextFor(context), squadId).catch((error) =>
    context.log.warn("Couldn't share squad member removal yet", error),
  );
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
  const prevOwn = Object.hasOwn(squad.members, me) ? squad.members[me] : undefined;
  const key = groupKey(squadId);
  const hadExtras = Object.hasOwn(state.extras, key);
  const prevExtras = state.extras[key];
  const prevOffers = state.offers;
  const prevBorrowed = state.borrowedGrants;
  const unrevoked = state.issuedGrants.filter((grant) => grant.direct && !grant.revoked);

  markLeft(squad, me, now, network.sign);
  state.squads.splice(at, 1);
  delete state.extras[key];
  // Shares carry on with anyone you are still in another squad with.
  endOrphans(state);
  const flipped = unrevoked.filter((grant) => grant.revoked);
  const still = new Set(state.squads.flatMap((one) => presentMembers(one).map(([peer]) => peer)));
  state.offers = state.offers.filter((offer) => still.has(offer.lenderPeerId));
  state.borrowedGrants = state.borrowedGrants.filter(({ direct, ticket }) => !direct || still.has(ticket.lenderNodeId));
  // Remove legacy entries in T3 Code before dropping the squad from disk so transient errors don't orphan them.
  await connectDirectT3(context, [squad]);
  try {
    await store.save();
  } catch (error) {
    if (prevOwn !== undefined) Object.defineProperty(squad.members, me, { value: prevOwn, enumerable: true, writable: true, configurable: true });
    else delete squad.members[me];
    state.squads.splice(Math.min(at, state.squads.length), 0, squad);
    if (hadExtras) state.extras[key] = prevExtras;
    else delete state.extras[key];
    state.offers = prevOffers;
    state.borrowedGrants = prevBorrowed;
    for (const grant of flipped) grant.revoked = false;
    throw error;
  }
  if (others.length > 0) {
    const goodbyes = others.map(([peer, member]) =>
      squadSync(network, memberAddr(peer, member), squad, 3_000).catch(() => undefined),
    );
    await withTimeout(Promise.all(goodbyes), 3_000, "Leaving timed out").catch(() => undefined);
  }
  await cleanupUsageSourceIfIdle(context, clock(context));
}
