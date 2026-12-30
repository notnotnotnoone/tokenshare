// Who may open a session on this computer, and how much they have left.
import { denyMessage, isExpired, judgeGrant, type JudgedGrant } from "../domain/grant";
import { mayUseGrant, noteAnswer } from "../domain/direct";
import { isReadingCurrent } from "../quota/readings";
import type { Turns } from "../quota/turns";
import type { Store } from "../store";
import type { Grant, LocalProvider, PersistedState } from "../types";
import { safeEqual } from "../util";
import type { AcpHello, LenderFrame } from "../wire";

export type Admission =
  | { grant: Grant; provider: LocalProvider; quota: JudgedGrant["quota"]; answered?: boolean }
  | { refuse: LenderFrame };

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

/** Why an active turn must be stopped right now, or null if it may keep running. */
export function stopReason(
  context: { store: Store; turns: Turns },
  grant: Grant | undefined,
  peerId: string,
  providerId: string,
  now: number,
): { frame: LenderFrame; why: string } | null {
  const { state } = context.store;
  if (shareEnded(state, grant, peerId) || !grant) {
    const message = "Your friend has stopped sharing this with you.";
    const quota = grant ? judgeNow(context, grant, now).quota : null;
    return {
      frame: quota ? { type: "denied", message, quota } : { type: "error", message },
      why: "the share was taken back during a turn",
    };
  }
  if (!state.lendingEnabled) {
    const quota = judgeNow(context, grant, now).quota;
    return {
      frame: { type: "denied", message: denyMessage({ kind: "lendingPaused" }), quota },
      why: "sharing was paused during a turn",
    };
  }
  if (isExpired(grant, now)) {
    const quota = judgeNow(context, grant, now).quota;
    return {
      frame: { type: "denied", message: denyMessage({ kind: "expired" }), quota },
      why: "the share expired during a turn",
    };
  }
  if (!state.localProviders.some((one) => one.id === providerId && one.enabled)) {
    return {
      frame: { type: "error", message: `Lender's local provider '${providerId}' is disabled or missing` },
      why: "the tool was disabled during a turn",
    };
  }
  return null;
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
  // The id names this session's ref on the shared remote, so two can't have it at once.
  if (activeSessions.some((one) => one.sessionId === hello.sessionId)) return refuse("This session is already open.");

  const { decision, quota } = judgeNow(context, grant, now);
  if (!decision.allowed) return { refuse: { type: "denied", message: denyMessage(decision.reason), quota } };
  const provider = state.localProviders.find((one) => one.id === grant.localProviderId && one.enabled);
  if (!provider) return refuse(`Lender's local provider '${grant.localProviderId}' is disabled or missing`);
  // Only mark accepted and start the grant clock once admission actually succeeds.
  const answered = noteAnswer(state, grant, peerId, "accepted", now);
  return { grant, provider, quota, answered };
}
