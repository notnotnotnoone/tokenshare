// Says in one word how a friend's turn ended and why, for the history.
import type { TurnEnd, TurnReason } from "../../src/types";
import { shortName } from "../util";

/** What ended a session, for the turn it cut off. */
export type Ending = "connection" | "chatClosed" | "shareEnded" | "stoppedByYou" | "tool";

type Json = Record<string, unknown>;
const objectOf = (value: unknown): Json | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : null;

const AUTH_REQUIRED = -32000;
const SIGNED_OUT = /auth(?:entication|orization)?[ _-]?(?:required|error|failed)|unauthori[sz]ed|not (?:logged|signed) in|\b(?:log|sign) ?in\b|oauth|invalid api key|\b401\b/i;
const NOTHING_LEFT = /(?:usage|rate|session|weekly|5-hour|spend(?:ing)?) limit|limit reached|quota|out of (?:extra )?(?:usage|credits)|\b429\b/i;

export interface Outcome {
  end: Exclude<TurnEnd, "running" | "unknown">;
  why: TurnReason | null;
}

/** `response` is null when the tool never answered. */
export function howItEnded(response: unknown, seen: { endedBy: Ending; cancelled: boolean; stoppedByYou?: boolean; limitReached: boolean }): Outcome {
  const stopped: Outcome = { end: "stopped", why: seen.stoppedByYou ? "stoppedByYou" : "stoppedByFriend" };
  const answer = objectOf(response);
  if (!answer) {
    if (seen.cancelled || seen.stoppedByYou) return stopped;
    if (seen.endedBy === "chatClosed" || seen.endedBy === "shareEnded") return { end: "stopped", why: seen.endedBy };
    return { end: "failed", why: seen.endedBy };
  }
  const error = objectOf(answer.error);
  const reason = objectOf(answer.result)?.stopReason;
  if (reason === "cancelled" || (error && (seen.cancelled || seen.stoppedByYou))) return stopped;
  if (seen.limitReached) return { end: "failed", why: "planEmpty" };
  if (error) {
    const said = `${String(error.message ?? "")} ${String(objectOf(error.data)?.details ?? objectOf(error.data)?.message ?? "")}`;
    if (NOTHING_LEFT.test(said)) return { end: "failed", why: "planEmpty" };
    return { end: "failed", why: error.code === AUTH_REQUIRED || SIGNED_OUT.test(said) ? "signedOut" : "tool" };
  }
  if (reason === "refusal") return { end: "failed", why: "refused" };
  if (reason === "max_tokens" || reason === "max_turn_requests") return { end: "failed", why: "cutShort" };
  return { end: "done", why: null };
}

/** The repo's own name from its address, without who it belongs to or anything secret in it. */
export function projectName(remoteUrl: string): string | null {
  const last = remoteUrl.replace(/[?#].*$/, "").split(/[\\/:]+/).filter(Boolean).at(-1) ?? "";
  // An address with only a host has no project in it, and may have a login.
  if (last.includes("@")) return null;
  return shortName(last.replace(/\.git$/i, "")) || null;
}
