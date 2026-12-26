// Days and times as the activity screens say them, in this computer's own time zone.

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function startOfDay(at: number, daysLater = 0): number {
  const day = new Date(at);
  day.setHours(0, 0, 0, 0);
  // Through the calendar, as not every day has 24 hours.
  day.setDate(day.getDate() + daysLater);
  return day.getTime();
}

/** "Mon 14 Dec", with the year when it isn't this one. */
export function dateText(at: number, now: number): string {
  const day = new Date(at);
  const year = day.getFullYear() === new Date(now).getFullYear() ? "" : ` ${day.getFullYear()}`;
  return `${DAYS[day.getDay()]} ${day.getDate()} ${MONTHS[day.getMonth()]}${year}`;
}

export function dayLabel(at: number, now: number): string {
  const day = startOfDay(at);
  if (day === startOfDay(now)) return "Today";
  if (day === startOfDay(now, -1)) return "Yesterday";
  return dateText(at, now);
}

/** "3:00 PM" */
export const clockText = (at: number) => new Date(at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });

/** An exact stretch of time, such as "Mon 14 Dec, 3:00 PM to 4:00 PM". */
export function rangeText(from: number | null, to: number | null, now: number): string {
  const moment = (at: number) => `${dateText(at, now)}, ${clockText(at)}`;
  if (from === null) return to === null ? "Any time" : `Before ${moment(to)}`;
  if (to === null) return `Since ${moment(from)}`;
  if (from === startOfDay(from) && to === startOfDay(to)) {
    const last = startOfDay(to, -1);
    return last <= from ? dateText(from, now) : `${dateText(from, now)} to ${dateText(last, now)}`;
  }
  const sameDay = startOfDay(from) === startOfDay(to - 1);
  return `${moment(from)} to ${sameDay ? clockText(to) : moment(to)}`;
}

/** What a date field holds, as "2026-12-14". */
export function dayValue(at: number): string {
  const day = new Date(at);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${day.getFullYear()}-${two(day.getMonth() + 1)}-${two(day.getDate())}`;
}

/** The start of the day in a date field, or null while it is empty or half typed. */
export function dayFromValue(value: string): number | null {
  const [, year, month, date] = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value) ?? [];
  if (Number(year ?? 0) < 2000) return null;
  return new Date(Number(year), Number(month) - 1, Number(date)).getTime();
}

/** "just now", "4m ago", "3h ago", "2d ago". */
export function agoText(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 48 * 60) return `${Math.floor(minutes / 60)}h ago`;
  return `${Math.floor(minutes / 1440)}d ago`;
}
