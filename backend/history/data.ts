// What happened on the lender's plans: friends' turns, who used what and when, and the plan readings
// that say how much it came to. Uses nothing from Node, so the window's sample data runs on it too.
// `store.ts` keeps it on disk.
import type {
  BlockedTry,
  HistoryPerson,
  LimitSplit,
  Pace,
  PastTurn,
  PlanWindow,
  SplitPart,
  TurnPage,
  TurnQuery,
  TurnTotals,
  UsageQuery,
  UsageRows,
  Who,
} from "../../src/types";
import { countFrom, startedOver } from "../quota/resets";

const MINUTE = 60_000;
export const STEP_MS = 10_000;
export const HOUR_MS = 60 * MINUTE;
export const DAY_MS = 24 * HOUR_MS;
/** Detail older than this is added up by the hour. */
export const KEEP_DETAIL_MS = 31 * DAY_MS;
/** Longer than this between two readings, and nobody was watching. */
export const BLIND_MS = 15 * MINUTE;
/** A friend's cost this long before a reading can still be behind a rise it shows. */
const PENDING_MS = 15 * MINUTE;
/** Your own answers are kept to the minute. There are many, and nobody looks at them closer than that. */
const OWN_STEP_MS = MINUTE;
/** The same limit on what a dollar can account for as `quota/turns.ts`, so both say the same. */
const MAX_POINTS_PER_USD = 100;
/** How often a reading that changes nothing is kept, to show somebody was watching. */
const REPEAT_MS = 5 * MINUTE;
const RATE_MS = 7 * DAY_MS;

export const YOU: Who = "you";
export const CLOSED: Who = "closed";
export const WINDOW_MS: Record<PlanWindow, number> = { session: 5 * HOUR_MS, weekly: 7 * DAY_MS };
const KINDS: PlanWindow[] = ["session", "weekly"];

/** Something used from `at` on, spread evenly over `ms`. Rows only ever add up. */
export interface UsageRow {
  at: number;
  ms: number;
  provider: string;
  who: Who;
  usd: number;
  tokens: number;
  /** Points of each limit. */
  session: number;
  weekly: number;
}

export interface LimitReading {
  used: number;
  resetsAt: number | null;
}

export interface PlanReading {
  at: number;
  provider: string;
  session: LimitReading | null;
  weekly: LimitReading | null;
  /** What you spent yourself was known, so what went on since the reading before is accounted for. */
  own?: boolean;
}

export interface BlindSpot {
  provider: string;
  from: number;
  to: number;
}

/** What is left of a day once it is added up by the hour. */
export interface DayTotals {
  rows: UsageRow[];
  readings: PlanReading[];
  blind: BlindSpot[];
}

/** Told about everything new, so it can be saved. */
export interface Sink {
  row(row: UsageRow): void;
  reading(reading: PlanReading): void;
  turn(turn: PastTurn): void;
  blocked(blocked: BlockedTry): void;
}

export const NO_SINK: Sink = { row() {}, reading() {}, turn() {}, blocked() {} };

interface Provider {
  readings: PlanReading[];
  /** What the next rise of each limit counts from. */
  from: Record<PlanWindow, LimitReading | null>;
  /** When each limit was last seen to move. */
  moved: Record<PlanWindow, number>;
  /** The first use of each limit and the first cost, and the last cost. */
  first: Record<PlanWindow | "usd", number>;
  lastCost: number;
}

export interface Amounts {
  usd: number;
  tokens: number;
}

interface Running {
  turn: PastTurn;
  soFar: Amounts;
  steps: Map<number, Amounts>;
}

/** What you spent yourself after `from`, up to `to`. Null when that can't be told. */
export type OwnUses = (from: number, to: number) => { at: number; usd: number }[] | null;

/** Where part of a rise belongs. Weights are parts of the whole rise, so they add up to 1 at most. */
interface Place {
  at: number;
  ms: number;
  who: Who;
  weight: number;
}

const stepOf = (at: number) => Math.floor(at / STEP_MS) * STEP_MS;
export const dayOf = (at: number) => Math.floor(at / DAY_MS);
const rowKey = (row: UsageRow) => `${row.at}|${row.ms}|${row.provider}|${row.who}`;
const amount = (value: number) => (Number.isFinite(value) && value > 0 ? value : 0);

function sum(values: Iterable<number>): number {
  let total = 0;
  for (const value of values) total += value;
  return total;
}

export const isWasted = (turn: PastTurn) => turn.end === "failed" || turn.end === "stopped";

