// Fetches one plan's usage: a year by the hour once, then exact rows for the last hours and the days
// being looked at. There is never more than one request out at a time.
import type { PlanWindow, UsageQuery, UsageRows, Who } from "../types";
import { DAY, HOUR, YEAR, WEEK } from "./levels";
import { cut, joined, makeRows, type Row, type Rows, type Span } from "./rows";

export const LIVE_EVERY = 2000;
/** After this long without a refresh (hidden window, sleep), everything is read again. */
const FORGET_AFTER = 5 * 60_000;
const LIVE_BACK = 2 * HOUR;

export interface Usage {
  rows: Rows;
  names: Map<Who, string>;
  /** Stretches nothing is known about, including all the time before recording started. */
  unknown: Span[];
  unit: UsageRows["unit"];
  limit: PlanWindow;
  since: number | null;
  estimatedFrom: number | null;
  readAt: number | null;
  callAt: number | null;
  weekEndsAt: number | null;
  running: UsageRows["running"];
}

const toRows = ({ rows, people }: UsageRows): Row[] => rows.map(([at, ms, who, amount]) => ({ at, ms, who: people[who].who, amount }));
const hourOf = (t: number) => Math.floor(t / HOUR) * HOUR;
const within = (list: Row[], from: number, to: number) => list.flatMap((row) => cut(row, from, to) ?? []);
const clipped = (spots: Span[], from: number, to: number) =>
  spots.map(([a, b]): Span => [Math.max(a, from), Math.min(b, to)]).filter(([a, b]) => b > a);

export class UsageStore {
  data: Usage | null = null;
  failed = false;
  /** Goes up every time `data` changes. */
  version = 0;

  #year: { rows: Row[]; blind: Span[] } | null = null;
  /** Exact rows by UTC day. */
  readonly #days = new Map<number, Row[]>();
  /** Exact rows from `from` on, kept up to date. */
  #live: { from: number; rows: Row[]; blind: Span[]; at: number } | null = null;
  #meta: Omit<Usage, "rows" | "unknown" | "names"> | null = null;
  readonly #names = new Map<Who, string>();
  #wanted: Span | null = null;
  #shown = "";
  #busy = false;
  #closed = false;
  readonly #providerId: string;
  readonly #limit: PlanWindow;
  readonly #load: (query: UsageQuery) => Promise<UsageRows>;
  readonly #onChange: () => void;
  readonly #now: () => number;

  constructor(providerId: string, load: (query: UsageQuery) => Promise<UsageRows>, onChange: () => void, now: () => number = Date.now, limit: PlanWindow = "session") {
    this.#providerId = providerId;
    this.#limit = limit;
    this.#load = load;
    this.#onChange = onChange;
    this.#now = now;
  }

