// The turns you ran on friends' tools, and how the connection to them went, in <dataDir>/history/own.jsonl.
// Like the rest of the history it never has a prompt, a command, a file name or part of a chat in it.
//
// The file is only added to and a turn's last line counts, so a crash costs at most the last few seconds.
import { promises as fs } from "node:fs";
import { basename, join } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { LinkStep, OwnTurn, OwnTurnPage, TurnReason } from "../../src/types";
import { plain } from "../chats/clean";
import { silentLog, type Log } from "../log";
import { redact } from "../redact";
import type { GrantTicket } from "../types";
import { serial, writeAtomic } from "../util";
import type { BorrowerFrame, LenderFrame, TurnTold } from "../wire";

/** Older ones are left out when TokenShare starts. */
const MAX_TURNS = 5_000;
const MAX_STEPS = 12;
/** Failed tries to open a tool become one line when they come this close together. */
const SAME_TRY_MS = 60 * 60_000;
/** The answer to a message is short. Anything longer is something else. */
const MAX_ANSWER = 200_000;

const REASONS = ["stoppedByFriend", "stoppedByYou", "chatClosed", "shareEnded", "connection", "repo", "notSentBack", "planEmpty", "signedOut", "appClosed", "tool", "refused", "cutShort"] as const;
const text = z.string().max(300);
const amount = z.number().nonnegative();
const reason = z.enum(REASONS).nullable().catch(null);
const ownTurn = z.object({
  id: z.string().min(1).max(64),
  kind: z.enum(["turn", "open"]),
  at: z.number(),
  ms: amount.nullable(),
  lenderPeerId: text,
  lenderName: text,
  grantId: text,
  tool: text,
  project: text.nullable(),
  model: text.nullable(),
  usd: amount.nullable(),
  tokens: amount.nullable(),
  end: z.enum(["running", "done", "stopped", "failed", "unknown"]),
  why: reason,
  error: text.nullable(),
  steps: z.array(z.object({ what: z.enum(["connect", "answer", "sendProject", "bringBack"]), at: z.number(), ms: amount, ok: z.boolean(), detail: text.nullable() })),
  times: z.number().int().positive(),
});

type Json = Record<string, unknown>;
const objectOf = (value: unknown): Json | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : null;
const parse = (line: string): Json | null => {
  try {
    return objectOf(JSON.parse(line));
  } catch {
    return null;
  }
};
const short = (value: string) => plain(redact(value)).replace(/\s+/g, " ").trim().slice(0, 300);

export interface OwnQuery {
  grantId: string | null;
  /** Only failed and stopped ones. */
  wasted: boolean;
  skip: number;
  limit: number;
}

export class OwnTurns {
  readonly #path: string;
  readonly #log: Log;
  readonly now: () => number;
  readonly #turns = new Map<string, OwnTurn>();
  readonly #queue = serial();

  private constructor(dataDir: string, log: Log, now: () => number) {
    this.#path = join(dataDir, "history", "own.jsonl");
    this.#log = log;
    this.now = now;
  }

  /** Never fails: without its file the list starts empty. */
  static async open(dataDir: string, { log = silentLog, now = Date.now }: { log?: Log; now?: () => number } = {}): Promise<OwnTurns> {
    const own = new OwnTurns(dataDir, log, now);
    await own.#load().catch((error) => log.warn("Couldn't read your own turns", error));
    return own;
  }