export class HistoryData {
  readonly turns = new Map<string, PastTurn>();
  readonly blocked: BlockedTry[] = [];
  readonly #names = new Map<Who, string>([
    [YOU, "You"],
    [CLOSED, "Unknown"],
  ]);
  /** Exact rows, by day and then by what they are about. */
  readonly #days = new Map<number, Map<string, UsageRow>>();
  /** Rows of the days already added up by the hour. */
  readonly #hours = new Map<string, UsageRow>();
  readonly #blind: BlindSpot[] = [];
  readonly #providers = new Map<string, Provider>();
  readonly #running = new Map<string, Running>();
  /** The first day still kept in detail. Before it, readings are hourly and gaps between them mean nothing. */
  #exactDay = -Infinity;
  #rates = new Map<string, { at: number; perUsd: number; perSession: number }>();
  #dirtyReadings = new Map<string, PlanReading>();

  constructor(readonly sink: Sink = NO_SINK) {}

  /* Filling it in. What is loaded isn't saved again. */

  loadTurn(turn: PastTurn): void {
    this.turns.set(turn.id, turn);
    this.#names.set(turn.who, turn.name);
  }

  loadBlocked(blocked: BlockedTry): void {
    this.blocked.push(blocked);
  }

  loadRow(row: UsageRow): void {
    const day = dayOf(row.at);
    let rows = this.#days.get(day);
    if (!rows) this.#days.set(day, (rows = new Map()));
    addRow(rows, row);
    this.#seen(row);
  }

  #seen(row: UsageRow): void {
    const provider = this.#provider(row.provider);
    for (const field of ["session", "weekly", "usd"] as const) if (row[field] > 0) provider.first[field] = Math.min(provider.first[field], row.at);
    if (row.usd > 0) provider.lastCost = Math.max(provider.lastCost, row.at);
  }

  loadReading(reading: PlanReading): void {
    const provider = this.#provider(reading.provider);
    const last = provider.readings.at(-1);
    if (last && reading.at <= last.at) {
      // It was split again later, once what you spent was known.
      if (reading.own && reading.at === last.at) last.own = true;
      return;
    }
    for (const kind of KINDS) {
      const [was, is] = [provider.from[kind], reading[kind]];
      // A limit without a reset time can really go down.
      const same = was && is && was.resetsAt !== null && is.resetsAt !== null && !resetBetween(was, is, reading.at);
      const next = same ? { ...is, used: countFrom(was.used, is.used) } : is && { ...is };
      if (moved(was, next, reading.at)) provider.moved[kind] = reading.at;
      provider.from[kind] = next;
    }
    provider.readings.push(reading);
  }

  /** A day that was added up by the hour. These go in oldest first, before any detail. */
  loadDay(day: number, { rows, readings, blind }: DayTotals): void {
    for (const row of rows) {
      addRow(this.#hours, row);
      this.#seen(row);
    }
    for (const reading of readings) this.loadReading(reading);
    this.#blind.push(...blind);
    this.#exactDay = Math.max(this.#exactDay, day + 1);
  }

  #provider(id: string): Provider {
    let provider = this.#providers.get(id);
    if (!provider) this.#providers.set(id, (provider = { readings: [], from: { session: null, weekly: null }, moved: { session: 0, weekly: 0 }, first: { session: Infinity, weekly: Infinity, usd: Infinity }, lastCost: 0 }));
    return provider;
  }

  #add(row: UsageRow): void {
    if (!row.usd && !row.tokens && !row.session && !row.weekly) return;
    this.loadRow(row);
    this.sink.row(row);
  }

  /* Friends' turns */

  startTurn(turn: Omit<PastTurn, "ms" | "usd" | "tokens" | "steps" | "end" | "why">): void {
    const running: PastTurn = { ...turn, ms: null, usd: 0, tokens: 0, steps: null, end: "running", why: null };
    this.loadTurn(running);
    this.#running.set(turn.id, { turn: running, soFar: { usd: 0, tokens: 0 }, steps: new Map() });
    this.sink.turn(running);
  }

  /** What a running turn has used so far, in all. */
  progress(id: string, { usd, tokens }: Amounts, now: number): void {
    const running = this.#running.get(id);
    if (!running) return;
    const { turn, soFar, steps } = running;
    const more = { usd: Math.max(0, amount(usd) - soFar.usd), tokens: Math.max(0, amount(tokens) - soFar.tokens) };
    if (!more.usd && !more.tokens) return;
    const at = stepOf(now);
    for (const total of [soFar, turn]) (total.usd += more.usd), (total.tokens += more.tokens);
    const step = steps.get(at) ?? { usd: 0, tokens: 0 };
    steps.set(at, { usd: step.usd + more.usd, tokens: step.tokens + more.tokens });
    this.#add({ at, ms: STEP_MS, provider: turn.providerId, who: turn.who, ...more, session: 0, weekly: 0 });
  }

  /** `final` is null when the tool never said what the turn used. What was seen on the way then stands. */
  endTurn(id: string, final: Amounts | null, end: PastTurn["end"], why: PastTurn["why"], steps: number | null, now: number): void {
    const running = this.#running.get(id);
    if (!running) return;
    this.#running.delete(id);
    const { turn } = running;
    if (final) this.#settle(running, { usd: amount(final.usd), tokens: amount(final.tokens) }, now);
    Object.assign(turn, { ms: Math.max(0, now - turn.at), steps, end, why });
    this.sink.turn(turn);
  }

  /** Makes the rows a turn left behind add up to what it was charged. */
  #settle({ turn, soFar, steps }: Running, final: Amounts, now: number): void {
    const base = { provider: turn.providerId, who: turn.who, session: 0, weekly: 0 };
    const change = (is: number, was: number) => (was > 0 ? is / was - 1 : 0);
    const by = { usd: change(final.usd, soFar.usd), tokens: change(final.tokens, soFar.tokens) };
    for (const [at, step] of steps) this.#add({ ...base, at, ms: STEP_MS, usd: step.usd * by.usd, tokens: step.tokens * by.tokens });
    // Nothing was said on the way, so all that is known is when the turn ran.
    const at = stepOf(turn.at);
    const ms = Math.max(STEP_MS, stepOf(now) + STEP_MS - at);
    this.#add({ ...base, at, ms, usd: soFar.usd ? 0 : final.usd, tokens: soFar.tokens ? 0 : final.tokens });
    Object.assign(turn, final);
  }

  /** Something learned after a turn ended, such as that its changes never arrived. */
  amendTurn(id: string, end: PastTurn["end"], why: PastTurn["why"]): void {
    const turn = this.turns.get(id);
    if (turn?.end !== "done") return;
    Object.assign(turn, { end, why });
    this.sink.turn(turn);
  }

  /** A turn that never got as far as running, or one from before the history was kept. */
  addTurn(turn: PastTurn, withCost = true): void {
    if (this.turns.has(turn.id)) return;
    this.loadTurn(turn);
    this.sink.turn(turn);
    if (withCost) this.#add({ at: stepOf(turn.at), ms: STEP_MS, provider: turn.providerId, who: turn.who, usd: turn.usd, tokens: turn.tokens, session: 0, weekly: 0 });
  }

  addBlocked(blocked: BlockedTry): void {
    this.loadBlocked(blocked);
    this.sink.blocked(blocked);
  }

  running(): PastTurn[] {
    return [...this.#running.values()].map((one) => one.turn);
  }

  /* Plan readings */

  /** Takes a new reading, and works out who used what was used since the last one. */
  takeReading(reading: PlanReading, ownUses: OwnUses = () => null): void {
    const last = this.latest(reading.provider);
    if (last && reading.at <= last.at) return;
    const own = ownUses(reading.at, reading.at) !== null;
    if (own) this.#splitAgain(reading.provider, ownUses);
    this.#split(reading, ownUses);
    this.#keepReading(own ? { ...reading, own } : reading, this.#provider(reading.provider).readings);
  }

  /** Splits this week's readings again if some were split without knowing what you spent. */
  #splitAgain(id: string, ownUses: OwnUses): void {
    const provider = this.#provider(id);
    const latest = provider.readings.at(-1);
    if (!latest) return;
    const from = stepOf(this.#windowStart("weekly", latest)) - 5 * MINUTE;
    const [before, week] = [provider.readings.filter((one) => one.at < from), provider.readings.filter((one) => one.at >= from)];
    if (week.every((one) => one.own)) return;
    // Rows only ever add up, so what was wrong is taken off again.
    for (const row of this.#rows(id, from, latest.at + DAY_MS)) {
      if (row.at >= from && (row.session || row.weekly)) this.#add({ ...row, usd: 0, tokens: 0, session: -row.session, weekly: -row.weekly });
    }
    Object.assign(provider, { readings: [], from: { session: null, weekly: null }, moved: { session: 0, weekly: 0 } });
    this.#dirtyReadings.delete(id);
    for (const one of before) this.loadReading(one);
    for (const one of week) {
      const known = { ...one, own: true };
      this.#split(known, ownUses);
      this.loadReading(known);
      this.sink.reading(known);
    }
  }

  #split(reading: PlanReading, ownUses: OwnUses): void {
    const { readings, from: countedFrom, moved: movedAt } = this.#provider(reading.provider);
    const last = readings.at(-1);
    const blind = !last || reading.at - last.at > BLIND_MS;
    for (const kind of KINDS) {
      const is = reading[kind];
      if (!is) continue;
      const was = countedFrom[kind];
      const over = resetBetween(was, is, reading.at);
      const rise = !was || over ? is.used : is.used - was.used;
      if (!(rise > 0)) continue;
      const began = is.resetsAt === null ? null : is.resetsAt - WINDOW_MS[kind];
      let from = Math.max(last?.at ?? began ?? 0, reading.at - WINDOW_MS[kind]);
      // Nothing that counts here was used before this limit started.
      if ((!was || over) && began !== null && began < reading.at) from = Math.max(from, began);
      let places: Place[] = [];
      let rest = blind ? CLOSED : YOU;
      // The plan's own number says nothing about who. What everyone spent since it last went up does,
      // also while nobody was watching.
      const since = Math.max(over || !was ? 0 : movedAt[kind], from - (over || !was ? 0 : WINDOW_MS[kind]), began ?? 0);
      const own = ownUses(since, reading.at);
      if (own) {
        rest = YOU;
        places = this.#byCost(reading, since, rise, own);
      } else if (!blind) {
        // What a friend used before the last reading may only show up in this one.
        const pending = Math.max(movedAt[kind], over ? from : last.at - PENDING_MS);
        // The 5-hour limit's use from before this week says nothing about this week's.
        const thisWeek = over ? from : Math.max(movedAt.weekly, began ?? 0, reading.at - WINDOW_MS.weekly);
        places = (kind === "weekly" && this.#sameAsSession(reading, thisWeek)) || this.#byCost(reading, pending, rise);
      } else {
        // Even when the plan wasn't checked for a while, recorded turns still say who spent what.
        places = this.#byCost(reading, since, rise);
      }
      this.#place(reading, kind, rise, places, from, rest);
    }
  }

  #keepReading(reading: PlanReading, readings: PlanReading[]): void {
    const [before, last] = [readings.at(-2), readings.at(-1)];
    const unchanged = (one: PlanReading) =>
      KINDS.every((kind) => one[kind]?.used === reading[kind]?.used && near(one[kind]?.resetsAt, reading[kind]?.resetsAt));
    if (before && last && Boolean(last.own) === Boolean(reading.own) && reading.at - before.at < REPEAT_MS && unchanged(before) && unchanged(last)) {
      last.at = reading.at;
      // Follow small reset-time wobble so it doesn't accumulate into a false reset later.
      const provider = this.#provider(reading.provider);
      for (const kind of KINDS) {
        if (last[kind] && reading[kind]) {
          last[kind] = { ...last[kind], resetsAt: reading[kind].resetsAt };
          if (provider.from[kind]) provider.from[kind] = { ...provider.from[kind], resetsAt: reading[kind].resetsAt };
        }
      }
      this.#dirtyReadings.set(reading.provider, last);
      return;
    }
    const dirty = this.#dirtyReadings.get(reading.provider);
    if (dirty) {
      this.sink.reading({ ...dirty });
      this.#dirtyReadings.delete(reading.provider);
    }
    this.loadReading(reading);
    this.sink.reading(reading);
  }

  /** Flushes any coalesced unchanged-reading timestamps so restarts keep accurate freshness. */
  flushReadings(): void {
    for (const reading of this.#dirtyReadings.values()) {
      this.sink.reading({ ...reading });
    }
    this.#dirtyReadings.clear();
  }

  /** Puts a rise where it belongs. What no place accounts for is `rest`'s, spread evenly from `from`. */
  #place(reading: PlanReading, kind: PlanWindow, rise: number, places: Place[], from: number, rest: Who): void {
    const add = (at: number, ms: number, who: Who, points: number) =>
      this.#add({ at, ms, provider: reading.provider, who, usd: 0, tokens: 0, session: 0, weekly: 0, [kind]: points });
    for (const place of places) add(place.at, place.ms, place.who, rise * place.weight);
    const left = 1 - sum(places.map((place) => place.weight));
    if (left < 1e-9) return;
    const at = stepOf(from);
    add(at, Math.max(STEP_MS, stepOf(reading.at) + STEP_MS - at), rest, rise * left);
  }

  /** Parts of a rise by what everyone spent since `since`, the way `quota/turns.ts` charges friends. */
  #byCost(reading: PlanReading, since: number, rise: number, own: { at: number; usd: number }[] = []): Place[] {
    const start = stepOf(since);
    const end = stepOf(reading.at) + STEP_MS;
    const costs: Place[] = [];
    for (const row of this.#rows(reading.provider, since, end)) {
      const inside = overlap(row, start, end);
      if (row.usd > 0 && inside > 0) {
        const at = Math.max(row.at, start);
        costs.push({ at, ms: Math.min(row.at + row.ms, end) - at, who: row.who, weight: row.usd * inside });
      }
    }
    const yours = new Map<number, number>();
    for (const { at, usd } of own) {
      const step = Math.floor(at / OWN_STEP_MS) * OWN_STEP_MS;
      yours.set(step, (yours.get(step) ?? 0) + usd);
    }
    for (const [step, usd] of yours) {
      const at = Math.max(step, start);
      costs.push({ at, ms: Math.max(STEP_MS, Math.min(step + OWN_STEP_MS, end) - at), who: YOU, weight: usd });
    }
    // If you spent something yourself, that is likelier behind it than a turn that hasn't said anything.
    const silent = yours.size ? [] : this.running().filter((turn) => turn.providerId === reading.provider && !turn.usd && turn.at <= reading.at);
    if (!costs.length && !silent.length) return [];
    const cost = sum(costs.map((one) => one.weight));
    // A tool that hasn't said anything yet is taken to use as much as the average friend.
    const each = costs.length ? cost / new Set(costs.map((one) => one.who)).size : 1;
    const total = cost + silent.length * each;
    return [
      // A tiny turn can't have used a big part of the plan. The rest was the lender.
      ...costs.map((one) => ({ ...one, weight: Math.min(one.weight / total, (one.weight * MAX_POINTS_PER_USD) / rise) })),
      ...silent.map((turn) => {
        const at = stepOf(Math.max(turn.at, since));
        return { at, ms: Math.max(STEP_MS, end - at), who: turn.who, weight: each / total };
      }),
    ];
  }

  /** The weekly limit moves too rarely to show who moved it, so it is split the way the 5-hour one was since then. */
  #sameAsSession(reading: PlanReading, since: number): Place[] | null {
    const parts: Place[] = [];
    for (const row of this.#rows(reading.provider, since, reading.at + STEP_MS)) {
      if (row.session > 0 && row.at >= stepOf(since)) parts.push({ at: row.at, ms: row.ms, who: row.who, weight: row.session });
    }
    if (!parts.length) return null;
    const total = sum(parts.map((one) => one.weight));
    return parts.map((one) => ({ ...one, weight: one.weight / total }));
  }

  /* Looking things up */

  /** Exact rows about one plan that touch a stretch of time. Copied, as finding them can lead to adding more. */
  #rows(provider: string, from: number, to: number): UsageRow[] {
    const found: UsageRow[] = [];
    for (const [day, rows] of this.#days) {
      // Nothing is spread over more than the longest limit.
      if (day > dayOf(to) || day < dayOf(from - WINDOW_MS.weekly) - 1) continue;
      for (const row of rows.values()) if (row.provider === provider && row.at < to && row.at + row.ms > from) found.push(row);
    }
    return found;
  }

  latest(provider: string): PlanReading | null {
    return this.#providers.get(provider)?.readings.at(-1) ?? null;
  }

  person(who: Who): HistoryPerson {
    return { who, name: this.#names.get(who) ?? "Someone" };
  }

  listTurns({ who, providerId, from, to, wasted, skip, limit }: TurnQuery): TurnPage {
    const matching = [...this.turns.values()].filter((turn) => {
      const until = turn.at + (turn.ms ?? (turn.end === "running" ? Infinity : 0));
      return (
        (who === null || turn.who === who) && (providerId === null || turn.providerId === providerId) && (to === null || turn.at < to) && (from === null || until >= from)
      );
    });
    matching.sort((a, b) => b.at - a.at);
    const bad = matching.filter(isWasted);
    const reasons = new Map<string, TurnPage["wasted"]["reasons"][number]>();
    for (const turn of bad) {
      const why = turn.why ?? "tool";
      const reason = reasons.get(why) ?? { why, end: turn.end as "stopped" | "failed", turns: 0, usd: 0, tokens: 0 };
      reasons.set(why, { ...reason, turns: reason.turns + 1, usd: reason.usd + turn.usd, tokens: reason.tokens + turn.tokens });
    }
    const people = new Set([...this.turns.values()].map((turn) => turn.who));
    return {
      turns: (wasted ? bad : matching).slice(skip, skip + limit).map((turn) => ({ ...turn })),
      all: totals(matching),
      wasted: { ...totals(bad), reasons: [...reasons.values()].sort((a, b) => b.usd - a.usd || b.turns - a.turns) },
      people: [...people].map((one) => this.person(one)).sort((a, b) => a.name.localeCompare(b.name)),
    };
  }

  /** How many points of a limit someone used since a moment, as far as is known. */
  pointsSince(provider: string, who: Who, kind: PlanWindow, from: number, now: number): number {
    const reading = this.latest(provider);
    if (!reading?.[kind]) return 0;
    // What went off before the last reset is back again.
    const start = Math.max(from, this.#windowStart(kind, reading));
    const rows = this.#rows(provider, start, now + STEP_MS).filter((row) => row.who === who);
    return Math.min(reading[kind].used, sum(rows.map((row) => row[kind] * overlap(row, start, now + STEP_MS))));
  }

  /** Who used the 5-hour and weekly limits since they last reset. */
  split(provider: string, now: number): LimitSplit[] {
    const reading = this.latest(provider);
    if (!reading) return [];
    return KINDS.flatMap((kind) => {
      const limit = reading[kind];
      // Once it has reset, the last reading says nothing about the one running now.
      if (!limit || (limit.resetsAt !== null && limit.resetsAt <= now)) return [];
      const from = this.#windowStart(kind, reading);
      const parts = new Map<Who, SplitPart>();
      const part = (who: Who) => {
        let one = parts.get(who);
        if (!one) parts.set(who, (one = { ...this.person(who), points: 0, usd: 0, turns: 0 }));
        return one;
      };
      for (const row of this.#rows(provider, from, now + STEP_MS)) {
        if (!row[kind] && !row.usd) continue;
        const inside = overlap(row, from, now + STEP_MS);
        const one = part(row.who);
        one.points += row[kind] * inside;
        one.usd += row.usd * inside;
      }
      for (const turn of this.turns.values()) {
        if (turn.providerId === provider && turn.at < now && (turn.end === "running" || turn.at + (turn.ms ?? 0) >= from)) part(turn.who).turns++;
      }
      parts.delete(YOU);
      const others = sum([...parts.values()].map((one) => one.points));
      // Rounding can push the parts past the whole.
      if (others > limit.used) for (const one of parts.values()) one.points *= limit.used / others;
      const you: SplitPart = { ...this.person(YOU), points: Math.max(0, limit.used - others), usd: 0, turns: 0 };
      const listed = [you, ...parts.values()].filter((one) => one.points > 0.005 || one.turns > 0).sort((a, b) => b.points - a.points);
      return [{ window: kind, from, resetsAt: limit.resetsAt, readAt: reading.at, used: limit.used, parts: listed }];
    });
  }

  #windowStart(kind: PlanWindow, reading: PlanReading): number {
    const resetsAt = reading[kind]?.resetsAt ?? null;
    if (resetsAt !== null) return resetsAt - WINDOW_MS[kind];
    // Without a reset time, a drop is the only sign of one.
    const { readings } = this.#provider(reading.provider);
    for (let i = readings.length - 1; i > 0; i--) {
      if (resetBetween(readings[i - 1][kind], readings[i][kind], readings[i].at)) return readings[i - 1].at;
    }
    return reading.at - WINDOW_MS[kind];
  }

  /** Whether a limit will last until it resets, going by the last hour (5-hour limit) or day (weekly limit). */
  pace(provider: string, kind: PlanWindow, now: number): Pace {
    const unknown: Pace = { status: "unknown", perHour: 0, yours: 0, at: null, overMs: 0 };
    const reading = this.latest(provider);
    const limit = reading?.[kind];
    if (!reading || !limit || now - reading.at > BLIND_MS || (limit.resetsAt !== null && limit.resetsAt <= now)) return unknown;
    if (limit.used >= 100) return { ...unknown, status: "empty" };

    const { readings } = this.#provider(provider);
    const [look, least] = kind === "session" ? [HOUR_MS, 15 * MINUTE] : [DAY_MS, 6 * HOUR_MS];
    let from = Math.max(this.#windowStart(kind, reading), reading.at - look, readings[0].at);
    if (kind === "session") {
      // How fast it went while nobody was watching says little about now.
      for (let i = readings.length - 1; i > 0 && readings[i].at > from; i--) if (readings[i].at - readings[i - 1].at > BLIND_MS) from = readings[i].at;
    }
    const overMs = reading.at - from;
    if (overMs < least) return unknown;

    let [all, yours] = [0, 0];
    for (const row of this.#rows(provider, from, reading.at + STEP_MS)) {
      const points = row[kind] * overlap(row, from, reading.at + STEP_MS);
      all += points;
      if (row.who === YOU) yours += points;
    }
    const perHour = (all / overMs) * HOUR_MS;
    const pace = { ...unknown, perHour, yours: (yours / overMs) * HOUR_MS, overMs };
    if (perHour <= 0.01) return { ...pace, status: "idle" };
    const at = reading.at + ((100 - limit.used) / perHour) * HOUR_MS;
    if (limit.resetsAt !== null && at >= limit.resetsAt) return { ...pace, status: "lasts" };
    return { ...pace, status: "runsOut", at: Math.max(now, at) };
  }

  /** What a friend's dollar, and one point of the 5-hour limit, came to on the weekly limit lately. */
  #rateOf(provider: string, now: number): { perUsd: number; perSession: number } {
    const cached = this.#rates.get(provider);
    if (cached && Math.abs(now - cached.at) < MINUTE) return cached;
    // Cost from before the plan was read has no points to go with it.
    const from = Math.max(now - RATE_MS, this.#provider(provider).readings[0]?.at ?? now);
    let [usd, friends, session, weekly] = [0, 0, 0, 0];
    for (const row of this.#rows(provider, from, now)) {
      usd += row.usd;
      session += row.session;
      weekly += row.weekly;
      if (row.who !== YOU && row.who !== CLOSED) friends += row.weekly;
    }
    const rate = { at: now, perUsd: usd > 0 ? friends / usd : 0, perSession: session > 0 ? weekly / session : 0 };
    this.#rates.set(provider, rate);
    return rate;
  }

  /**
   * Whether most recorded friend cost in the last week lies in stretches with no trustworthy
   * plan-point attribution (the plan wasn't checked for a while and no points cover the calls).
   * Then dollars say the truth about who spent what, while percentages would show mostly "No data".
   */
  #costMostlyUnwatched(providerId: string, provider: Provider | undefined, field: PlanWindow, now: number): boolean {
    if (!provider || provider.lastCost <= 0) return false;
    const readings = provider.readings;
    if (!readings.length) return false;
    const from = now - RATE_MS;
    const first = Math.min(from, readings[0].at, provider.first[field] ?? Infinity);
    const blind = this.#blindBetween(providerId, Number.isFinite(first) ? first : null, from, now, now);
    if (!blind.length) return false;
    // Stretches where the chart already has attributed points for somebody other than "closed".
    const spans: [number, number][] = [];
    for (const row of this.#rows(providerId, from, now + STEP_MS)) {
      if (row[field] > 0 && row.who !== CLOSED) spans.push([row.at, row.at + row.ms]);
    }
    spans.sort((a, b) => a[0] - b[0]);
    const known: [number, number][] = [];
    for (const [a, b] of spans) {
      const last = known.at(-1);
      if (last && a <= last[1]) last[1] = Math.max(last[1], b);
      else known.push([a, b]);
    }
    let total = 0;
    let hidden = 0;
    for (const row of this.#rows(providerId, from, now)) {
      if (!(row.usd > 0)) continue;
      const inside = overlap(row, from, now);
      if (inside <= 0) continue;
      const spend = row.usd * inside;
      total += spend;
      let blindPart = 0;
      for (const [a, b] of blind) blindPart += overlap(row, Math.max(a, from), Math.min(b, now));
      blindPart = Math.min(inside, blindPart);
      if (blindPart <= 0) continue;
      let knownPart = 0;
      for (const [a, b] of known) knownPart += overlap(row, Math.max(a, from), Math.min(b, now));
      knownPart = Math.min(blindPart, knownPart);
      hidden += spend * Math.max(0, (blindPart - knownPart) / inside);
    }
    return total > 0 && hidden > total * 0.5;
  }

  /** What was used over time: points of a limit where the plan can be read, otherwise what friends cost. */
  usage({ providerId, from, to, detail, limit: wanted = "weekly" }: UsageQuery, now: number): UsageRows {
    const provider = this.#providers.get(providerId);
    const readings = provider?.readings ?? [];
    const latest = readings.at(-1) ?? null;
    // When a plan hasn't been checked recently and friends made calls after the last reading,
    // fall back to dollar usage across every query range so the chart never hides real spend as 0%.
    const staleWithCost = !!latest && now - latest.at > BLIND_MS && (provider?.lastCost ?? 0) > latest.at;
    const candidate = [wanted, ...KINDS].find((kind) => readings.some((one) => one[kind]));
    const cannotShowWho = candidate !== undefined && this.#costMostlyUnwatched(providerId, provider, candidate, now);
    const limit = staleWithCost || cannotShowWho ? undefined : candidate;
    const unit = limit ? "percent" : "usd";
    const field = limit ?? "usd";
    const people = new Map<Who, number>([[YOU, 0]]);
    const found = new Map<string, UsageRows["rows"][number]>();
    const add = (at: number, ms: number, who: Who, value: number) => {
      if (at >= to || at + ms <= from) return;
      const key = `${at}|${ms}|${who}`;
      const old = found.get(key);
      if (old) old[3] += value;
      else {
        if (!people.has(who)) people.set(who, people.size);
        found.set(key, [at, ms, people.get(who)!, value]);
      }
    };
    const take = (row: UsageRow, value: number) => {
      if (Math.abs(value) < 1e-9) return;
      if (detail === "fine") return add(row.at, row.ms, row.who, value);
      for (const [hour, part] of byHour(row)) add(hour, HOUR_MS, row.who, value * part);
    };
    const first = Math.min(readings[0]?.at ?? Infinity, provider?.first[field] ?? Infinity);
    const since = first === Infinity ? null : first;
    // Older days are only there by the hour, and asking for more detail than there is must not hide them.
    for (const row of this.#hours.values()) if (row.provider === providerId) take(row, row[field]);
    for (const row of this.#rows(providerId, from, to)) take(row, row[field]);

    // The weekly limit only moves in whole points. What came after the last one is worked out from cost.
    let estimatedFrom: number | null = null;
    const movedAt = provider?.moved.weekly ?? 0;
    if (limit === "weekly" && to > movedAt) {
      const { perUsd, perSession } = this.#rateOf(providerId, now);
      for (const row of this.#rows(providerId, movedAt, Math.min(to, now) + STEP_MS)) {
        const value = row.who === YOU || row.who === CLOSED ? row.session * perSession : row.usd * perUsd;
        if (row.at < stepOf(movedAt) || row.weekly > 0 || value <= 0) continue;
        take(row, value);
        estimatedFrom = movedAt;
      }
    }
    return {
      providerId,
      unit,
      limit: limit ?? wanted,
      people: [...people.keys()].map((who) => this.person(who)),
      rows: [...found.values()].filter((row) => row[3] > 1e-9).sort((a, b) => a[0] - b[0]),
      blind: unit === "percent" ? this.#blindBetween(providerId, since, from, Math.min(to, now), now) : [],
      since,
      estimatedFrom,
      readAt: latest?.at ?? null,
      callAt: provider?.lastCost || null,
      weekEndsAt: latest?.weekly?.resetsAt ?? null,
      running: this.running()
        .filter((turn) => turn.providerId === providerId)
        .map(({ who, name, at, usd }) => ({ who, name, at, usd })),
    };
  }

  #blindBetween(provider: string, since: number | null, from: number, to: number, now: number): [number, number][] {
    const spots: [number, number][] = this.#blind.filter((one) => one.provider === provider).map((one) => [one.from, one.to]);
    const readings = this.#providers.get(provider)?.readings ?? [];
    if (!readings.length) return [];
    if (since !== null && since < readings[0].at) spots.push([since, readings[0].at]);
    readings.forEach((one, i) => {
      const next = readings[i + 1]?.at ?? now;
      if (!readings[i + 1]?.own && dayOf(next) >= this.#exactDay && next - one.at > BLIND_MS) spots.push([one.at, next]);
    });
    return spots
      .map(([a, b]): [number, number] => [Math.max(a, from), Math.min(b, to)])
      .filter((one) => one[1] > one[0])
      .sort((a, b) => a[0] - b[0]);
  }

  /* Thinning out */

  /** Days old enough to be added up by the hour, oldest first. */
  oldDays(now: number): number[] {
    const days = new Set(this.#days.keys());
    for (const { readings } of this.#providers.values()) for (const one of readings) if (dayOf(one.at) >= this.#exactDay) days.add(dayOf(one.at));
    return [...days].filter((day) => day < dayOf(now - KEEP_DETAIL_MS)).sort((a, b) => a - b);
  }

  /** One day of detail by the hour. Changes nothing until `replaceDay`. */
  addUp(day: number): DayTotals {
    const rows = new Map<string, UsageRow>();
    for (const row of this.#days.get(day)?.values() ?? []) {
      for (const [at, part] of byHour(row)) {
        addRow(rows, { ...row, at, ms: HOUR_MS, usd: row.usd * part, tokens: row.tokens * part, session: row.session * part, weekly: row.weekly * part });
      }
    }
    const readings: PlanReading[] = [];
    const blind: BlindSpot[] = [];
    for (const provider of this.#providers.values()) {
      const hours = new Map<number, PlanReading>();
      provider.readings.forEach((one, i) => {
        if (dayOf(one.at) !== day) return;
        // The very first one says since when anybody was watching.
        if (i === 0) hours.set(-1, one);
        hours.set(Math.floor(one.at / HOUR_MS), one);
        const before = provider.readings[i - 1];
        if (before && !one.own && one.at - before.at > BLIND_MS) blind.push({ provider: one.provider, from: before.at, to: one.at });
      });
      readings.push(...new Set(hours.values()));
    }
    return { rows: [...rows.values()], readings, blind };
  }

  /** Puts the hourly totals in the place of a day's detail. */
  replaceDay(day: number, { rows, readings, blind }: DayTotals): void {
    this.#days.delete(day);
    for (const row of rows) addRow(this.#hours, row);
    this.#blind.push(...blind);
    const kept = new Set(readings);
    for (const provider of this.#providers.values()) provider.readings = provider.readings.filter((one) => dayOf(one.at) !== day || kept.has(one));
    this.#exactDay = Math.max(this.#exactDay, day + 1);
  }
}

function addRow(rows: Map<string, UsageRow>, row: UsageRow): void {
  const old = rows.get(rowKey(row));
  if (!old) {
    rows.set(rowKey(row), { ...row });
    return;
  }
  old.usd += row.usd;
  old.tokens += row.tokens;
  old.session += row.session;
  old.weekly += row.weekly;
}

/** How much of a row lies between two moments, from 0 to 1. */
const overlap = (row: UsageRow, from: number, to: number) => Math.max(0, Math.min(row.at + row.ms, to) - Math.max(row.at, from)) / row.ms;

function* byHour(row: UsageRow): Iterable<[hour: number, part: number]> {
  for (let hour = Math.floor(row.at / HOUR_MS) * HOUR_MS; hour < row.at + row.ms; hour += HOUR_MS) {
    const part = overlap(row, hour, hour + HOUR_MS);
    if (part > 0) yield [hour, part];
  }
}

/** Reported reset times wobble a little. */
const near = (a: number | null | undefined, b: number | null | undefined) => (a == null || b == null ? a == b : Math.abs(a - b) < 5 * MINUTE);

const asReset = (one: LimitReading | null) => one && { usedPercent: one.used, resetsAt: one.resetsAt === null ? null : new Date(one.resetsAt).toISOString() };
const resetBetween = (was: LimitReading | null, is: LimitReading | null, at: number) => startedOver(asReset(was), asReset(is), at);
const moved = (was: LimitReading | null, is: LimitReading | null, at: number) => !!is && (!was || is.used !== was.used || resetBetween(was, is, at));

const totals = (turns: PastTurn[]): TurnTotals => ({
  turns: turns.length,
  usd: sum(turns.map((one) => one.usd)),
  tokens: sum(turns.map((one) => one.tokens)),
});
