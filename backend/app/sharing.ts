// Checking that a share of a plan can be measured, and turning how long it lasts into a time.
import { planWindowName } from "../domain/grant";
import { isReadingCurrent, parseMs, windowOf } from "../quota/readings";
import type { Ends, LocalProvider, PlanShare, QuotaWindow } from "../types";
import { clock, type AppContext } from "./context";

export const TEN_YEARS_SECS = 10 * 365 * 24 * 3600;
const WINDOW_LENGTH_MS = { session: 5 * 3600_000, weekly: 7 * 24 * 3600_000 } as const;

function currentWindow(
  context: AppContext,
  providerId: string,
  window: PlanShare["window"],
  now: number,
): QuotaWindow | null {
  const reading = context.store.quotaReadings.get(providerId);
  if (!reading || !isReadingCurrent(reading, now)) return null;
  return windowOf(reading, window) ?? null;
}

/** Checks that a percentage of one of a provider's own plan limits can be shared. */
export function checkedWindow(context: AppContext, provider: LocalProvider, share: PlanShare): void {
  if (
    !share ||
    typeof share !== "object" ||
    !Number.isFinite(share.percent) ||
    share.percent <= 0 ||
    share.percent > 100
  ) {
    throw new Error("Pick a percentage between 1 and 100.");
  }
  if (share.window !== "session" && share.window !== "weekly") {
    throw new Error("Pick a limit to share.");
  }
  if (currentWindow(context, provider.id, share.window, clock(context)) !== null) return;
  throw new Error(
    `TokenShare can't read ${provider.displayName}'s ${planWindowName(share.window)} limit, so it can't share a percentage of it. Share dollars instead.`,
  );
}

function iso(ms: number): string {
  return new Date(Math.min(Math.max(ms, -8.64e15), 8.64e15)).toISOString();
}

/** Turns a choice of how long to share into a time. A reset uses the limit's own next reset. */
export function endsAt(
  context: AppContext,
  provider: LocalProvider,
  ends: Ends,
  now: number,
): string | null {
  if (!ends || typeof ends !== "object") throw new Error("invalid time value");
  switch (ends.kind) {
    case "never":
      return null;
    case "after": {
      const secs = ends.secs;
      if (typeof secs !== "number" || !Number.isFinite(secs) || !Number.isInteger(secs) || secs <= 0) {
        throw new Error("Limits have to be above zero.");
      }
      return iso(now + Math.min(secs, TEN_YEARS_SECS) * 1000);
    }
    case "reset": {
      const window = ends.window;
      if (window !== "session" && window !== "weekly") throw new Error("invalid time value");
      const limit = currentWindow(context, provider.id, window, now);
      if (!limit) {
        throw new Error(
          `TokenShare can't read when ${provider.displayName}'s ${planWindowName(window)} limit resets. Pick a length of time instead.`,
        );
      }
      const resets = parseMs(limit.resetsAt);
      if (resets !== null && resets > now) return iso(resets);
      const used = Number.isFinite(limit.usedPercent) ? limit.usedPercent : 100;
      if (resets === null && used > 0) {
        throw new Error(
          `TokenShare can't read when ${provider.displayName}'s ${planWindowName(window)} limit resets. Pick a length of time instead.`,
        );
      }
      return iso(now + WINDOW_LENGTH_MS[window]);
    }
    default:
      throw new Error("invalid time value");
  }
}
