// Friends' turns in progress and the readings that charge them to a plan share.
import type { Grant, PersistedState, QuotaReading, QuotaWindow } from "../types";
import {
  parseMs,
  READING_MAX_AGE_MS,
  remainingNow,
  riseSince,
  startedOver,
  windowOf,
} from "./readings";
import { clampUsed, countFrom } from "./resets";
import type { PlanWindow } from "../types";

/** A dollar of reported turn cost can plausibly account for at most this many plan points. */
export const DEFAULT_MAX_PERCENT_PER_USD = 100;
/** Finished turns whose rise has not shown up yet are kept this long, then dropped. */
export const PENDING_TURN_KEEP_MS = 15 * 60_000;
/** Bounds memory when readings stall or a tool never closes its turns. */
export const MAX_PENDING_TURNS = 500;

interface Turn {
  id: number;
  providerId: string;
  grantId: string;
  started: number;
  ended: number | null;
  cost: number;
}

export interface TurnsOptions {
  /** Share the store's reading map so both see the same last readings. */
  readings?: Map<string, QuotaReading>;
  maxPercentPerUsd?: number;
  pendingKeepMs?: number;
  maxTurns?: number;
  readingMaxAgeMs?: number;
}

interface GrantPlanState {
  window: QuotaWindow;
  beforeWindow: QuotaWindow | undefined;
  rise: number;
  reset: boolean;
  resetAtMs: number | null;
}

function safeUsed(value: number): number {
  if (!Number.isFinite(value)) return 100;
  return Math.min(100, Math.max(0, value));
}

function safeNonNegative(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.min(value, 1_000_000_000) : 0;
}

function grantPlanState(
  grant: Grant,
  before: QuotaReading | undefined,
  reading: QuotaReading,
  kind: PlanWindow,
): GrantPlanState | null {
  const window = windowOf(reading, kind);
  if (!window) return null;
  const beforeWindow = before ? windowOf(before, kind) : undefined;
  const readAt = parseMs(reading.checkedAt) ?? 0;
  const wasUsed = beforeWindow ? safeUsed(beforeWindow.usedPercent) : 0;
  const isUsed = safeUsed(window.usedPercent);
  const wasResetsAt = grant.usage.planResetsAt ?? beforeWindow?.resetsAt ?? null;
  const reset = startedOver(
    { resetsAt: wasResetsAt, usedPercent: wasUsed },
    { resetsAt: window.resetsAt, usedPercent: isUsed },
    readAt,
  );
  const resetAtMs = reset
    ? (parseMs(beforeWindow?.resetsAt ?? null) ??
      parseMs(grant.usage.planResetsAt ?? null) ??
      (before ? parseMs(before.checkedAt) : null))
    : null;
  return {
    window,
    beforeWindow,
    rise: before ? riseSince(reading, before, kind) : 0,
    reset,
    resetAtMs,
  };
}

/** Brings one plan share up to date with a new reading. `part` is how much of the rise is theirs. */
export function chargePlan(
  grant: Grant,
  before: QuotaReading | undefined,
  reading: QuotaReading,
  part: number,
): boolean {
  const share = grant.policy.planShare;
  if (!share) return false;
  const state = grantPlanState(grant, before, reading, share.window);
  if (!state) return false;
  const usage = grant.usage;
  const previousPct = safeNonNegative(usage.planUsedPct);
  const previousReset = usage.planResetsAt ?? null;
  let base = previousPct;
  if (state.reset) {
    base = 0;
    usage.planUsedPct = 0;
    usage.planResetsAt = state.window.resetsAt ?? null;
  } else if (state.window.resetsAt !== null) {
    // Keep following small reset-time wobbles so they don't add up to a false reset later.
    usage.planResetsAt = state.window.resetsAt;
  }
  const fraction = Number.isFinite(part) ? Math.min(1, Math.max(0, part)) : 0;
  const add = Number.isFinite(state.rise) ? state.rise * fraction : 0;
  usage.planUsedPct = Math.min(1_000_000_000, Math.max(0, base + (Number.isFinite(add) ? add : 0)));
  return usage.planUsedPct !== previousPct || (usage.planResetsAt ?? null) !== previousReset;
}

