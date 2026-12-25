// Who may open a session on this computer, and how much they have left.
import { denyMessage, judgeGrant, type JudgedGrant } from "../domain/grant";
import { isSignedBy } from "../domain/squad";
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

const member = (state: PersistedState, squadId: string, peerId: string) => {
  const squad = state.squads.find((one) => one.id === squadId);
  return squad && Object.hasOwn(squad.members, peerId) ? squad.members[peerId] : undefined;
};

/** A share put in a squad's pool is only for people still in that squad. */
export function squadAllows(
  state: PersistedState,
  grant: Grant,
  peerId: string,
  me: string,
  proof: AcpHello["squad"],
): boolean {
  if (grant.squadId === null) return true;
  const squad = state.squads.find((one) => one.id === grant.squadId);
  if (!squad || !proof || proof.squadId !== squad.id || !safeEqual(proof.secret, squad.secret)) return false;
  if (member(state, squad.id, me)?.left) return false;
  if (proof.record.left || !isSignedBy(squad.id, peerId, proof.record)) return false;
  // Someone who left cannot get back in by retrying their old record, or a fresh one.
  const known = member(state, squad.id, peerId);
  if (known?.left) return false;
  return true;
}

/**
 * Whether an open session has to end: the share was taken back, or someone left the squad. A new
 * member this computer hasn't heard of yet proved themselves at admission, so that isn't a reason.
 */
export function shareEnded(state: PersistedState, grant: Grant | undefined, peerId: string, me: string): boolean {
  if (!grant || grant.revoked) return true;
  if (grant.squadId === null) return false;
  const squad = state.squads.find((one) => one.id === grant.squadId);
  return !squad || !!member(state, squad.id, me)?.left || !!member(state, squad.id, peerId)?.left;
}

const refuse = (message: string): Admission => ({ refuse: { type: "error", message } });

/** Checks the first message of a session. `peerId` is who the connection proves is there. */
export function admit(
  context: { store: Store; turns: Turns; me: string },
  peerId: string,
  hello: AcpHello,
  now: number,
): Admission {
  const { state, activeSessions } = context.store;
  const grant = state.issuedGrants.find((one) => one.id === hello.grantId && safeEqual(one.secret, hello.secret));
  if (!grant) return refuse("Unauthorized grant or secret");
  if (!squadAllows(state, grant, peerId, context.me, hello.squad)) {
    return refuse("Only people in the squad this was shared with can use it.");
  }
  // The id names this session's ref on the shared remote, so two can't have it at once.
  if (activeSessions.some((one) => one.sessionId === hello.sessionId)) return refuse("This session is already open.");

  const { decision, quota } = judgeNow(context, grant, now);
  if (!decision.allowed) return { refuse: { type: "denied", message: denyMessage(decision.reason), quota } };
  const provider = state.localProviders.find((one) => one.id === grant.localProviderId && one.enabled);
  if (!provider) return refuse(`Lender's local provider '${grant.localProviderId}' is disabled or missing`);
  return { grant, provider, quota };
}
