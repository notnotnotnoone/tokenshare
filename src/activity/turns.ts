// What the activity list asks for, and how it sorts and words the answer.
import { tookText, type ActivityFilter } from "../lib/history";
import { compactTokens, plural, usd } from "../lib/model";
import type { PastTurn, TurnQuery, TurnTotals, Who } from "../types";
import { dayLabel, startOfDay } from "./dates";

export const PAGE = 50;

export type When =
  | { kind: "all" | "today" | "week" }
  /** One day picked in the date field, by its start. */
  | { kind: "day"; day: number }
  /** An exact stretch of time, from a chart bar or a limit. */
  | { kind: "range"; from: number | null; to: number | null };

export interface Filters {
  who: Who | null;
  providerId: string | null;
  when: When;
  wasted: boolean;
}

export function startFilters({ who = null, providerId = null, from = null, to = null, wasted = false }: ActivityFilter): Filters {
  return { who, providerId, wasted, when: from === null && to === null ? { kind: "all" } : { kind: "range", from, to } };
}

/** Today and the six days before it. */
export const weekStart = (now: number) => startOfDay(now, -6);

export function toQuery({ who, providerId, when, wasted }: Filters, now: number, skip = 0): TurnQuery {
  let from: number | null = null;
  let to: number | null = null;
  if (when.kind === "today") from = startOfDay(now);
  if (when.kind === "week") from = weekStart(now);
  if (when.kind === "day") [from, to] = [when.day, startOfDay(when.day, 1)];
  if (when.kind === "range") ({ from, to } = when);
  return { who, providerId, from, to, wasted, skip, limit: PAGE };
}

/** Takes the newest page into a list that may already hold older ones. */
export function mergeNewest(old: PastTurn[], newest: PastTurn[]): PastTurn[] {
  // A short page is everything there is. No overlap means too much is new to know what lies between.
  if (newest.length < PAGE || !newest.some((turn) => old.some((one) => one.id === turn.id))) return newest;
  return addPage(old, newest);
}

/** Adds another page, newest first, with each turn once. */
export function addPage(list: PastTurn[], page: PastTurn[]): PastTurn[] {
  const byId = new Map([...list, ...page].map((turn) => [turn.id, turn]));
  return [...byId.values()].sort((a, b) => b.at - a.at);
}

/** Running turns first, then one group per day. */
export function groupTurns(turns: PastTurn[], now: number): { label: string; turns: PastTurn[] }[] {
  const running = turns.filter((turn) => turn.end === "running");
  const groups = running.length ? [{ label: "Running now", turns: running }] : [];
  for (const turn of turns) {
    if (turn.end === "running") continue;
    const label = dayLabel(turn.at, now);
    const last = groups.at(-1);
    if (last?.label === label) last.turns.push(turn);
    else groups.push({ label, turns: [turn] });
  }
  return groups;
}

/** How long, how many steps and how many tokens, leaving out what wasn't recorded. */
export function detailText({ ms, steps, tokens, end, at }: PastTurn, now: number): string[] {
  const took = end === "running" ? now - at : ms;
  return [
    took ? tookText(took) : "",
    steps ? plural(steps, "step") : "",
    `${compactTokens(Math.round(tokens))} tokens`,
  ].filter(Boolean);
}

export function wastedText(all: TurnTotals, wasted: TurnTotals): string {
  if (!wasted.turns) return `Nothing wasted in ${plural(all.turns, "turn")}. None is marked failed or stopped.`;
  return `${usd(wasted.usd)} of ${usd(all.usd)} was wasted, ${wasted.turns.toLocaleString("en-US")} of ${plural(all.turns, "turn")}`;
}

/** How many of `count` bars a part fills. Anything at all fills one, and only the whole fills them all. */
export function litBars(part: number, whole: number, count: number): number {
  if (!(part > 0) || !(whole > 0)) return 0;
  if (part >= whole) return count;
  return Math.min(count - 1, Math.max(1, Math.round((part / whole) * count)));
}