/** `reading` with what the next rise counts from. A limit without a reset time can really go down. */
function toCountFrom(reading: QuotaReading, before: QuotaReading | undefined, readAt: number): QuotaReading {
  const windows = reading.windows.map((window) => {
    const was = before?.windows.find((one) => one.id === window.id);
    if (!was?.resetsAt || !window.resetsAt || startedOver(was, window, readAt)) return window;
    return { ...window, usedPercent: countFrom(clampUsed(was.usedPercent), clampUsed(window.usedPercent)) };
  });
  return { ...reading, windows };
}

export class Turns {
  /** The lender's last reading, by local provider id. */
  readonly readings: Map<string, QuotaReading>;
  /** What a reading's successor is compared with. */
  readonly #countFrom = new WeakMap<QuotaReading, QuotaReading>();
  #turns: Turn[] = [];
  #nextId = 0;
  readonly #maxPercentPerUsd: number;
  readonly #pendingKeepMs: number;
  readonly #maxTurns: number;
  readonly #readingMaxAgeMs: number;

  constructor(options: TurnsOptions = {}) {
    this.readings = options.readings ?? new Map();
    this.#maxPercentPerUsd =
      options.maxPercentPerUsd !== undefined &&
      Number.isFinite(options.maxPercentPerUsd) &&
      options.maxPercentPerUsd > 0
        ? options.maxPercentPerUsd
        : DEFAULT_MAX_PERCENT_PER_USD;
    this.#pendingKeepMs =
      options.pendingKeepMs !== undefined && Number.isFinite(options.pendingKeepMs) && options.pendingKeepMs > 0
        ? options.pendingKeepMs
        : PENDING_TURN_KEEP_MS;
    this.#maxTurns =
      options.maxTurns !== undefined && Number.isInteger(options.maxTurns) && options.maxTurns > 0
        ? options.maxTurns
        : MAX_PENDING_TURNS;
    this.#readingMaxAgeMs =
      options.readingMaxAgeMs !== undefined &&
      Number.isFinite(options.readingMaxAgeMs) &&
      options.readingMaxAgeMs > 0
        ? options.readingMaxAgeMs
        : READING_MAX_AGE_MS;
  }

  get size(): number {
    return this.#turns.length;
  }

  reading(providerId: string): QuotaReading | undefined {
    return this.readings.get(providerId);
  }

