// What the chart says in words: the big number, each person's share, the status and the hover card.
import { DAY, HOUR, WEEK_LEVEL, position, type Axis } from "./levels";
import type { Slot } from "./people";
import { bin, shareIn, sums, type Span } from "./rows";
import type { Usage } from "./store";
import { age, amountText, barTitle, CLOCK, money, percent, say } from "./words";

/** A reading older than this is out of date. */
export const STALE_AFTER = 15 * 60_000;
const NOTHING = 1e-9;

export const isStale = (readAt: number | null, now: number) => readAt !== null && now - readAt > STALE_AFTER;

export interface Bar {
  i: number;
  from: number;
  to: number;
  /** Per slot. */
  amounts: number[];
  total: number;
  /** How much of the part that has happened is unknown, from 0 to 1. */
  unknown: number;
  /** Nothing is recorded and most of it wasn't watched, so it mustn't look like zero use. */
  noData: boolean;
}

export function makeBar(i: number, axis: Axis, amounts: number[], unknown: Span[], now: number): Bar {
  const from = axis.start(i);
  const to = axis.start(i + 1);
  const total = amounts.reduce((a, b) => a + b, 0);
  const share = shareIn(unknown, from, Math.min(to, Math.max(from + 1, now)));
  return { i, from, to, amounts, total, unknown: share, noData: total <= NOTHING && share >= 0.5 };
}

export function barAt(data: Usage, axis: Axis, i: number, slots: Slot[], slotOf: (who: string) => number, now: number): Bar {
  return makeBar(i, axis, [...bin(data.rows, axis, i, i, slotOf, slots.length)], data.unknown, now);
}

/** A finished week whose total can be trusted, so what is left of it really went unused. */
export function weekKnown(bar: Bar, unknown: Span[], now: number): boolean {
  if (bar.to > now || bar.unknown > 0.5) return false;
  // Not watching across the reset hides whatever was used just before it.
  return !unknown.some(([a, b]) => a < bar.to - 12 * HOUR && b >= bar.to);
}

/** A week of the weekly limit is one whole limit, so what is left of it means something. */
export const wholeWeeks = (data: Usage, level: number) => level === WEEK_LEVEL && data.unit === "percent" && data.limit === "weekly";

export interface Headline {
  num: string;
  first: string;
  second: string;
}

export function headline(data: Usage, slots: Slot[], slotOf: (who: string) => number, weeks: Axis, level: number, from: number, to: number, now: number): Headline {
  const used = sums(data.rows, from, Math.min(to, now), slotOf, slots.length).reduce((a, b) => a + b, 0);
  if (data.unit === "usd") return { num: money(used), first: "used in", second: "this time" };
  const share = used >= 1 || used <= 0 ? percent(used) : `${used.toFixed(used >= 0.1 ? 1 : 2)}%`;
  if (data.limit === "session") {
    if (used > 100) return { num: (used / 100).toFixed(1), first: "5-hour limits", second: "used" };
    return { num: share, first: "of a 5-hour", second: "limit used" };
  }
  if (level === WEEK_LEVEL) {
    let unused = 0;
    let known = 0;
    const i0 = Math.ceil(position(weeks, from) - 0.001);
    const i1 = Math.floor(position(weeks, to) + 0.001) - 1;
    const amounts = bin(data.rows, weeks, i0, i1, slotOf, slots.length);
    for (let i = i0; i <= i1; i++) {
      const bar = makeBar(i, weeks, [...amounts.subarray((i - i0) * slots.length, (i - i0 + 1) * slots.length)], data.unknown, now);
      if (!weekKnown(bar, data.unknown, now)) continue;
      known++;
      unused += Math.max(0, 1 - bar.total / 100);
    }
    if (known) {
      const num = Math.round(unused);
      return { num: String(num), first: num === 1 ? "week of AI" : "weeks of AI", second: "deleted" };
    }
  }
  if (to - from > 8 * DAY) return { num: (used / 100).toFixed(1), first: "weeks of AI", second: "used" };
  return { num: share, first: "of a week's", second: "limit used" };
}

/** Each slot's percent of everything used between two moments. */
export function shares(data: Usage, slots: Slot[], slotOf: (who: string) => number, from: number, to: number): number[] {
  const amounts = sums(data.rows, from, to, slotOf, slots.length);
  const used = amounts.reduce((a, b) => a + b, 0);
  return amounts.map((v) => (used > 0 ? (v / used) * 100 : 0));
}

export function status(data: Usage, now: number): { title: string; line: string; stale: boolean } {
  const stale = isStale(data.readAt, now);
  const call = data.callAt === null ? "" : `Last call ${age(now - data.callAt)} ago`;
  if (stale && data.readAt !== null) {
    const read = now - data.readAt > DAY ? say(data.readAt, { month: "short", day: "numeric" }) : say(data.readAt, CLOCK);
    return { title: `Old numbers, ${age(now - data.readAt)} old`, line: `${call ? `${call}. ` : ""}Plan not checked since ${read}.`, stale };
  }
  const [first, ...rest] = data.running;
  const title = !first
    ? "Nobody is running anything"
    : rest.length
      ? `Live. ${data.running.length} turns running`
      : `Live. ${first.name}, ${money(first.usd)} so far`;
  const read = data.readAt === null ? "" : `plan checked ${age(now - data.readAt)} ago`;
  const line = [call, read].filter(Boolean).join(", ");
  return { title, line: line ? `${line[0].toUpperCase()}${line.slice(1)}.` : "", stale };
}

/** Whole numbers that add up to 100 exactly. */
export function apportion(values: number[]): number[] {
  if (!values.length) return [];
  const clean = values.map((v) => (Number.isFinite(v) && v > 0 ? v : 0));
  const whole = clean.map((v) => Math.floor(v + 1e-6));
  const order = clean.map((_, i) => i).sort((a, b) => clean[b] - whole[b] - (clean[a] - whole[a]));
  let left = 100 - whole.reduce((a, b) => a + b, 0);
  for (let i = 0; left > 0; i = (i + 1) % order.length, left--) whole[order[i]]++;
  return whole;
}

export interface Card {
  title: string;
  people: { key: string; name: string; color: string; value: string; picked: boolean }[];
  sum: { label: string; value: string } | null;
  note: string;
}

export function card(data: Usage, bar: Bar, level: number, slots: Slot[], hidden: (slot: number) => boolean, picked: number, now: number): Card {
  const title = barTitle(level, bar.from, bar.to);
  if (bar.noData) return { title, people: [], sum: { label: "No data", value: "" }, note: "TokenShare wasn't watching then." };
  const about = data.estimatedFrom !== null && bar.to > data.estimatedFrom ? "about " : "";
  const open = bar.to > now;
  const week = wholeWeeks(data, level) && bar.total <= 100 + 1e-6 && (open || weekKnown(bar, data.unknown, now));
  const whole = week ? apportion([...bar.amounts, Math.max(0, 100 - bar.total)]) : null;
  const people = slots.flatMap((slot, k) =>
    bar.amounts[k] > NOTHING && !hidden(k)
      ? [{ key: slot.key, name: slot.name, color: slot.color, value: about + (whole ? `${whole[k]}%` : amountText(bar.amounts[k], data.unit)), picked: k === picked }]
      : [],
  );
  const sum = whole
    ? { label: open ? "Left" : "Deleted", value: `${about}${whole[slots.length]}%` }
    : { label: "Total", value: about + (data.unit === "usd" ? money(bar.total) : percent(bar.total)) };
  const note = bar.unknown > 0.02 ? "TokenShare wasn't watching for part of this." : "";
  return { title, people, sum, note };
}
