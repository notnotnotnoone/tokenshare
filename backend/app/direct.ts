// Sending parts of a plan straight to people in a squad, answering what they send, and running T3
// Code's sessions on it.
import type { ShareWithInput } from "../../src/lib/api";
import { directEntries, ENTRY_PREFIX, pickDirect } from "../domain/direct";
import { presentMembers } from "../domain/squad";
import { answerOffer as answer, deliverOffers } from "../peer/direct";
import type { GrantTicket } from "../types";
import { withTimeout } from "../util";
import { buildGrants } from "./codes";
import { clock, type AppContext } from "./context";
import { peerContextFor } from "./squads";
import { grantView } from "./views";

/** How long sending waits for the other computer, so the window can say if it got there. */
const DELIVER_WAIT_MS = 4_000;

/** Sends one share to one person, or to everyone in the squad now, who all draw from it. */
export async function shareWith(context: AppContext, input: ShareWithInput) {
  const { store, network, log } = context;
  const squad = store.state.squads.find((one) => one.id === input.squadId);
  if (!squad) throw new Error("That squad no longer exists here.");
  const others = presentMembers(squad).filter(([peer]) => peer !== network.id);
  const chosen = input.to === null ? others : others.filter(([peer]) => peer === input.to);
  if (chosen.length === 0) {
    throw new Error(input.to === null ? "Add someone to the squad first." : "They aren't in that squad any more.");
  }
  const { squadId, to: _to, ...limits } = input;
  const name = chosen.length === 1 ? chosen[0][1].name : squad.name || "Everyone";
  const grants = buildGrants(context, { ...limits, borrowerName: name || "Friend" });
  // A length of time starts with the first yes, not while they are asleep.
  const startSecs = input.ends.kind === "after" ? input.ends.secs : null;
  for (const grant of grants) {
    if (startSecs !== null) grant.policy.expiresAt = null;
    grant.direct = {
      squadId,
      everyone: input.to === null,
      startSecs,
      to: chosen.map(([peerId, member]) => ({ peerId, name: member.name, answer: "waiting" as const })),
    };
  }
  store.state.issuedGrants.push(...grants);
  await store.save();
  const sent = deliverOffers(peerContextFor(context), grants[0].codeId!).catch((error) =>
    log.warn("Couldn't send a share right away", error),
  );
  await withTimeout(sent, DELIVER_WAIT_MS, "Still sending").catch(() => undefined);
  return { grants: grants.map(grantView) };
}

export const answerOffer = (context: AppContext, offerId: string, accept: boolean): Promise<void> =>
  answer(peerContextFor(context), offerId, accept);

/** Whose share a new session from one of T3 Code's entries runs on, leaving out ones that just failed. */
export async function pickDirectShare(
  context: AppContext,
  entry: string,
  skip: ReadonlySet<string> = new Set(),
  remember = true,
): Promise<{ ticket: GrantTicket } | { error: string } | null> {
  if (!entry.startsWith(ENTRY_PREFIX)) return null;
  const { store, log } = context;
  const { state } = store;
  const picked = pickDirect(directEntries(state, clock(context)).get(entry) ?? [], state.lastUsed[entry], skip);
  if (!picked) return { error: "Your friend isn't sharing this with you any more. Ask them to share it again in TokenShare." };
  const { grantId } = picked.ticket;
  if (remember && state.lastUsed[entry] !== grantId) {
    state.lastUsed[entry] = grantId;
    await store.save().catch((error) => log.warn("Couldn't save which share was used", error));
  }
  return { ticket: picked.ticket };
}
