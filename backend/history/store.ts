// Keeps the history in <dataDir>/history, apart from state.json so neither can damage the other.
//
// Files are only added to, one JSON value a line, so a crash costs a few seconds and a damaged line only
// itself. A turn's last line counts. Detail is one file a day, added up into hours.jsonl after a month.
// Nothing in here is ever a prompt, a command, a file name or part of a chat. Those are in chats/, for the
// friends who share them.
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { BlockedTry, PastTurn } from "../../src/types";
import { details, silentLog, type Log } from "../log";
import { windowOf, parseMs } from "../quota/readings";
import type { QuotaReading, UsageRecord } from "../types";
import { serial } from "../util";
import { DAY_MS, dayOf, HistoryData, type Amounts, type DayTotals, type LimitReading, type OwnUses, type PlanReading, type UsageRow } from "./data";

const SAVE_EVERY_MS = 5_000;
/** A turn that is cut off by a crash keeps what it had come to this long before. */
const SAVE_RUNNING_MS = 60_000;
const THIN_EVERY_MS = 6 * 60 * 60_000;
/** Lines kept waiting for a disk that can't be written. */
const MAX_WAITING = 20_000;

const text = z.string().max(300);
const amount = z.number().nonnegative();
const when = z.number().finite();

const pastTurn = z.object({
  id: z.string().min(1).max(64),
  at: when,
  ms: amount.nullable(),
  who: text,
  name: text,
  grantId: text,
  providerId: text,
  tool: text,
  project: text.nullable(),
  model: text.nullable(),
  usd: amount,
  tokens: amount,
  steps: amount.nullable(),
  end: z.enum(["running", "done", "stopped", "failed", "unknown"]),
  why: z
    .enum(["stoppedByFriend", "stoppedByYou", "chatClosed", "shareEnded", "connection", "repo", "notSentBack", "planEmpty", "signedOut", "appClosed", "tool", "refused", "cutShort"])
    .nullable()
    // A reason a newer version knows is still a turn worth keeping.
    .catch(null),
});

const blockedTry = z.object({
  at: when,
  who: text,
  name: text,
  tool: text,
  project: text.nullable(),
  kind: z.enum(["file", "command", "mention", "tool", "unreadable"]),
  count: z.number().int().positive(),
});

const limit = z.object({ used: z.number().min(0).max(100), resetsAt: when.nullable() }).nullable();
const planReading = z.object({ at: when, provider: text, session: limit, weekly: limit, own: z.boolean().optional() });
const usageLine = z.tuple([when, z.number().positive(), text, text, z.number(), z.number(), z.number(), z.number()]);
const usageRow = usageLine.transform(([at, ms, provider, who, usd, tokens, session, weekly]): UsageRow => ({ at, ms, provider, who, usd, tokens, session, weekly }));
const dayTotals = z.object({
  day: z.number().int(),
  rows: z.array(usageRow),
  readings: z.array(planReading),
  blind: z.array(z.object({ provider: text, from: when, to: when })),
});
const detailLine = z.union([z.object({ u: usageRow }), z.object({ r: planReading })]);

/** Enough digits to add up, without filling the disk with rounding noise. */
const short = (value: number) => Number(value.toPrecision(9));
const lineOf = (row: UsageRow) => [row.at, row.ms, row.provider, row.who, short(row.usd), short(row.tokens), short(row.session), short(row.weekly)];

const dateOf = (day: number) => new Date(day * DAY_MS).toISOString().slice(0, 10);
const detailFile = (day: number) => `detail-${dateOf(day)}.jsonl`;
const turnsFile = (at: number) => `turns-${new Date(at).toISOString().slice(0, 7)}.jsonl`;
const HOURS = "hours.jsonl";
const BLOCKED = "blocked.jsonl";

export interface HistoryOptions {
  log?: Log;
  now?: () => number;
  /** Tests turn off the timers and call `save` themselves. */
  background?: boolean;
}

