// Sums over the rows of what was used. An amount is spread evenly over its length everywhere here.
import type { Who } from "../types";
import type { Axis } from "./levels";

export interface Row {
  at: number;
  ms: number;
  who: Who;
  amount: number;
}

/** Rows by start time, with the longest length so overlapping ones can be found. */
export interface Rows {
  list: Row[];
  longest: number;
}

export type Span = [from: number, to: number];

export function makeRows(list: Row[]): Rows {
  list.sort((a, b) => a.at - b.at);
  let longest = 0;
  for (const row of list) longest = Math.max(longest, row.ms);
  return { list, longest };
}

/** The part of a row between `from` and `to`, with its share of the amount. */
export function cut(row: Row, from: number, to: number): Row | null {
  const at = Math.max(row.at, from);
  const ms = Math.min(row.at + row.ms, to) - at;
  if (ms <= 0) return null;
  return ms === row.ms ? row : { at, ms, who: row.who, amount: (row.amount * ms) / row.ms };
}

/** The first index whose start is at or after `t`. */
function firstAt(list: Row[], t: number): number {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid].at < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Calls `visit` for each row that touches [from, to). */
export function each({ list, longest }: Rows, from: number, to: number, visit: (row: Row) => void): void {
  for (let i = firstAt(list, from - longest); i < list.length && list[i].at < to; i++) {
    if (list[i].at + list[i].ms > from) visit(list[i]);
  }
}

/** Amounts per bar and slot for bars `i0` to `i1`, as `(i - i0) * slots + slot`. */
export function bin(rows: Rows, axis: Axis, i0: number, i1: number, slotOf: (who: Who) => number, slots: number): Float64Array {
  const out = new Float64Array(Math.max(0, i1 - i0 + 1) * slots);
  if (!out.length) return out;
  each(rows, axis.start(i0), axis.start(i1 + 1), (row) => {
    const slot = slotOf(row.who);
    if (slot < 0) return;
    const end = row.at + row.ms;
    for (let i = Math.max(i0, axis.index(row.at)); i <= i1; i++) {
      const from = axis.start(i);
      if (from >= end) break;
      const inside = Math.min(end, axis.start(i + 1)) - Math.max(row.at, from);
      if (inside > 0) out[(i - i0) * slots + slot] += (row.amount * inside) / row.ms;
    }
  });
  return out;
}

/** Amounts per slot between two moments. */
export function sums(rows: Rows, from: number, to: number, slotOf: (who: Who) => number, slots: number): number[] {
  const out = new Array<number>(slots).fill(0);
  each(rows, from, to, (row) => {
    const slot = slotOf(row.who);
    const part = cut(row, from, to);
    if (slot >= 0 && part) out[slot] += part.amount;
  });
  return out;
}

/** When the last use before `from` ended, and when the first after `to` began. */
export function usedAround({ list, longest }: Rows, from: number, to: number, counts: (who: Who) => boolean): [number | null, number | null] {
  let before: number | null = null;
  for (let i = firstAt(list, from) - 1; i >= 0; i--) {
    if (before !== null && list[i].at + longest <= before) break;
    const row = list[i];
    if (counts(row.who)) before = Math.max(before ?? 0, Math.min(from, row.at + row.ms));
  }
  let after: number | null = null;
  for (let i = firstAt(list, to); i < list.length; i++) {
    if (counts(list[i].who)) {
      after = list[i].at;
      break;
    }
  }
  return [before, after];
}

/** How much of [from, to) lies in `spots`, which don't overlap each other, from 0 to 1. */
export function shareIn(spots: Span[], from: number, to: number): number {
  if (to <= from) return 0;
  let inside = 0;
  for (const [a, b] of spots) inside += Math.max(0, Math.min(b, to) - Math.max(a, from));
  return Math.min(1, inside / (to - from));
}

/** Joins stretches that touch or overlap, in order. */
export function joined(spots: Span[]): Span[] {
  const out: Span[] = [];
  for (const [from, to] of [...spots].sort((a, b) => a[0] - b[0])) {
    const last = out[out.length - 1];
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else if (to > from) out.push([from, to]);
  }
  return out;
}
