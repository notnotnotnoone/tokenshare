// Who gets a color and a tile: you, each friend (the smallest together past six), then what nobody can tell.
import { isFriend, namesOf, whoColor } from "../lib/history";
import type { Who } from "../types";

export const OTHERS = "others";
const MOST_FRIENDS = 6;

export interface Slot {
  /** A person's `who`, or "others". */
  key: string;
  name: string;
  /** A CSS color made from the person's own, such as "var(--lime)". */
  color: string;
  members: Who[];
}

/** A deep mix of a person's two shades. The lighter one alone looks washed out as glass. */
function cssColor(who: Who, name: string): string {
  const color = (whoColor({ who, name }) as Record<string, string>)["--a"];
  const token = /^var\((--[\w-]+)\)$/.exec(color)?.[1];
  return !token || who === "closed" ? color : `color-mix(in oklab, var(${token}) 25%, var(${token}-2))`;
}

/** `totals` ranks the friends. Anyone with nothing recorded gets no tile, except you. */
export function makeSlots(names: Map<Who, string>, totals: Map<Who, number>): Slot[] {
  const unique = namesOf([...names].map(([who, name]) => ({ who, name })));
  const one = (who: Who): Slot => ({ key: who, name: unique.get(who) ?? (who === "you" ? "You" : "Someone"), color: cssColor(who, names.get(who) ?? ""), members: [who] });
  const friends = [...totals]
    .filter(([who, total]) => isFriend(who) && total > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([who]) => who);
  const shown = friends.length > MOST_FRIENDS ? friends.slice(0, MOST_FRIENDS - 1) : friends;
  const slots = [one("you"), ...shown.map(one)];
  if (shown.length < friends.length) slots.push({ key: OTHERS, name: "Others", color: "var(--mu)", members: friends.slice(shown.length) });
  if ((totals.get("closed") ?? 0) > 0) slots.push(one("closed"));
  return slots;
}

export function slotLookup(slots: Slot[]): (who: Who) => number {
  const at = new Map(slots.flatMap((slot, i) => slot.members.map((who) => [who, i] as const)));
  return (who) => at.get(who) ?? -1;
}
