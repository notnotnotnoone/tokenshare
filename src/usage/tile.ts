// What the tile on the board shows: the last day in half hours, and who used how much in a line.
import { OTHERS, makeSlots, slotLookup, type Slot } from "./people";
import { makeBar, type Bar } from "./report";
import { bin, joined, makeRows, shareIn, sums, type Span } from "./rows";
import { DAY, MIN, type Axis } from "./levels";
import type { UsageRows } from "../types";
import { amountText } from "./words";

const BAR = 30 * MIN;

export interface Summary {
  slots: Slot[];
  bars: Bar[];
  line: string;
  /** What was used in all, to pick which plan to show. */
  used: number;
  /** The tallest bar. */
  most: number;
}

export function summarize(reply: UsageRows, now: number): Summary {
  const names = new Map(reply.people.map((one) => [one.who, one.name]));
  const rows = makeRows(reply.rows.map(([at, ms, who, amount]) => ({ at, ms, who: reply.people[who].who, amount })));
  const from = now - DAY;
  const who = [...names.keys()];
  const index = new Map(who.map((name, i) => [name, i]));
  const totals = sums(rows, from, now, (name) => index.get(name) ?? -1, who.length);
  const slots = makeSlots(names, new Map(who.map((name, i) => [name, totals[i]])));
  const slotOf = slotLookup(slots);
  const unknown: Span[] = joined(reply.since === null ? [[0, Number.MAX_SAFE_INTEGER]] : [[0, reply.since], ...reply.blind]);
  const axis: Axis = { level: 2, start: (i) => from + i * BAR, index: (t) => Math.floor((t - from) / BAR) };
  const count = DAY / BAR;
  const amounts = bin(rows, axis, 0, count - 1, slotOf, slots.length);
  const bars = Array.from({ length: count }, (_, i) => makeBar(i, axis, [...amounts.subarray(i * slots.length, (i + 1) * slots.length)], unknown, now));

  const each = sums(rows, from, now, slotOf, slots.length);
  const named = slots
    .map((slot, k) => ({ slot, value: each[k] }))
    .filter(({ value }) => value >= (reply.unit === "usd" ? 0.005 : 0.05))
    .sort((a, b) => b.value - a.value);
  const nameIn = (slot: Slot) => (slot.key === "you" ? "you" : slot.key === "closed" ? "unknown" : slot.key === OTHERS ? "others" : slot.name);
  const list = named.slice(0, 3).map(({ slot, value }) => `${nameIn(slot)} ${amountText(value, reply.unit)}`);
  const noData = shareIn(unknown, from, now) >= 0.5;
  const line = !list.length
    ? noData
      ? "No data for the last day."
      : "Nothing used in the last day."
    : `${list.join(", ")}${reply.unit === "usd" ? " used" : reply.limit === "session" ? " of a 5-hour limit" : " of the week"} in the last day`;
  return {
    slots,
    bars,
    line: `${line[0].toUpperCase()}${line.slice(1)}`,
    used: each.reduce((a, b) => a + b, 0),
    most: Math.max(0, ...bars.map((bar) => bar.total)),
  };
}
