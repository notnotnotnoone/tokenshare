// How amounts, times and ages are written.
import { DAY, HOUR, HOUR_LEVEL, MIN, SEC, WEEK_LEVEL } from "./levels";

const formats = new Map<string, Intl.DateTimeFormat>();
export function say(t: number, options: Intl.DateTimeFormatOptions): string {
  const key = JSON.stringify(options);
  let format = formats.get(key);
  if (!format) formats.set(key, (format = new Intl.DateTimeFormat("en-US", options)));
  return format.format(t);
}

export const CLOCK: Intl.DateTimeFormatOptions = { hour: "numeric", minute: "2-digit" };
export const DATE: Intl.DateTimeFormatOptions = { month: "short", day: "numeric" };

export const percent = (v: number) => (v >= 10 ? `${Math.round(v)}%` : v >= 1 ? `${v.toFixed(1)}%` : v >= 0.01 ? `${v.toFixed(2)}%` : v > 0 ? "<0.01%" : "0%");
export const money = (v: number) => (v >= 100 ? `$${Math.round(v).toLocaleString("en-US")}` : v >= 0.01 || v <= 0 ? `$${Math.max(0, v).toFixed(2)}` : "<$0.01");
export const amountText = (v: number, unit: "percent" | "usd") => (unit === "usd" ? money(v) : percent(v));

export function age(ms: number): string {
  if (ms < MIN) return `${Math.max(0, Math.round(ms / SEC))} sec`;
  if (ms < HOUR) return `${Math.floor(ms / MIN)} min`;
  if (ms < 2 * DAY) return `${Math.floor(ms / HOUR)} h`;
  return `${Math.floor(ms / DAY)} days`;
}

export function barTitle(level: number, from: number, to: number): string {
  if (level === WEEK_LEVEL) return `${say(from + HOUR, DATE)} to ${say(to - 2 * HOUR, DATE)}`;
  if (level === 5) return say(from + 2 * HOUR, { weekday: "short", ...DATE });
  if (level === 0) return say(from, { ...CLOCK, second: "2-digit" });
  const day = level >= HOUR_LEVEL ? `${say(from, { weekday: "short" })} ` : "";
  return `${day}${say(from, CLOCK)} to ${say(to, CLOCK)}`;
}

/** "4:02 to 6:39", the real last and first use around a stretch. Either can be unknown. */
export function stretchText(from: number | null, to: number | null, level: number, span: number, now: number): string {
  const day = (t: number) => new Date(t).toDateString();
  const long = from === null || (to ?? now) - from > 20 * HOUR;
  const far = from !== null && now - from > 20 * HOUR;
  const at = (t: number, withDay: boolean) =>
    level >= 4 ? say(t, span < 9 * DAY ? { weekday: "short", hour: "numeric" } : DATE) : `${withDay ? `${say(t, { weekday: "short" })} ` : ""}${say(t, CLOCK)}`;
  if (from === null) return to === null ? "nothing yet" : `until ${at(to, far)}`;
  if (to === null) return `since ${at(from, day(from) !== day(now))}`;
  let a = at(from, span > 25 * HOUR || long);
  let b = at(to, span > 25 * HOUR || long);
  if (level < 4 && a.slice(-2) === b.slice(-2) && to - from < 12 * HOUR) [a, b] = [a.slice(0, -3), b.slice(0, -3)];
  return a === b ? a : `${a} to ${b}`;
}
