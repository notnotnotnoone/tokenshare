// Who may open a session on this computer, and how much they have left.
import { denyMessage, judgeGrant, type JudgedGrant } from "../domain/grant";
import { mayUseGrant, noteAnswer } from "../domain/direct";
import { isReadingCurrent } from "../quota/readings";
import type { Turns } from "../quota/turns";
import type { Store } from "../store";
import type { Grant, LocalProvider, PersistedState } from "../types";
import { safeEqual } from "../util";
import type { AcpHello, LenderFrame } from "../wire";

export type Admission = { grant: Grant; provider: LocalProvider; quota: JudgedGrant["quota"] } | { refuse: LenderFrame };

/** Whether a friend may start a turn on this grant now, and what to tell them is left. */
export function judgeNow(context: { store: Store; turns: Turns }, grant: Grant, now: number): JudgedGrant {
  const { state } = context.store;
  const reading = context.turns.reading(grant.localProviderId) ?? null;
  return judgeGrant({
    grant,
    allGrants: state.issuedGrants,
    lendingEnabled: state.lendingEnabled,
    lenderRemainingPct: context.turns.lenderRemaining(state, grant.localProviderId, now),
    reading: reading && isReadingCurrent(reading, now) ? reading : null,
    now,
  });
}

/** Whether an open session has to end: the share was taken back, or you no longer share a group. */
export function shareEnded(state: PersistedState, grant: Grant | undefined, peerId: string): boolean {
  return !grant || grant.revoked || !mayUseGrant(state, grant, peerId);
}

const refuse = (message: string): Admission => ({ refuse: { type: "error", message } });

/** Checks the first message of a session. `peerId` is who the connection proves is there. */
export function admit(
  context: { store: Store; turns: Turns },
  peerId: string,
  hello: AcpHello,
  now: number,
): Admission {
  const { state, activeSessions } = context.store;
  const grant = state.issuedGrants.find((one) => one.id === hello.grantId && safeEqual(one.secret, hello.secret));
  if (!grant) return refuse("Unauthorized grant or secret");
  if (!mayUseGrant(state, grant, peerId)) return refuse("This wasn't shared with you, or it was taken back.");
  // Their yes may not have got through yet. Using it is one.
  noteAnswer(state, grant, peerId, "accepted", now);
  // The id names this session's ref on the shared remote, so two can't have it at once.
  if (activeSessions.some((one) => one.sessionId === hello.sessionId)) return refuse("This session is already open.");

  const { decision, quota } = judgeNow(context, grant, now);
  if (!decision.allowed) return { refuse: { type: "denied", message: denyMessage(decision.reason), quota } };
  const provider = state.localProviders.find((one) => one.id === grant.localProviderId && one.enabled);
  if (!provider) return refuse(`Lender's local provider '${grant.localProviderId}' is disabled or missing`);
  return { grant, provider, quota };
}
