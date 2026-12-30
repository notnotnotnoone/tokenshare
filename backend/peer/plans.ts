// How much of their own plans people in a squad have left. Everyone tells the others about
// themselves on each sync, and what they said is only kept until the app closes.
import { isReadingCurrent, parseMs, usedNow, windowOf } from "../quota/readings";
import type { Store } from "../store";
import type { PlanLeft } from "../types";
import { shortName } from "../util";

const WINDOWS = ["session", "weekly"] as const;
const MAX_PLANS = 16;

/** What this computer tells its squads: its tools whose limits were read lately. */
export function ownPlans(store: Store, now: number): PlanLeft[] {
  return store.state.localProviders
    .flatMap((provider) => {
      const tool = shortName(provider.displayName);
      const reading = store.quotaReadings.get(provider.id);
      if (!provider.enabled || !tool || !reading || !isReadingCurrent(reading, now)) return [];
      const windows = WINDOWS.flatMap((window) => {
        const own = windowOf(reading, window);
        if (!own) return [];
        const reset = parseMs(own.resetsAt);
        const left = Math.min(100, Math.max(0, 100 - usedNow(own, now)));
        return [{ window, left, resetsAt: reset !== null && reset > now ? own.resetsAt : null }];
      });
      return windows.length ? [{ tool, windows }] : [];
    })
    .slice(0, MAX_PLANS);
}

/** Keeps what a member said about themselves. Older versions say nothing. */
export function notePlans(store: Store, peerId: string, plans: PlanLeft[], now: number): void {
  if (plans.length) store.plans.set(peerId, { plans, at: now });
  else store.plans.delete(peerId);
}

/** What someone last said, without limits that have started over since. */
export function plansOf(store: Store, peerId: string, now: number): { plans: PlanLeft[]; at: number } | null {
  const known = store.plans.get(peerId);
  if (!known) return null;
  const plans = known.plans
    .map(({ tool, windows }) => ({ tool, windows: windows.filter(({ resetsAt }) => !resetsAt || Date.parse(resetsAt) > now) }))
    .filter(({ windows }) => windows.length > 0);
  return plans.length ? { plans, at: known.at } : null;
}
