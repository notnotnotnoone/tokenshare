// Which stretch of time is on screen, and how it glides to where it was asked to go.
import { MIN, YEAR } from "./levels";

export const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

export interface View {
  /** On screen now. */
  span: number;
  end: number;
  /** Where it is heading. */
  toSpan: number;
  toEnd: number;
  /** The right edge stays at now. */
  follow: boolean;
}

export const makeView = (span: number, now: number): View => ({ span, end: now, toSpan: span, toEnd: now, follow: true });

/** Keeps the target between two minutes and a year, never past now. */
export function settle(view: View, now: number): void {
  view.toSpan = clamp(view.toSpan, 2 * MIN, YEAR);
  view.toEnd = Math.max(Math.min(now, view.toEnd), now - YEAR + view.toSpan);
  view.follow = view.toEnd >= now - view.toSpan * 0.004;
  if (view.follow) view.toEnd = now;
}

/** `at` is the point that stays put, from 0 at the left to 1 at the right. */
export function zoom(view: View, factor: number, now: number, at = view.follow ? 1 : 0.5): void {
  const fixed = view.toEnd - view.toSpan * (1 - at);
  const span = clamp(view.toSpan * factor, 2 * MIN, YEAR);
  view.toEnd = fixed + span * (1 - at);
  view.toSpan = span;
  settle(view, now);
}

export function glide(view: View, dt: number, now: number, calm: boolean): void {
  if (view.follow) view.toEnd = now;
  const ease = calm ? 1 : 1 - Math.exp(-dt * 10);
  const before = view.span;
  // On a log scale, so a zoom from a year to a minute feels even.
  view.span = Math.exp(Math.log(view.span) + (Math.log(view.toSpan) - Math.log(view.span)) * ease);
  if (Math.abs(view.span / view.toSpan - 1) < 0.0005) view.span = view.toSpan;
  if (view.follow && view.toEnd - view.end < view.span * 0.05) view.end = now;
  else if (before !== view.toSpan) view.end += (view.toEnd - view.end) * clamp((before - view.span) / (before - view.toSpan || 1), ease, 1);
  else view.end += (view.toEnd - view.end) * ease;
  if (Math.abs(view.end - view.toEnd) < view.span * 0.0002) view.end = view.toEnd;
}

export const arrived = (view: View) => view.span === view.toSpan && view.end === view.toEnd;