  async #load(): Promise<void> {
    const raw = await fs.readFile(this.#path, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    const lines = raw.split("\n").filter((line) => line.trim());
    for (const line of lines) {
      const turn = ownTurn.safeParse(parse(line));
      if (turn.success) this.#turns.set(turn.data.id, turn.data);
    }
    for (const turn of this.#turns.values()) if (turn.end === "running") Object.assign(turn, { end: "failed", why: "appClosed" });
    const kept = this.#sorted().slice(0, MAX_TURNS).reverse();
    this.#turns.clear();
    for (const turn of kept) this.#turns.set(turn.id, turn);
    if (lines.length > kept.length * 2 + 100) await writeAtomic(this.#path, kept.map((turn) => `${JSON.stringify(turn)}\n`).join(""));
  }

  #sorted = () => [...this.#turns.values()].sort((a, b) => b.at - a.at);

  save(turn: OwnTurn): void {
    this.#turns.set(turn.id, turn);
    const line = `\n${JSON.stringify(turn)}\n`;
    void this.#queue(async () => {
      await fs.mkdir(join(this.#path, ".."), { recursive: true, mode: 0o700 });
      await fs.appendFile(this.#path, line, { mode: 0o600 });
    }).catch((error) => this.#log.warn("Couldn't save one of your own turns", error));
  }

  /** Whether one of your turns is running on this share. */
  running(grantId: string): boolean {
    for (const turn of this.#turns.values()) if (turn.grantId === grantId && turn.end === "running") return true;
    return false;
  }

  /** Whether a turn on this share began at or after `at`. */
  ranSince(grantId: string, at: number): boolean {
    for (const turn of this.#turns.values()) if (turn.grantId === grantId && turn.kind === "turn" && turn.at >= at) return true;
    return false;
  }

  /** Someone retrying a tool that is off would otherwise fill the list. */
  couldNotOpen(turn: OwnTurn): void {
    const last = this.#sorted().find((one) => one.grantId === turn.grantId);
    if (last?.kind === "open" && last.error === turn.error && turn.at - last.at < SAME_TRY_MS) {
      return this.save({ ...last, at: turn.at, ms: turn.ms, steps: turn.steps, times: last.times + 1 });
    }
    this.save(turn);
  }

  list({ grantId, wasted, skip, limit }: OwnQuery): OwnTurnPage {
    const all = this.#sorted().filter((turn) => grantId === null || turn.grantId === grantId);
    const bad = all.filter((turn) => turn.end === "failed" || turn.end === "stopped");
    return {
      turns: structuredClone((wasted ? bad : all).slice(skip, skip + limit)),
      all: all.length,
      failed: bad.length,
      usd: all.reduce((sum, turn) => sum + (turn.usd ?? 0), 0),
    };
  }

  close(): Promise<void> {
    return this.#queue(async () => {});
  }
}

/** Follows one session with a friend's tool from the messages that pass through. Never gets in their way. */
export class OwnSession {
  readonly #own: OwnTurns;
  #ticket: GrantTicket | null = null;
  #project: string | null = null;
  /** Steps that belong to the next turn. */
  #steps: LinkStep[] = [];
  readonly #turns = new Map<string, OwnTurn>();
  #last: OwnTurn | null = null;
  #sync: { what: "sendProject" | "bringBack"; at: number } | null = null;
  #told: TurnTold | null = null;

  constructor(own: OwnTurns) {
    this.#own = own;
  }

  #step(what: LinkStep["what"], at: number, ok: boolean, detail: string | null): void {
    const step: LinkStep = { what, at, ms: Math.max(0, this.#own.now() - at), ok, detail: detail && short(detail) };
    if (what !== "bringBack" || !this.#last) this.#steps = [...this.#steps, step].slice(-MAX_STEPS);
    else {
      this.#last.steps.push(step);
      if (!ok && this.#last.end === "done") Object.assign(this.#last, { end: "failed", why: "notSentBack", error: step.detail });
      this.#own.save(this.#last);
    }
  }

  #new(ticket: GrantTicket, kind: OwnTurn["kind"]): OwnTurn {
    const steps = this.#steps;
    this.#steps = [];
    return {
      id: randomUUID(), kind, at: this.#own.now(), ms: null, lenderPeerId: ticket.lenderNodeId, lenderName: ticket.lenderName, grantId: ticket.grantId,
      tool: ticket.displayName, project: this.#project, model: null, usd: null, tokens: null, end: "running", why: null, error: null, steps, times: 1,
    };
  }

  connected(at: number, relayed: boolean): void {
    this.#step("connect", at, true, relayed ? "through a relay" : "directly");
  }

  answered(at: number, ok: boolean, why: string | undefined): void {
    this.#step("answer", at, ok, why ?? null);
  }

  /** It didn't open. `at` is when the try began. */
  failed(ticket: GrantTicket, at: number, reached: boolean, error: string): void {
    if (!reached) this.#step("connect", at, false, null);
    this.#own.couldNotOpen({ ...this.#new(ticket, "open"), at, ms: Math.max(0, this.#own.now() - at), end: "failed", why: reached ? null : "connection", error: short(error) });
  }

  opened(ticket: GrantTicket): void {
    this.#ticket = ticket;
  }

  sent(frame: BorrowerFrame): void {
    // Sent straight there, the project is on its way before the message that names it.
    if (frame.type === "projectAsk") this.#sync = { what: "sendProject", at: this.#own.now() };
    else if (frame.type === "syncBeforePrompt") this.#sync = { what: "sendProject", at: (frame.direct && this.#sync?.what === "sendProject" ? this.#sync : { at: this.#own.now() }).at };
    else if (frame.type === "syncAfterPrompt") this.#sync = { what: "bringBack", at: this.#own.now() };
    if (frame.type !== "acpJsonRpc" || !this.#ticket) return;
    if (/"session\/(?:new|load|resume)"/.test(frame.line.slice(0, 2_000))) {
      const cwd = objectOf(parse(frame.line)?.params)?.cwd;
      if (typeof cwd === "string") this.#project = basename(cwd.replaceAll("\\", "/")).slice(0, 300) || null;
      return;
    }
    if (!frame.line.includes('"session/prompt"')) return;
    const message = parse(frame.line);
    if (message?.method !== "session/prompt" || message.id === undefined) return;
    const turn = this.#new(this.#ticket, "turn");
    this.#turns.set(JSON.stringify(message.id), turn);
    this.#own.save(turn);
  }

  received(frame: LenderFrame): void {
    if (frame.type === "syncAck" && this.#sync) {
      const { what, at } = this.#sync;
      this.#sync = null;
      this.#step(what, at, frame.ok, frame.error);
    } else if (frame.type === "quotaUpdate" && frame.turn) this.#told = frame.turn;
    else if (frame.type === "acpJsonRpc" && this.#turns.size && frame.line.length <= MAX_ANSWER) this.#answer(parse(frame.line));
  }

  #answer(message: Json | null): void {
    if (!message || Object.hasOwn(message, "method") || message.id === undefined) return;
    const key = JSON.stringify(message.id);
    const turn = this.#turns.get(key);
    if (!turn) return;
    this.#turns.delete(key);
    const told = this.#told;
    this.#told = null;
    const error = objectOf(message.error)?.message;
    const cancelled = objectOf(message.result)?.stopReason === "cancelled";
    turn.ms = Math.max(0, this.#own.now() - turn.at);
    if (told) {
      const why = (REASONS as readonly string[]).includes(told.why ?? "") ? (told.why as TurnReason) : null;
      Object.assign(turn, { usd: told.usd, tokens: told.tokens, model: told.model && short(told.model), end: told.end, why });
    } else Object.assign(turn, message.error ? { end: "failed", why: null } : cancelled ? { end: "stopped", why: "stoppedByFriend" } : { end: "done" });
    if (typeof error === "string") turn.error = short(error);
    this.#last = turn;
    this.#own.save(turn);
  }

  /** The session is over. Turns still running were cut off. */
  ended(byT3: boolean, why: string): void {
    for (const turn of this.#turns.values()) {
      const cut = byT3 ? { end: "stopped", why: "chatClosed" } : { end: "failed", why: "connection", error: short(why) };
      this.#own.save(Object.assign(turn, { ms: Math.max(0, this.#own.now() - turn.at) }, cut));
    }
    this.#turns.clear();
  }
}
