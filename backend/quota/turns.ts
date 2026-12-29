// Friends' turns in progress and the readings that charge them to a plan share.
import type { Grant, PersistedState, QuotaReading, QuotaWindow } from "../types";
import { details, silentLog, type Log } from "../log";
import {
  MAX_CLOCK_SKEW_MS,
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
/** The same when what you spent yourself is known too, so your use can't end up on them by accident. */
export const PENDING_TURN_KEEP_KNOWN_MS = 24 * 60 * 60_000;
/** Bounds memory when readings stall or a tool never closes its turns. */
export const MAX_PENDING_TURNS = 500;

interface Turn {
  id: number;
  providerId: string;
  grantId: string;
  started: number;
  ended: number | null;
  cost: number;
  /** How much of the cost each limit has already gone up for. */
  counted: Record<PlanWindow, number>;
  /** Limits that went up after it ended. It has nothing to do with later rises of those. */
  settled: Set<PlanWindow>;
}

const KINDS: PlanWindow[] = ["session", "weekly"];

export interface TurnsOptions {
  /** Share the store's reading map so both see the same last readings. */
  readings?: Map<string, QuotaReading>;
  maxPercentPerUsd?: number;
  pendingKeepMs?: number;
  maxTurns?: number;
  readingMaxAgeMs?: number;
  /** What you spent on a plan yourself after `from`, up to `to`. Null when that can't be told. */
  ownCost?: (providerId: string, from: number, to: number) => number | null;
  log?: Log;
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
  readonly #ownCost: NonNullable<TurnsOptions["ownCost"]>;
  readonly #log: Log;
  /** When each limit last went up, by provider and limit. What was spent before that is behind it. */
  readonly #movedAt = new Map<string, number>();
  /** Plans on which what you spent yourself is known. */
  readonly #ownKnown = new Set<string>();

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
    this.#ownCost = options.ownCost ?? (() => null);
    this.#log = options.log ?? silentLog;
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
    const before = this.#turns.length;
    this.#turns = this.#turns.filter((t) => {
      const keepMs = this.#ownKnown.has(t.providerId) ? PENDING_TURN_KEEP_KNOWN_MS : this.#pendingKeepMs;
      return t.ended === null || (t.settled.size < KINDS.length && t.ended > now - keepMs);
    });
    const dropped = before - this.#turns.length;
    if (dropped > 0) this.#log.info("Pruned pending quota turns" + details({ dropped, remaining: this.#turns.length }));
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
      counted: { session: 0, weekly: 0 },
      settled: new Set(),
    });
    this.#trim();
    return id;
  }

  /** What a running turn has cost so far, in all. */
  progress(id: number, cost: number): void {
    const turn = this.#turns.find((t) => t.id === id);
    if (turn && turn.ended === null) turn.cost = Math.max(turn.cost, safeNonNegative(cost));
  }

  endTurn(id: number, cost: number, now = Date.now()): void {
    this.#prune(now);
    const turn = this.#turns.find((t) => t.id === id);
    if (!turn) return;
    turn.ended = now;
    turn.cost = Math.max(turn.cost, safeNonNegative(cost));
  }

  /**
   * Each turn's part of what one limit went up by until `readAt`, by what it cost since the last time
   * that limit went up. They add up to less than 1 when you spent some of it yourself.
   */
  #parts(providerId: string, kind: PlanWindow, readAt: number, notBefore: number | null): { turn: Turn; part: number; cost: number }[] {
    const turns = this.#turns.filter(
      (t) =>
        t.providerId === providerId &&
        t.started <= readAt &&
        !t.settled.has(kind) &&
        (notBefore === null || t.ended === null || t.ended >= notBefore),
    );
    if (!turns.length) return [];
    const since = Math.max(this.#movedAt.get(`${providerId}|${kind}`) ?? parseMs(this.readings.get(providerId)?.checkedAt) ?? 0, notBefore ?? 0);
    const own = safeNonNegative(this.#ownCost(providerId, since, readAt) ?? 0);
    const costs = turns.map((t) => Math.max(0, t.cost - t.counted[kind]));
    const known = costs.filter((cost) => cost > 0);
    // One that hasn't said what it cost is taken to be like the others. If you spent something
    // yourself, that is the likelier reason, and the turn still counts once it does say.
    const silent = own > 0 ? 0 : known.length ? known.reduce((a, b) => a + b, 0) / known.length : 1;
    const weights = costs.map((cost) => (cost > 0 ? cost : silent));
    const total = own + weights.reduce((a, b) => a + b, 0);
    if (!Number.isFinite(total) || total <= 0) return [];
    return turns.map((turn, i) => ({ turn, part: weights[i] / total, cost: costs[i] }));
  }

  /** Each grant's part of what a limit went up by until `readAt`. */
  countTurns(providerId: string, readAt: number, excludeEndedBefore: number | null = null, kind: PlanWindow = "session"): Map<string, number> {
    const parts = new Map<string, number>();
    for (const { turn, part } of this.#parts(providerId, kind, readAt, excludeEndedBefore)) {
      if (part > 0) parts.set(turn.grantId, (parts.get(turn.grantId) ?? 0) + part);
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
    if (readAt === null || readAt - now > MAX_CLOCK_SKEW_MS || !Array.isArray(reading.windows)) return false;
    const last = this.readings.get(providerId);
    if (last) {
      const lastAt = parseMs(last.checkedAt);
      if (lastAt !== null && lastAt >= readAt) return false;
    }
    const before = last && (this.#countFrom.get(last) ?? last);
    if (this.#ownCost(providerId, readAt, readAt) === null) this.#ownKnown.delete(providerId);
    else this.#ownKnown.add(providerId);
    this.#prune(now);
    let changed = false;
    for (const grant of grants) {
      if (grant.localProviderId !== providerId) continue;
      const share = grant.policy.planShare;
      if (!share) continue;
      const state = grantPlanState(grant, before, reading, share.window);
      if (!state) continue;
      let part = 0;
      if (state.reset) {
        this.#log.info("Plan window reset detected" + details({ provider: providerId, grant: grant.id, window: share.window, prevReset: grant.usage.planResetsAt, nextReset: state.window.resetsAt }));
      }
      if (state.rise > 0) {
        let charged = 0;
        for (const one of this.#parts(providerId, share.window, readAt, state.reset ? state.resetAtMs : null)) {
          if (one.turn.grantId !== grant.id) continue;
          // A tiny turn near a reading can't plausibly have used a huge part of the plan:
          // the rest is the lender's own use, not the friend's.
          const cap = one.cost > 0 ? one.cost * this.#maxPercentPerUsd : Infinity;
          const amount = Math.min(state.rise * one.part, cap);
          if (Number.isFinite(amount) && amount > 0) charged += amount;
        }
        part = Math.min(1, Math.max(0, charged / state.rise));
        if (part > 0) {
          this.#log.info("Charged plan rise to friend" + details({ provider: providerId, grant: grant.id, window: share.window, rise: state.rise.toFixed(2), part: part.toFixed(3), added: (state.rise * part).toFixed(2) }));
        }
      }
      if (chargePlan(grant, before, reading, part)) changed = true;
    }
    if (before) for (const kind of KINDS) if (riseSince(reading, before, kind) > 0) this.#settle(providerId, kind, readAt);
    this.readings.set(providerId, reading);
    this.#countFrom.set(reading, toCountFrom(reading, before, readAt));
    this.#prune(now);
    return changed;
  }

  /** What was spent up to a reading that went up is behind that rise, and isn't charged again. */
  #settle(providerId: string, kind: PlanWindow, readAt: number): void {
    this.#movedAt.set(`${providerId}|${kind}`, readAt);
    for (const turn of this.#turns) {
      if (turn.providerId !== providerId || turn.started > readAt) continue;
      turn.counted[kind] = turn.cost;
      if (turn.ended !== null && turn.ended <= readAt) turn.settled.add(kind);
    }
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
