// What you spent in Claude Code yourself, so a plan's rise can be split between you and your friends.
//
// Claude Code writes down how many tokens each answer took, which is what its own /cost adds up. Only
// that, the model, the time and the answer's id are looked at, and none of it is kept on disk or sent.
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { ratesForModel } from "../acp/messages";
import { copiesDir } from "../git/sync";
import { details, silentLog, type Log } from "../log";
import { errorText, serial } from "../util";

/** The weekly limit is the longest that is ever looked back on. */
const KEEP_MS = 8 * 24 * 60 * 60_000;
const CHUNK = 1024 * 1024;
/** Pictures make long lines, but an answer's token counts are never on one of these. */
const MAX_LINE = 16 * 1024 * 1024;
const NEWLINE = 0x0a;
const USAGE = Buffer.from('"usage"');

export interface OwnUse {
  at: number;
  usd: number;
}

const count = z.number().nonnegative().nullish().transform((value) => value ?? 0);
const answer = z.object({
  type: z.literal("assistant"),
  timestamp: z.string(),
  message: z.object({
    id: z.string().min(1).max(200),
    model: z.string().max(200),
    usage: z.object({
      input_tokens: count,
      output_tokens: count,
      cache_read_input_tokens: count,
      cache_creation_input_tokens: count,
      cache_creation: z.object({ ephemeral_1h_input_tokens: count }).nullish(),
    }),
  }),
});

function costOf(model: string, usage: z.infer<typeof answer>["message"]["usage"]): number {
  const rates = ratesForModel(model);
  const writes = usage.cache_creation_input_tokens;
  // Written to last an hour, which costs twice what plain input does.
  const long = Math.min(writes, usage.cache_creation?.ephemeral_1h_input_tokens ?? 0);
  return (
    (usage.input_tokens * rates.inputPerMillion +
      usage.output_tokens * rates.outputPerMillion +
      usage.cache_read_input_tokens * rates.cacheReadPerMillion +
      (writes - long) * rates.cacheWritePerMillion +
      long * rates.inputPerMillion * 2) /
    1_000_000
  );
}

/** What Claude Code names a folder's chats after. */
const chatsNameOf = (folder: string) => folder.replace(/[^a-zA-Z0-9]/g, "-").toLowerCase();

export interface OwnCostOptions {
  dataDir: string;
  env?: Record<string, string | undefined>;
  home?: string;
  log?: Log;
  now?: () => number;
}

export class OwnCost {
  readonly #folder: string;
  readonly #friends: string;
  readonly #log: Log;
  readonly #now: () => number;
  readonly #queue = serial();
  /** How far each file has been read, up to the end of its last whole line. */
  readonly #read = new Map<string, number>();
  readonly #uses = new Map<string, OwnUse>();
  #known = false;
  #failing = false;

  constructor({ dataDir, env = process.env, home = homedir(), log = silentLog, now = Date.now }: OwnCostOptions) {
    this.#folder = join(env.CLAUDE_CONFIG_DIR?.trim() || join(home, ".claude"), "projects");
    this.#friends = `${chatsNameOf(copiesDir(dataDir))}-`;
    this.#log = log;
    this.#now = now;
  }

  /** What you spent after `from`, up to `to`. Null when Claude Code's records can't be read or don't go back that far. */
  between(from: number, to: number): OwnUse[] | null {
    if (!this.#known || from < this.#now() - KEEP_MS) return null;
    return [...this.#uses.values()].filter((one) => one.at > from && one.at <= to);
  }

  /** Reads what was written since last time. Never fails: without it, only what friends spent is known. */
  refresh(): Promise<void> {
    return this.#queue(async () => {
      const wasKnown = this.#known;
      const before = this.#uses.size;
      const started = this.#now();
      try {
        await this.#refresh();
        this.#known = true;
        this.#failing = false;
        if (!wasKnown || this.#uses.size !== before) {
          this.#log.info("Refreshed own Claude Code cost" + details({ uses: this.#uses.size, delta: this.#uses.size - before, files: this.#read.size, ms: this.#now() - started }));
        }
      } catch (error) {
        this.#known = false;
        const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
        if (!this.#failing && !missing) this.#log.warn(`Couldn't read what you spent in Claude Code: ${errorText(error)}`);
        this.#failing = true;
      }
    });
  }

  async #refresh(): Promise<void> {
    const oldest = this.#now() - KEEP_MS;
    for (const [id, use] of this.#uses) if (use.at < oldest) this.#uses.delete(id);
    const seen = new Set<string>();
    for (const entry of await fs.readdir(this.#folder, { withFileTypes: true })) {
      // Friends' chats run in copies of their projects. Those are already counted as theirs.
      if (!entry.isDirectory() || entry.name.toLowerCase().startsWith(this.#friends)) continue;
      await this.#readFolder(join(this.#folder, entry.name), oldest, seen);
    }
    for (const path of this.#read.keys()) if (!seen.has(path)) this.#read.delete(path);
  }

  async #readFolder(folder: string, oldest: number, seen: Set<string>): Promise<void> {
    for (const entry of await fs.readdir(folder, { withFileTypes: true }).catch(() => [])) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) await this.#readFolder(path, oldest, seen);
      else if (entry.name.endsWith(".jsonl")) {
        seen.add(path);
        // One being deleted or written right now is tried again next time.
        await this.#readFile(path, oldest).catch(() => {});
      }
    }
  }

  async #readFile(path: string, oldest: number): Promise<void> {
    const { size, mtimeMs } = await fs.stat(path);
    let from = this.#read.get(path) ?? 0;
    if (from > size) from = 0;
    if (from === size || mtimeMs < oldest) return;
    const file = await fs.open(path, "r");
    try {
      const chunk = Buffer.allocUnsafe(Math.min(CHUNK, size - from));
      let rest: Buffer[] = [];
      let waiting = 0;
      for (let at = from; at < size; ) {
        const { bytesRead } = await file.read(chunk, 0, Math.min(chunk.length, size - at), at);
        if (!bytesRead) break;
        const got = chunk.subarray(0, bytesRead);
        let start = 0;
        for (let end = got.indexOf(NEWLINE); end >= 0; end = got.indexOf(NEWLINE, start)) {
          const piece = got.subarray(start, end);
          if (waiting + piece.length <= MAX_LINE) this.#takeLine(waiting ? Buffer.concat([...rest, piece]) : piece, oldest);
          rest = [];
          waiting = 0;
          start = end + 1;
          this.#read.set(path, at + start);
        }
        const piece = got.subarray(start);
        waiting += piece.length;
        if (waiting > MAX_LINE) rest = [];
        else if (piece.length) rest.push(Buffer.from(piece));
        at += bytesRead;
      }
    } finally {
      await file.close();
    }
  }

  #takeLine(line: Buffer, oldest: number): void {
    if (!line.includes(USAGE)) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line.toString("utf8"));
    } catch {
      return;
    }
    const found = answer.safeParse(parsed);
    if (!found.success) return;
    const { id, model, usage } = found.data.message;
    const at = Date.parse(found.data.timestamp);
    if (!(at >= oldest)) return;
    const usd = costOf(model, usage);
    if (!(usd > 0)) return;
    // An answer is written down once for each part of it, and again in a chat that continues from this one.
    const known = this.#uses.get(id);
    if (known) known.usd = Math.max(known.usd, usd);
    else this.#uses.set(id, { at, usd });
  }
}
