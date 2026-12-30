// Running a chat from one of the "Squad" entries: whose share it goes to, and who has it when it is opened again.
import type { SquadChoice } from "../../src/types";
import { canTake, choices, personOf, rank, trimChats, whyNot, type Candidate } from "../domain/choice";
import { hasEnded } from "../domain/direct";
import type { OwnTurns } from "../history/own";
import { plansOf } from "../peer/plans";
import { refreshQuota } from "../peer/sync";
import type { Store } from "../store";
import type { PersistedState } from "../types";
import { nowIso, withTimeout } from "../util";
import { clock, type AppContext } from "./context";
import { peerContextFor } from "./squads";

/** How long a new chat waits to hear what people have left. */
const ASK_MS = 5_000;
/** A share that was just picked counts as in use this long, or until its first message is done. */
const HELD_MS = 60_000;

export type ChoiceContext = AppContext & { readonly own?: OwnTurns };
export type SquadChat = PersistedState["squadChats"][string];

/** Shares picked a moment ago, so two chats opened together don't land on the same person. */
const held = new WeakMap<Store, Map<string, number>>();

function heldBy(store: Store): Map<string, number> {
  let mine = held.get(store);
  if (!mine) held.set(store, (mine = new Map()));
  return mine;
}

function standings(context: ChoiceContext, entry: string): Candidate[] {
  const { store, own } = context;
  const now = clock(context);
  const picks = heldBy(store);
  const busy = (grantId: string) => {
    if (own?.running(grantId)) return true;
    const at = picks.get(grantId);
    return at !== undefined && now - at < HELD_MS && !own?.ranSince(grantId, at);
  };
  return rank(choices(store.state, now).get(entry)?.shares ?? [], { now, busy, plans: (peerId) => plansOf(store, peerId, now) });
}

export interface Picked {
  /** Null when nobody can take the chat. */
  pick: { grantId: string; name: string } | null;
  /** Everyone who couldn't and why, to go after their name. People already tried aren't in it. */
  others: Array<{ name: string; why: string }>;
}

/** Whose share a new chat goes to, leaving out ones that just failed. Never the user's own plan. `hold` is off when only checking. */
export async function pickSquad(context: ChoiceContext, entry: string, skip: readonly string[] = [], hold = true): Promise<Picked> {
  const { store } = context;
  const { state } = store;
  const picks = heldBy(store);
  for (const id of skip) picks.delete(id);
  const left = () => standings(context, entry).filter(({ share }) => !skip.includes(share.ticket.grantId));

  const peer = peerContextFor(context);
  const asking = left().map(({ share, standing }) => ({
    standing,
    // The limit is for all of it, in case a connection hangs before the question is even asked.
    done: withTimeout(refreshQuota(peer, share.ticket, ASK_MS), ASK_MS + 500, "No answer").catch(() => false),
  }));
  await Promise.all(asking.filter(({ standing }) => standing !== "offline").map(({ done }) => done));
  // Someone who was offline a moment ago only holds things up when there is nobody else.
  if (!left().some(canTake)) await Promise.all(asking.map(({ done }) => done));

  const now = clock(context);
  const ranked = left();
  // One reason each, from the share that came closest.
  const others = new Map<string, { name: string; why: string }>();
  for (const one of ranked) {
    const { lenderNodeId } = one.share.ticket;
    if (!canTake(one) && !others.has(lenderNodeId)) others.set(lenderNodeId, { name: personOf(state, one.share), why: whyNot(one, now) });
  }
  const best = ranked.find(canTake);
  if (!best) return { pick: null, others: [...others.values()] };
  const { grantId } = best.share.ticket;
  if (!hold) return { pick: { grantId, name: personOf(state, best.share) }, others: [] };
  picks.set(grantId, now);
  context.log.info(`A Squad chat goes to ${personOf(state, best.share)} (about ${Math.round(best.room)}% of a 5-hour limit, ${ranked.filter(canTake).length} could take it)`);
  return { pick: { grantId, name: personOf(state, best.share) }, others: [] };
}

/** Remembers who has a chat. `started` is false until its first message goes out: until then it can still go to someone else. */
export async function noteSquadChat(
  context: ChoiceContext,
  { thread, grantId, inner, started }: { thread: string; grantId: string; inner: string; started: boolean },
): Promise<{ share: boolean }> {
  const { store } = context;
  const borrowed = store.state.borrowedGrants.find((one) => one.ticket.grantId === grantId && one.direct);
  if (!borrowed) throw new Error("That share is gone.");
  const { lenderNodeId: peerId, providerInstanceId: entry } = borrowed.ticket;
  await store.update((state) => {
    Object.defineProperty(state.squadChats, thread, {
      value: { entry, peerId, name: personOf(state, borrowed), tool: borrowed.direct!.tool, inner, started, at: nowIso(clock(context)) },
      enumerable: true,
      writable: true,
      configurable: true,
    });
    // Opening it again starts from the share it ran on.
    if (started) state.lastUsed[entry] = grantId;
    trimChats(state.squadChats);
  });
  return { share: store.state.chatChoices[peerId]?.share === true };
}

/** Who has a chat that is opened again. `why` is set when they can't go on with it. */
export function findSquadChat(context: ChoiceContext, thread: string): (SquadChat & { why: string | null }) | null {
  const { state } = context.store;
  const chat = Object.hasOwn(state.squadChats, thread) ? state.squadChats[thread] : undefined;
  if (!chat) return null;
  const now = clock(context);
  const shared = state.borrowedGrants.some((one) => one.direct && one.ticket.providerInstanceId === chat.entry && !hasEnded(one, now));
  return { ...chat, why: shared ? null : `${chat.name} has this chat, and isn't sharing ${chat.tool} with you any more. Start a new chat to use someone else's.` };
}

/** What the board shows about each entry. */
export function squadChoices(context: ChoiceContext): SquadChoice[] {
  const { state } = context.store;
  const now = clock(context);
  const newest = Object.values(state.squadChats)
    .filter((chat) => chat.started)
    .sort((a, b) => b.at.localeCompare(a.at));
  return [...choices(state, now).values()].map(({ id, tool, name }) => {
    const people = new Map<string, SquadChoice["people"][number]>();
    // Someone's best share says how they stand.
    for (const one of standings(context, id)) {
      const peerId = one.share.ticket.lenderNodeId;
      if (!people.has(peerId)) people.set(peerId, { peerId, name: personOf(state, one.share), standing: one.standing, resetsAt: one.share.quota.resetsAt });
    }
    const last = newest.find((chat) => chat.tool.trim().toLowerCase() === tool.trim().toLowerCase());
    return { id, tool, name, inT3: Object.hasOwn(state.t3Direct, id), people: [...people.values()], last: last ? { peerId: last.peerId, name: last.name, at: last.at } : null };
  });
}