export class History {
  readonly data: HistoryData;
  readonly #dir: string;
  readonly #log: Log;
  readonly #now: () => number;
  readonly #queue = serial();
  /** Lines not written yet, by file. */
  #waiting = new Map<string, string[]>();
  /** Files this run has written to. Their last line from before may have been cut off. */
  readonly #touched = new Set<string>();
  readonly #damaged = new Set<string>();
  readonly #savedAt = new Map<string, number>();
  readonly #timers: NodeJS.Timeout[] = [];
  #failing = false;
  #closing = false;

  private constructor(dataDir: string, options: HistoryOptions) {
    this.#dir = join(dataDir, "history");
    this.#log = options.log ?? silentLog;
    this.#now = options.now ?? Date.now;
    this.data = new HistoryData({
      row: (row) => this.#write(detailFile(dayOf(row.at)), { u: lineOf(row) }),
      reading: (reading) => this.#write(detailFile(dayOf(reading.at)), { r: reading }),
      turn: (turn) => {
        this.#savedAt.set(turn.id, this.#now());
        this.#write(turnsFile(turn.at), turn);
      },
      blocked: (blocked) => this.#write(BLOCKED, blocked),
    });
  }

  /** Never fails: without its files the history starts empty, and sharing goes on. */
  static async open(dataDir: string, options: HistoryOptions = {}): Promise<History> {
    const history = new History(dataDir, options);
    await history.#load().catch((error) => history.#log.error("Couldn't read the history", error));
    if (options.background ?? true) {
      const every = (ms: number, work: () => Promise<void>) => {
        const timer = setInterval(() => void work(), ms);
        timer.unref?.();
        history.#timers.push(timer);
      };
      every(SAVE_EVERY_MS, () => history.save());
      every(THIN_EVERY_MS, () => history.thinOut());
    }
    return history;
  }

  /** Set when there was no history before this. */
  isNew = false;

