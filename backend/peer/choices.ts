// Whether each lender may see your chats with their tools: your choice, and getting it to them.
import type { ChatSharing } from "../../src/types";
import type { BorrowedGrant, PersistedState } from "../types";
import type { ChatChoice } from "../wire";
import { PeerError, sendChatChoice } from "./client";
import { clock, trySave, type PeerContext } from "./context";
import { freshTicket } from "./shares";

/** What to tell a lender. Until the notice has been seen that is no, whatever the default is. */
export function choiceFor(state: PersistedState, lender: string): ChatChoice {
  const choice = Object.hasOwn(state.chatChoices, lender) ? state.chatChoices[lender] : undefined;
  return choice ? { share: choice.share, at: choice.at } : { share: false, at: 0 };
}

/** What was chosen for a lender, or null until the notice has been seen. */
export const chosen = (state: PersistedState, lender: string): boolean | null =>
  Object.hasOwn(state.chatChoices, lender) ? state.chatChoices[lender].share : null;

/** Notes a choice made after seeing the notice. The caller saves. */
export function choose(state: PersistedState, lender: string, share: boolean, now: number): void {
  // Always later than the last one, even when the clock was set back.
  const at = Math.max(Math.floor(now), choiceFor(state, lender).at + 1);
  state.chatChoices[lender] = { share, at, told: false };
}

/** Everyone whose tools are used here, with what was chosen for them. */
export function chatSharing(state: PersistedState): ChatSharing[] {
  const seen = new Map<string, ChatSharing>();
  for (const { ticket, quota } of state.borrowedGrants) {
    const { lenderNodeId, lenderName } = ticket;
    if (quota.revoked || seen.has(lenderNodeId)) continue;
    seen.set(lenderNodeId, { lenderPeerId: lenderNodeId, lenderName, share: chosen(state, lenderNodeId) });
  }
  return [...seen.values()];
}

/** Tells lenders about choices they haven't heard yet. Their computer may be off, so this is repeated. */
export async function tellChoices(context: PeerContext): Promise<void> {
  const { state } = context.store;
  const tickets = new Map<string, BorrowedGrant["ticket"]>();
  for (const { ticket, quota } of state.borrowedGrants) {
    if (!tickets.has(ticket.lenderNodeId) || !quota.revoked) tickets.set(ticket.lenderNodeId, ticket);
  }
  let changed = false;
  await Promise.all(
    [...tickets].map(async ([lender, ticket]) => {
      const entry = Object.hasOwn(state.chatChoices, lender) ? state.chatChoices[lender] : undefined;
      const { at, share, told } = entry ?? { told: true, at: undefined, share: undefined };
      if (told || at === undefined || share === undefined) return;
      try {
        await sendChatChoice(context.network, freshTicket(state, ticket), { share, at });
      } catch (error) {
        // Only a pre-0.6.0 peer that rejects `chatChoice` with badRequest is considered delivered.
        if (!(error instanceof PeerError) || error.code !== "badRequest") return;
      }
      const now = Object.hasOwn(state.chatChoices, lender) ? state.chatChoices[lender] : undefined;
      if (now?.at !== at) return;
      now.told = true;
      changed = true;
    }),
  );
  if (changed) await trySave(context);
}

export async function setChatSharing(context: PeerContext, lender: string, share: boolean): Promise<void> {
  const { store } = context;
  if (!store.state.borrowedGrants.some((one) => one.ticket.lenderNodeId === lender)) throw new Error("You don't use anything of theirs any more.");
  choose(store.state, lender, share, clock(context));
  await store.save();
  // Not waited for: a friend who is offline would hold up the switch.
  void tellChoices(context).catch((error) => context.log.warn("Couldn't tell a friend about chat sharing", error));
}