  #trim(): void {
    if (this.#turns.length > this.#maxTurns) {
      this.#turns.splice(0, this.#turns.length - this.#maxTurns);
    }
  }

  #prune(now: number): void {
    const cutoff = now - this.#pendingKeepMs;
    this.#turns = this.#turns.filter((t) => t.ended === null || t.ended > cutoff);
    this.#trim();
  }

  /** Notes that a friend's turn has begun. Returns what to end it with. */
  startTurn(grant: Pick<Grant, "id" | "localProviderId">, now = Date.now()): number {
    this.#prune(now);
    const id = this.#nextId++;
    this.#turns.push({
      id,
      providerId: grant.localProviderId,
      grantId: grant.id,
      started: now,
      ended: null,
      cost: 0,
    });
    this.#trim();
    return id;
  }

  endTurn(id: number, cost: number, now = Date.now()): void {
    this.#prune(now);
    const turn = this.#turns.find((t) => t.id === id);
    if (!turn) return;
    turn.ended = now;
    turn.cost = safeNonNegative(cost);
  }

  #eligible(providerId: string, readAt: number, excludeEndedBefore: number | null): Turn[] {
    return this.#turns.filter(
      (t) =>
        t.providerId === providerId &&
        t.started <= readAt &&
        (excludeEndedBefore === null || t.ended === null || t.ended >= excludeEndedBefore),
    );
  }

  #weights(turns: Turn[]): { weights: number[]; total: number } {
    const known: number[] = [];
    for (const turn of turns) {
      if (turn.cost > 0 && Number.isFinite(turn.cost)) known.push(turn.cost);
    }
    const average = known.length === 0 ? 1 : known.reduce((a, b) => a + b, 0) / known.length;
    const weights = turns.map((t) => (t.cost > 0 && Number.isFinite(t.cost) ? t.cost : average));
    const sum = weights.reduce((a, b) => a + b, 0);
    return { weights, total: Number.isFinite(sum) && sum > 0 ? sum : 1 };
  }

  /** Each grant's part of what was used up to `readAt`, adding up to 1, by cost. */
  countTurns(providerId: string, readAt: number, excludeEndedBefore: number | null = null): Map<string, number> {
    const turns = this.#eligible(providerId, readAt, excludeEndedBefore);
    const { weights, total } = this.#weights(turns);
    const parts = new Map<string, number>();
    for (let i = 0; i < turns.length; i++) {
      const grantId = turns[i].grantId;
      parts.set(grantId, (parts.get(grantId) ?? 0) + weights[i] / total);
    }
    return parts;
  }

  /**
   * Stores a reading if it is newer, and counts what the plan lost since the last one against the
   * friends who were using it. Returns whether any friend's count changed.
   */
  takeReading(
    providerId: string,
    reading: QuotaReading,
    grants: Grant[],
    now = Date.now(),
  ): boolean {
    const readAt = parseMs(reading.checkedAt);
    if (readAt === null || !Array.isArray(reading.windows)) return false;
    const last = this.readings.get(providerId);
    if (last) {
      const lastAt = parseMs(last.checkedAt);
      if (lastAt !== null && lastAt >= readAt) return false;
    }
    const before = last && (this.#countFrom.get(last) ?? last);
    this.#prune(now);
    const base = this.#eligible(providerId, readAt, null);
    let observedRise = false;
    let changed = false;
    for (const grant of grants) {
      if (grant.localProviderId !== providerId) continue;
      const share = grant.policy.planShare;
      if (!share) continue;
      const state = grantPlanState(grant, before, reading, share.window);
      if (!state) continue;
      if (state.rise > 0) observedRise = true;
      let part = 0;
      if (state.rise > 0) {
        const turns =
          state.reset && state.resetAtMs !== null
            ? base.filter((t) => t.ended === null || t.ended >= state.resetAtMs!)
            : base;
        if (turns.length > 0) {
          const { weights, total } = this.#weights(turns);
          let charged = 0;
          for (let i = 0; i < turns.length; i++) {
            if (turns[i].grantId !== grant.id) continue;
            const raw = state.rise * (weights[i] / total);
            // A tiny turn near a reading can't plausibly have used a huge part of the plan:
            // the rest is the lender's own use, not the friend's.
            const cap = turns[i].cost > 0 ? turns[i].cost * this.#maxPercentPerUsd : Infinity;
            const amount = Math.min(raw, cap);
            if (Number.isFinite(amount) && amount > 0) charged += amount;
          }
          part = Math.min(1, Math.max(0, charged / state.rise));
        }
      }
      if (chargePlan(grant, before, reading, part)) changed = true;
    }
    this.readings.set(providerId, reading);
    this.#countFrom.set(reading, toCountFrom(reading, before, readAt));
    if (observedRise) {
      // Finished turns from before this reading were absorbed; don't bill them again.
      this.#turns = this.#turns.filter(
        (t) => !(t.providerId === providerId && t.ended !== null && t.ended <= readAt),
      );
    }
    this.#prune(now);
    return changed;
  }

  /**
   * What the lender has left on the plan behind one tool: measured if fresh, else typed in.
   * Unknown stays null, never a full plan.
   */
  lenderRemaining(
    state: Pick<PersistedState, "lenderRemainingPct"> | null | undefined,
    providerId: string,
    now = Date.now(),
  ): number | null {
    const reading = this.readings.get(providerId);
    if (reading) {
      const measured = remainingNow(reading, now, this.#readingMaxAgeMs);
      if (measured !== null) return measured;
    }
    const typed = state?.lenderRemainingPct;
    if (typeof typed === "number" && Number.isFinite(typed) && typed >= 0 && typed <= 100) return typed;
    return null;
  }
}