  async #load(): Promise<void> {
    const started = this.#now();
    const names = await fs.readdir(this.#dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [] as string[];
      throw error;
    });
    this.isNew = !names.length;
    const done = new Set<number>();
    let rowCount = 0;
    let readingCount = 0;
    let turnCount = 0;
    for (const { day, ...totals } of (await this.#read(HOURS, dayTotals)).sort((a, b) => a.day - b.day)) {
      if (done.has(day)) continue;
      done.add(day);
      rowCount += totals.rows.length;
      readingCount += totals.readings.length;
      this.data.loadDay(day, totals);
    }
    for (const name of names.filter((one) => /^detail-\d{4}-\d{2}-\d{2}\.jsonl$/.test(one)).sort()) {
      const day = dayOf(Date.parse(name.slice(7, 17)));
      if (done.has(day)) {
        // It was added up right before a crash.
        await this.#retire(name);
        continue;
      }
      const lines = await this.#read(name, detailLine);
      for (const line of lines) {
        if ("u" in line) {
          rowCount++;
          this.data.loadRow(line.u);
        }
      }
      const readings = lines.flatMap((line) => ("r" in line ? [line.r] : []));
      readingCount += readings.length;
      for (const reading of readings.sort((a, b) => a.at - b.at)) this.data.loadReading(reading);
    }
    for (const name of names.filter((one) => /^turns-\d{4}-\d{2}\.jsonl$/.test(one)).sort()) {
      for (const turn of await this.#read(name, pastTurn)) {
        turnCount++;
        this.data.loadTurn(turn);
      }
    }
    for (const blocked of await this.#read(BLOCKED, blockedTry)) this.data.loadBlocked(blocked);
    let cutOff = 0;
    for (const turn of this.data.turns.values()) {
      if (turn.end !== "running") continue;
      cutOff++;
      Object.assign(turn, { end: "failed", why: "appClosed" });
      this.data.sink.turn(turn);
    }
    this.#log.info(
      "History loaded" +
        details({
          files: names.length,
          rows: rowCount,
          readings: readingCount,
          turns: turnCount,
          blocked: this.data.blocked.length,
          cutOff: cutOff || undefined,
          damaged: this.#damaged.size || undefined,
          ms: this.#now() - started,
        }),
    );
    if (this.#damaged.size) this.#log.warn(`Some of the history couldn't be read and was left out: ${[...this.#damaged].join(", ")}`);
  }

  async #read<T extends z.ZodType>(name: string, schema: T): Promise<z.infer<T>[]> {
    let raw: string;
    try {
      raw = await fs.readFile(join(this.#dir, name), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.#damaged.add(name);
        this.#log.warn(`Couldn't read ${name} of the history`, error);
      }
      return [];
    }
    const found: z.infer<T>[] = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        found.push(schema.parse(JSON.parse(line)));
      } catch {
        this.#damaged.add(name);
      }
    }
    return found;
  }

  /** Removes a day's detail once its totals are saved. One with damage in it is kept to look at. */
  async #retire(name: string): Promise<void> {
    const path = join(this.#dir, name);
    if (this.#damaged.has(name)) await fs.rename(path, `${path}.damaged`);
    else await fs.rm(path, { force: true });
  }

  #write(name: string, value: unknown): void {
    const lines = this.#waiting.get(name) ?? [];
    if (lines.length < MAX_WAITING) lines.push(JSON.stringify(value));
    this.#waiting.set(name, lines);
  }

  /** Writes what is new. Whatever can't be written is tried again next time. */
  save(): Promise<void> {
    this.data.flushReadings();
    const now = this.#now();
    for (const turn of this.data.running()) {
      if (now - (this.#savedAt.get(turn.id) ?? 0) < SAVE_RUNNING_MS) continue;
      this.data.sink.turn({ ...turn, ms: now - turn.at });
    }
    return this.#queue(async () => {
      const batch = this.#waiting;
      this.#waiting = new Map();
      for (const [name, lines] of batch) {
        try {
          await fs.mkdir(this.#dir, { recursive: true, mode: 0o700 });
          const start = this.#touched.has(name) ? "" : "\n";
          await fs.appendFile(join(this.#dir, name), `${start}${lines.join("\n")}\n`, { mode: 0o600 });
          this.#touched.add(name);
          if (this.#failing) this.#log.info("History saving recovered");
          this.#failing = false;
        } catch (error) {
          // A cut-off write may have left half a line behind.
          this.#touched.delete(name);
          this.#waiting.set(name, [...lines, ...(this.#waiting.get(name) ?? [])].slice(-MAX_WAITING));
          if (!this.#failing) this.#log.warn("Couldn't save the history", error);
          this.#failing = true;
        }
      }
    });
  }

  /** Adds up days older than a month by the hour. */
  async thinOut(): Promise<void> {
    await this.save();
    await this.#queue(async () => {
      for (const day of this.data.oldDays(this.#now())) {
        // Something for that day is still waiting to be written, so it isn't whole yet.
        if (this.#waiting.has(detailFile(day))) continue;
        const totals: DayTotals = this.data.addUp(day);
        const line = JSON.stringify({ day, ...totals, rows: totals.rows.map(lineOf) });
        await fs.mkdir(this.#dir, { recursive: true, mode: 0o700 });
        await fs.appendFile(join(this.#dir, HOURS), `\n${line}\n`, { mode: 0o600 });
        this.data.replaceDay(day, totals);
        if (this.#waiting.has(detailFile(day))) continue;
        await this.#retire(detailFile(day)).catch((error) => this.#log.warn("Couldn't remove a day that was added up", error));
      }
    }).catch((error) => this.#log.warn("Couldn't add up old history", error));
  }

  /* What a session tells it. None of these may get in the way of a turn. */

  #safely<T>(work: () => T): T | undefined {
    try {
      return work();
    } catch (error) {
      this.#log.warn("Couldn't note something in the history", error);
      return undefined;
    }
  }

  startTurn(turn: Omit<PastTurn, "id" | "ms" | "usd" | "tokens" | "steps" | "end" | "why">): string {
    const id = randomUUID();
    this.#safely(() => this.data.startTurn({ ...turn, id }));
    return id;
  }

  progress(id: string, soFar: Amounts, now = this.#now()): void {
    this.#safely(() => this.data.progress(id, soFar, now));
  }

  endTurn(id: string, final: Amounts | null, end: PastTurn["end"], why: PastTurn["why"], steps: number | null, now = this.#now()): void {
    // Closing TokenShare is what cut the connection.
    const reason = this.#closing && end === "failed" && (why === "connection" || why === "tool") ? "appClosed" : why;
    this.#safely(() => this.data.endTurn(id, final, end, reason, steps, now));
  }

  /** A finished turn whose changes never reached the friend. */
  amendTurn(id: string, why: PastTurn["why"]): void {
    this.#safely(() => this.data.amendTurn(id, "failed", this.#closing && why === "notSentBack" ? "appClosed" : why));
  }

  /** A turn that failed before it could start. */
  failedStart(turn: Omit<PastTurn, "id" | "ms" | "usd" | "tokens" | "steps" | "end" | "why">, why: PastTurn["why"]): void {
    this.#safely(() => this.data.addTurn({ ...turn, id: randomUUID(), ms: 0, usd: 0, tokens: 0, steps: 0, end: "failed", why }));
  }

  blocked(blocked: BlockedTry): void {
    this.#safely(() => this.data.addBlocked(blocked));
  }

  /** `ownUses` is what you spent yourself between two moments, or null when that can't be told. */
  takeReading(provider: string, reading: QuotaReading, ownUses?: OwnUses): void {
    this.#safely(() => {
      const at = parseMs(reading.checkedAt);
      if (at === null) return;
      const limitOf = (kind: "session" | "weekly"): LimitReading | null => {
        const window = windowOf(reading, kind);
        return window && Number.isFinite(window.usedPercent) ? { used: Math.min(100, Math.max(0, window.usedPercent)), resetsAt: parseMs(window.resetsAt) } : null;
      };
      const taken: PlanReading = { at, provider, session: limitOf("session"), weekly: limitOf("weekly") };
      if (taken.session || taken.weekly) this.data.takeReading(taken, ownUses);
    });
  }

  /** Friends' turns from before the history was kept, from the usage records. They say less. */
  fillIn(records: UsageRecord[], me: string, about: (record: UsageRecord) => { providerId: string; name: string }): void {
    this.#safely(() => {
      const known = new Set(this.data.turns.keys());
      for (const record of records) {
        const at = parseMs(record.timestamp);
        if (record.lenderPeerId !== me || record.borrowerPeerId === me || known.has(record.recordId) || at === null) continue;
        this.data.addTurn(
          {
            id: record.recordId,
            at,
            ms: null,
            who: record.borrowerPeerId,
            grantId: record.grantId,
            tool: record.providerLabel,
            ...about(record),
            project: null,
            model: null,
            usd: record.estimatedUsd,
            tokens: record.inputTokens + record.outputTokens + record.cachedTokens,
            steps: null,
            end: "unknown",
            why: null,
          },
          // Otherwise what it cost is already there, even if the turn itself was lost.
          this.isNew,
        );
      }
    });
  }

  /** Turns that end from here on were ended by TokenShare closing. */
  startClosing(): void {
    this.#closing = true;
  }

  async close(): Promise<void> {
    this.#closing = true;
    for (const timer of this.#timers.splice(0)) clearInterval(timer);
    for (const turn of this.data.running()) this.endTurn(turn.id, null, "failed", "appClosed", null);
    await this.save();
  }
}