  /** Asks for exact rows for the days between `from` and `to`. Null when by the hour is enough. */
  want(from: number | null, to = 0): void {
    this.#wanted = from === null ? null : [from, to];
    if (this.data && this.#missing()) void this.#pump(false);
  }

  /** Call every couple of seconds while the chart can be seen. */
  tick(): Promise<void> {
    return this.#pump(true);
  }

  retry(): Promise<void> {
    this.failed = false;
    this.#onChange();
    return this.#pump(true);
  }

  close(): void {
    this.#closed = true;
  }

  /** The UTC days in view that have no exact rows yet, as one stretch. */
  #missing(): Span | null {
    if (!this.#wanted || !this.#live) return null;
    const [from, to] = this.#wanted;
    let first: number | null = null;
    let last = 0;
    for (let day = Math.floor(from / DAY); day * DAY < Math.min(to, this.#live.from); day++) {
      if (this.#days.has(day)) continue;
      if (first === null) first = day;
      else if (day !== last + 1 || day - first >= 8) break;
      last = day;
    }
    return first === null ? null : [first * DAY, (last + 1) * DAY];
  }

  async #pump(refresh: boolean): Promise<void> {
    if (this.#busy || this.#closed) return;
    this.#busy = true;
    let ok = false;
    try {
      const now = this.#now();
      if (this.#live && now - this.#live.at > FORGET_AFTER) {
        this.#year = null;
        this.#live = null;
        this.#days.clear();
      }
      if (!this.#year) await this.#loadYear(now);
      else if (refresh || !this.#live) await this.#loadLive(now);
      else await this.#loadDays();
      ok = true;
    } catch {
      // What is already shown stays. Only a first load that fails is worth saying.
      if (!this.data) this.failed = true;
    }
    this.#busy = false;
    if (this.#closed) return;
    if (!ok) return this.#onChange();
    // The year and the last hours go together, then whichever days are in view.
    if (!this.#live || this.#missing()) await this.#pump(false);
  }

  #query(from: number, to: number, detail: UsageQuery["detail"]): Promise<UsageRows> {
    return this.#load({ providerId: this.#providerId, from, to, detail, limit: this.#limit });
  }

  #take(reply: UsageRows): void {
    for (const { who, name } of reply.people) this.#names.set(who, name);
    const { unit, limit, since, estimatedFrom, readAt, callAt, weekEndsAt, running } = reply;
    this.#meta = { unit, limit, since, estimatedFrom, readAt, callAt, weekEndsAt, running };
  }

  async #loadYear(now: number): Promise<void> {
    const reply = await this.#query(hourOf(now - YEAR - WEEK), hourOf(now) + HOUR, "hour");
    if (this.#closed) return;
    this.#take(reply);
    this.#year = { rows: toRows(reply), blind: reply.blind };
  }

  async #loadLive(now: number): Promise<void> {
    const from = hourOf(now - LIVE_BACK);
    const reply = await this.#query(from, hourOf(now) + HOUR, "fine");
    if (this.#closed) return;
    this.#take(reply);
    const old = this.#live;
    const start = old ? Math.min(old.from, from) : from;
    // What has slid out of the last two hours stays, so it doesn't go back to an older copy.
    this.#live = {
      from: start,
      rows: [...within(old?.rows ?? [], start, from), ...within(toRows(reply), from, Infinity)],
      blind: joined([...clipped(old?.blind ?? [], start, from), ...clipped(reply.blind, from, Infinity)]),
      at: now,
    };
    this.#build();
  }

  async #loadDays(): Promise<void> {
    const missing = this.#missing();
    if (!missing) return;
    const [from, to] = missing;
    const reply = await this.#query(from, to, "fine");
    if (this.#closed) return;
    for (const { who, name } of reply.people) this.#names.set(who, name);
    const rows = toRows(reply);
    for (let day = from / DAY; day < to / DAY; day++) this.#days.set(day, within(rows, day * DAY, (day + 1) * DAY));
    this.#build();
  }

  #build(): void {
    const [year, live, meta] = [this.#year, this.#live, this.#meta];
    if (!year || !live || !meta) return;
    const rows: Row[] = [];
    // By the hour, except where there is something exact.
    for (const row of within(year.rows, -Infinity, live.from)) {
      let at = row.at;
      const end = row.at + row.ms;
      while (at < end) {
        const day = Math.floor(at / DAY);
        const exact = this.#days.has(day);
        let next = (day + 1) * DAY;
        while (!exact && next < end && !this.#days.has(Math.floor(next / DAY))) next += DAY;
        const part = exact ? null : cut(row, at, next);
        if (part) rows.push(part);
        at = next;
      }
    }
    for (const day of this.#days.values()) rows.push(...within(day, -Infinity, live.from));
    rows.push(...live.rows);
    const blind = [...clipped(year.blind, 0, live.from), ...live.blind];
    const unknown = joined(meta.since === null ? [[0, Number.MAX_SAFE_INTEGER]] : [[0, meta.since], ...blind]);
    this.failed = false;
    // Most refreshes bring nothing new, and then nothing should be redrawn. A stretch still going on grows by the second.
    const print = JSON.stringify([meta, rows.length, rows.reduce((sum, row) => sum + row.amount, 0), this.#days.size, unknown.map((spot) => spot.map((t) => Math.floor(t / 60_000))), [...this.#names]]);
    if (print === this.#shown) return;
    this.#shown = print;
    this.data = {
      ...meta,
      rows: makeRows(rows),
      names: new Map(this.#names),
      unknown,
    };
    this.version++;
    this.#onChange();
  }
}
