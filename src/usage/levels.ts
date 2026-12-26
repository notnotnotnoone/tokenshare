// The chart's zoom levels and where each level's bars begin.
export const SEC = 1000;
export const MIN = 60 * SEC;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;
export const WEEK = 7 * DAY;
export const YEAR = 364 * DAY;

/** How long a bar is at each level. A 6 h, day or week bar can be an hour off around a clock change. */
export const SIZES = [10 * SEC, 2 * MIN, 10 * MIN, HOUR, 6 * HOUR, DAY, WEEK];
export const HOUR_LEVEL = 3;
export const WEEK_LEVEL = 6;

/** The finest level that doesn't draw too many bars over `span`. */
export function pickLevel(span: number): number {
  const level = SIZES.findIndex((size, i) => span / size <= (i === 2 ? 150 : 60));
  return level < 0 ? WEEK_LEVEL : level;
}

export interface Axis {
  level: number;
  /** When bar `i` begins. Bar `i` ends where `i + 1` begins. */
  start(i: number): number;
  /** The bar holding `t`. */
  index(t: number): number;
}

/** A moment as a fractional bar number, so 3.5 is halfway through bar 3. */
export function position(axis: Axis, t: number): number {
  const i = axis.index(t);
  const from = axis.start(i);
  return i + (t - from) / (axis.start(i + 1) - from);
}

function even(level: number, anchor: number, size: number): Axis {
  return { level, start: (i) => anchor + i * size, index: (t) => Math.floor((t - anchor) / size) };
}

/** Bars that follow the local calendar, so a day always starts at midnight. */
function calendar(level: number, now: number): Axis {
  const first = new Date(now - 420 * DAY);
  first.setHours(0, 0, 0, 0);
  // Weeks start on Monday when the plan doesn't say when its own start.
  if (level === WEEK_LEVEL) first.setDate(first.getDate() - ((first.getDay() + 6) % 7));
  const [year, month, day] = [first.getFullYear(), first.getMonth(), first.getDate()];
  const step = level === WEEK_LEVEL ? 7 : 1;
  const perDay = level === 4 ? 4 : 1;
  const at = (i: number) => new Date(year, month, day + Math.floor(i / perDay) * step, (((i % perDay) + perDay) % perDay) * 6).getTime();
  const edges: number[] = [];
  const known = (i: number) => (i >= 0 && i < edges.length ? edges[i] : at(i));
  while (!edges.length || edges[edges.length - 1] < now + 30 * DAY) edges.push(at(edges.length));
  return {
    level,
    start: known,
    index(t) {
      let lo = 0;
      let hi = edges.length - 1;
      if (t < edges[lo] || t >= edges[hi]) {
        let i = Math.floor(((t - edges[0]) / SIZES[level]) | 0);
        while (known(i) > t) i--;
        while (known(i + 1) <= t) i++;
        return i;
      }
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (edges[mid] <= t) lo = mid;
        else hi = mid;
      }
      return lo;
    },
  };
}

export function makeAxis(level: number, weekEndsAt: number | null, now: number): Axis {
  if (level === WEEK_LEVEL && weekEndsAt !== null) return even(level, weekEndsAt, WEEK);
  if (level > HOUR_LEVEL) return calendar(level, now);
  const hour = new Date(now);
  hour.setMinutes(0, 0, 0);
  return even(level, hour.getTime(), SIZES[level]);
}
