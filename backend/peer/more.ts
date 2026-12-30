// Asking a friend for a bigger share, and answering when one asks. The one who asks repeats it until
// there is an answer, so either computer can be off at any point.
import { isLive, sameCode } from "../domain/grant";
import { groupMember, mayUseGrant } from "../domain/direct";
import type { Grant, PersistedState } from "../types";
import { newSecret, nowIso } from "../util";
import { askMore, PeerError } from "./client";
import { clock, trySave, type PeerContext } from "./context";
import { freshTicket } from "./shares";

/** Asking again right after a no gets the same no, without another notification. */
const ASK_AGAIN_MS = 10 * 60_000;

type Answer = PersistedState["asks"][string]["answer"];

/* The one who asks */

export async function startAsking(context: PeerContext, grantId: string): Promise<void> {
  const { store } = context;
  const borrowed = store.state.borrowedGrants.find((one) => one.ticket.grantId === grantId);
  if (!borrowed || borrowed.quota.revoked) throw new Error("That share has ended. Ask your friend for a new code.");
  const known = store.state.asks[grantId];
  if (known?.answer !== "waiting" && known?.answer !== "asked") {
    store.state.asks[grantId] = { id: newSecret(), at: nowIso(clock(context)), answer: "waiting" };
    await store.save();
  }
  await repeatAsks(context, grantId);
}

export async function repeatAsks(context: PeerContext, only?: string): Promise<void> {
  const { state } = context.store;
  let changed = false;
  await Promise.all(
    Object.entries(state.asks).map(async ([grantId, ask]) => {
      if (only && grantId !== only) return;
      const borrowed = state.borrowedGrants.find((one) => one.ticket.grantId === grantId);
      if (!borrowed) {
        delete state.asks[grantId];
        changed = true;
        return;
      }
      const before: Answer = ask.answer;
      if (before !== "waiting" && before !== "asked") return;
      let answer: Answer;
      try {
        answer = await askMore(context.network, freshTicket(state, borrowed.ticket), ask.id);
      } catch (error) {
        if (!(error instanceof PeerError)) return;
        // Only unknownGrant/notMember definitively end the ask; rate-limit/other errors retry later.
        if (error.code === "badRequest") answer = "outdated";
        else if (error.code === "unknownGrant" || error.code === "notMember") answer = "declined";
        else return;
      }
      if (state.asks[grantId] !== ask || before === answer) return;
      ask.answer = answer;
      changed = true;
      if (answer === "given") {
        context.notify?.({ title: `${borrowed.ticket.lenderName} gave you more`, body: `You have more left on ${borrowed.ticket.displayName}.`, about: { kind: "borrowed", grantId } });
      } else if (answer === "declined") {
        context.notify?.({ title: `${borrowed.ticket.lenderName} said not now`, body: `Your share of ${borrowed.ticket.displayName} stays as it is.`, about: { kind: "borrowed", grantId } });
      }
    }),
  );
  if (changed) await trySave(context);
}

/* The one who is asked */

const keyOf = (grantId: string, peerId: string) => `${grantId}:${peerId}`;

const nameFor = (state: PersistedState, grant: Grant, peerId: string) =>
  (grant.direct ? groupMember(state, peerId)?.name : grant.borrowerName) || "A friend";

/** Null when this share isn't theirs to ask about. */
export async function hearAsk(context: PeerContext, peerId: string, grant: Grant, askId: string): Promise<"asked" | "given" | "declined" | null> {
  const { state } = context.store;
  const now = clock(context);
  if (!isLive(grant, now) || !mayUseGrant(state, grant, peerId)) return null;
  const key = keyOf(grant.id, peerId);
  const known = Object.hasOwn(state.askedForMore, key) ? state.askedForMore[key] : undefined;
  if (known && (known.id === askId || known.answer === "asked" || (known.answer === "declined" && now - Date.parse(known.at) < ASK_AGAIN_MS))) return known.answer;
  const name = nameFor(state, grant, peerId);
  state.askedForMore[key] = { id: askId, peerId, name, at: nowIso(now), answer: "asked" };
  await trySave(context);
  const tool = state.localProviders.find((one) => one.id === grant.localProviderId)?.displayName ?? grant.label;
  context.notify?.({ title: `${name} asks for more`, body: `They'd like a bigger share of your ${tool}.`, about: { kind: "ask" } });
  return "asked";
}

/** The part of a share that giving more makes bigger, and how far it can go. */
export function growsBy({ policy }: Grant): { unit: "percent" | "usd" | "tokens" | "floor"; now: number; most: number } | null {
  if (policy.planShare) return { unit: "percent", now: policy.planShare.percent, most: 100 };
  if (policy.maxCostUsd !== null && policy.mode !== "lenderSafetyFloor") return { unit: "usd", now: policy.maxCostUsd, most: 1_000_000 };
  if (policy.maxTokens !== null && policy.mode !== "lenderSafetyFloor") return { unit: "tokens", now: policy.maxTokens, most: 1_000_000_000_000 };
  // Here it is how much stays yours, so more for them means less of it.
  if (policy.lenderMinRemainingPct !== null) return { unit: "floor", now: policy.lenderMinRemainingPct, most: 1 };
  return null;
}

/** Says yes with the new size of the share, or no with null. */
export async function answerAsk(context: PeerContext, grantId: string, peerId: string, size: number | null): Promise<void> {
  const { state } = context.store;
  const key = keyOf(grantId, peerId);
  const ask = Object.hasOwn(state.askedForMore, key) ? state.askedForMore[key] : undefined;
  const grant = state.issuedGrants.find((one) => one.id === grantId);
  if (!ask || ask.answer !== "asked") throw new Error("They aren't asking any more.");
  if (!grant || !isLive(grant, clock(context))) {
    delete state.askedForMore[key];
    await context.store.save();
    throw new Error("That share has already ended.");
  }
  if (size !== null) {
    const grows = growsBy(grant);
    if (!grows) throw new Error("That share can't be made bigger. Send them a new one.");
    const { unit, now, most } = grows;
    const fits =
      unit === "floor"
        ? size < now && size >= most
        : unit === "tokens"
          ? Math.floor(size) > now && size <= most
          : size > now && size <= most;
    if (!Number.isFinite(size) || !fits) throw new Error(unit === "percent" ? "Pick a percentage above what they have now, up to 100." : "Pick more than they have now.");
    // Dollars and tokens are counted over all of a code's tools, so they have to agree.
    for (const one of state.issuedGrants.filter((other) => (unit === "percent" ? other === grant : sameCode(other, grant)))) {
      if (unit === "percent") one.policy.planShare = { ...one.policy.planShare!, percent: size };
      else if (unit === "usd") one.policy.maxCostUsd = size;
      else if (unit === "tokens") one.policy.maxTokens = Math.floor(size);
      else one.policy.lenderMinRemainingPct = size;
    }
  }
  Object.assign(ask, { answer: size === null ? "declined" : "given", at: nowIso(clock(context)) });
  await context.store.save();
}
