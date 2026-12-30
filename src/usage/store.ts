// Fetches one plan's usage: a year by the hour once, then exact rows for the last hours and the days
// being looked at. There is never more than one request out at a time.
import { clientLog } from "../lib/log";
import type { PlanWindow, UsageQuery, UsageRows, Who } from "../types";
import { DAY, HOUR, YEAR, WEEK } from "./levels";
import { cut, joined, makeRows, type Row, type Rows, type Span } from "./rows";

const log = clientLog("usage-store");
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

  #year: { rows: Row[]; blind: Span[]; at: number } | null = null;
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

  #reloads = 0;

  async #pump(refresh: boolean): Promise<void> {
    if (this.#busy || this.#closed) return;
    this.#busy = true;
    let ok = false;
    try {
      const now = this.#now();
      if (this.#live && now - this.#live.at > FORGET_AFTER) {
        log.info("Usage cache expired, reloading", { providerId: this.#providerId, limit: this.#limit, idleMs: now - this.#live.at });
        this.#year = null;
        this.#live = null;
        this.#days.clear();
      }
      if (!this.#year) await this.#loadYear(now);
      else if (refresh || !this.#live) await this.#loadLive(now);
      else await this.#loadDays();
      ok = true;
    } catch (error) {
      log.warn("Usage fetch failed", { providerId: this.#providerId, limit: this.#limit, hasData: !!this.data }, error);
      // What is already shown stays. Only a first load that fails is worth saying.
      if (!this.data) this.failed = true;
    }
    this.#busy = false;
    if (this.#closed) return;
    if (!ok) return this.#onChange();
    // The year and the last hours go together, then whichever days are in view.
    if (!this.#year || !this.#live || this.#missing()) {
      if (this.#reloads++ < 2) await this.#pump(false);
    } else {
      this.#reloads = 0;
    }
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
    this.#year = { rows: toRows(reply), blind: reply.blind, at: now };
    log.info("Loaded year usage", {
      providerId: this.#providerId,
      limit: reply.limit,
      unit: reply.unit,
      rows: reply.rows.length,
      blind: reply.blind.length,
      since: reply.since,
      readAt: reply.readAt,
      callAt: reply.callAt,
      estimatedFrom: reply.estimatedFrom,
    });
    if (this.#live) this.#build();
  }

  async #loadLive(now: number): Promise<void> {
    const from = hourOf(now - LIVE_BACK);
    const reply = await this.#query(from, hourOf(now) + HOUR, "fine");
    if (this.#closed) return;
    if (this.#meta && (reply.unit !== this.#meta.unit || reply.limit !== this.#meta.limit)) {
      log.info("Usage unit or limit changed, reloading full chart", {
        providerId: this.#providerId,
        from: `${this.#meta.unit}/${this.#meta.limit}`,
        to: `${reply.unit}/${reply.limit}`,
      });
      this.#year = null;
      this.#live = null;
      this.#days.clear();
      this.#shown = "";
      this.#take(reply);
      return;
    }
    const prevRows = this.#live?.rows.length ?? -1;
    this.#take(reply);
    const old = this.#live;
    const maxStart = from - DAY;
    const start = old ? Math.max(maxStart, Math.min(old.from, from)) : from;
    if (old && old.from < maxStart) {
      // Refresh #year only when #live actually hits its 24h cap so older rows never disappear.
      this.#year = null;
    }
    // Keep recent exact rows as they slide past 2h, capped at 24h so #live never grows unboundedly.
    this.#live = {
      from: start,
      rows: [...within(old?.rows ?? [], start, from), ...within(toRows(reply), from, Infinity)],
      blind: joined([...clipped(old?.blind ?? [], start, from), ...clipped(reply.blind, from, Infinity)]),
      at: now,
    };
    if (prevRows === -1 || reply.rows.length !== prevRows) {
      log.info("Loaded live usage", {
        providerId: this.#providerId,
        limit: reply.limit,
        unit: reply.unit,
        rows: reply.rows.length,
        blind: reply.blind.length,
        readAt: reply.readAt,
        running: reply.running.length,
      });
    }
    if (this.#year) this.#build();
  }

  async #loadDays(): Promise<void> {
    const missing = this.#missing();
    if (!missing) return;
    const [from, to] = missing;
    const reply = await this.#query(from, to, "fine");
    if (this.#closed) return;
    if (this.#meta && (reply.unit !== this.#meta.unit || reply.limit !== this.#meta.limit)) {
      log.info("Usage unit or limit changed in history load, reloading full chart", {
        providerId: this.#providerId,
        from: `${this.#meta.unit}/${this.#meta.limit}`,
        to: `${reply.unit}/${reply.limit}`,
      });
      this.#year = null;
      this.#live = null;
      this.#days.clear();
      this.#shown = "";
      this.#take(reply);
      return;
    }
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
    // Include per-person totals AND a row-span digest so re-splits or shifted timestamps still redraw.
    const byWho: Record<string, number> = {};
    let digest = 2166136261;
    for (const row of rows) {
      byWho[row.who] = (byWho[row.who] ?? 0) + row.amount;
      digest = Math.imul(digest ^ (row.at | 0), 16777619);
      digest = Math.imul(digest ^ (row.ms | 0), 16777619);
      digest = Math.imul(digest ^ (Math.round(row.amount * 1e6) | 0), 16777619);
      for (let i = 0; i < row.who.length; i++) {
        digest = Math.imul(digest ^ row.who.charCodeAt(i), 16777619);
      }
    }
    const totals = Object.entries(byWho).sort(([a], [b]) => a.localeCompare(b)).map(([who, sum]) => `${who}:${sum.toFixed(6)}`);
    const print = JSON.stringify([meta, rows.length, digest >>> 0, totals, this.#days.size, unknown.map((spot) => spot.map((t) => Math.floor(t / 60_000))), [...this.#names]]);
    if (print === this.#shown) return;
    this.#shown = print;
    this.data = {
      ...meta,
      rows: makeRows(rows),
      names: new Map(this.#names),
      unknown,
    };
    this.version++;
    log.info("Usage view rebuilt", {
      providerId: this.#providerId,
      version: this.version,
      unit: meta.unit,
      limit: meta.limit,
      rows: rows.length,
      totals: totals.join(",") || "none",
    });
    this.#onChange();
  }
}
