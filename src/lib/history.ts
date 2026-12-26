// Words, colors and small sums for everything that looks back: turns, limits and the usage chart.
import type { CSSProperties } from "react";
import type { BlockedTry, HistoryPerson, PastTurn, TurnReason, Who } from "../types";
import { friendColor, YOUR_COLOR } from "./model";

/** Nobody's color: what was used while TokenShare was closed, so there is no telling by whom. */
export const CLOSED_COLOR = { "--a": "var(--dim)", "--b": "var(--dim)" } as CSSProperties;

export const isFriend = (who: Who) => who !== "you" && who !== "closed";
export const whoColor = ({ who, name }: HistoryPerson): CSSProperties => (who === "you" ? YOUR_COLOR : who === "closed" ? CLOSED_COLOR : friendColor(name));

/** Tells two friends with the same name apart, as "Sam" and "Sam (2)". */
export function namesOf(people: HistoryPerson[]): Map<Who, string> {
  const taken = new Set<string>();
  const names = new Map<Who, string>();
  for (const { who, name } of people) {
    if (names.has(who)) continue;
    let own = name;
    for (let n = 2; taken.has(own); n++) own = `${name} (${n})`;
    taken.add(own);
    names.set(who, own);
  }
  return names;
}

const REASONS: Record<TurnReason, [short: string, long: string]> = {
  stoppedByFriend: ["They stopped it", "Your friend pressed stop."],
  stoppedByYou: ["You stopped it", "You pressed stop in TokenShare."],
  chatClosed: ["Chat closed", "Your friend's T3 Code closed the chat before it finished."],
  shareEnded: ["You stopped sharing", "You stopped sharing while it was running."],
  connection: ["Lost connection", "The connection between your computers dropped."],
  repo: ["Couldn't reach the repo", "Your computer couldn't download the project, so nothing ran."],
  notSentBack: ["Changes not sent back", "It finished, but the changes never reached your friend."],
  planEmpty: ["Your plan ran out", "Your plan had nothing left."],
  signedOut: ["Signed out", "The tool wasn't signed in on your computer."],
  appClosed: ["TokenShare closed", "TokenShare closed or your computer stopped while it was running."],
  tool: ["The tool failed", "The tool stopped or answered with an error."],
  refused: ["The model said no", "The model declined to answer."],
  cutShort: ["Hit a length limit", "The answer got longer than the model allows."],
};
export const reasonText = (why: TurnReason | null) => REASONS[why ?? "tool"][0];
export const reasonLong = (why: TurnReason | null) => REASONS[why ?? "tool"][1];

export function endText({ end, why }: Pick<PastTurn, "end" | "why">): string {
  if (end === "running") return "Running now";
  if (end === "done") return "Finished";
  return end === "unknown" ? "From before this was recorded" : reasonText(why);
}

const BLOCKED: Record<BlockedTry["kind"], string> = {
  file: "Tried to open a file outside the project",
  command: "Tried to run a command outside the project",
  mention: "Attached a file from outside the project",
  tool: "Tried to use something you don't share",
  unreadable: "Made a call that couldn't be checked",
};
export const blockedText = (kind: BlockedTry["kind"]) => BLOCKED[kind];

/** "42s", "6m 12s", "1h 4m". */
export function tookText(ms: number): string {
  const secs = Math.max(0, Math.round(ms / 1000));
  if (secs < 60) return `${secs}s`;
  if (secs < 3600) return `${Math.floor(secs / 60)}m ${secs % 60}s`;
  return `${Math.floor(secs / 3600)}h ${Math.floor((secs % 3600) / 60)}m`;
}

/** Points of a limit, without pretending to know more than one decimal. */
export const pointsText = (points: number) => (points > 0 && points < 0.1 ? "<0.1%" : points < 10 ? `${(Math.round(points * 10) / 10).toString()}%` : `${Math.round(points)}%`);

/** What the activity list starts out showing. */
export interface ActivityFilter {
  who?: Who | null;
  providerId?: string | null;
  from?: number | null;
  to?: number | null;
  wasted?: boolean;
}
