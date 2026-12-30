// What T3 Code runs for a "Squad" entry. It asks TokenShare who has the most left, runs an ordinary
// connector session with them, and moves on to the next person as long as nothing has been started.
// From the first message on, the chat stays with whoever took it.
import { PassThrough } from "node:stream";
import * as acp from "../acp/messages";
import { askApp } from "../daemon/ask";
import { details, type Log } from "../log";
import { LineBuffer } from "../net/lines";
import { redact } from "../redact";
import { errorText, randomHex, withTimeout } from "../util";
import { MAX_ACP_LINE } from "../wire";
import type { ShimRunOptions } from "./main";
import {
  attachStdin, chatMessage, EventQueue, FAILED, howToDiagnose, isChat, NOT_RUNNING, objectOf, Output, OutputClosed, parseJson, standInReply,
  type JsonObject,
} from "./stdio";

type RunShim = (options: ShimRunOptions) => Promise<number>;
type SquadOptions = ShimRunOptions & { dataDir: string; log: Log };

/** T3 Code gives up on opening a chat after 90 seconds. Nobody new is tried after the first of these. */
const PICK_MS = 45_000;
const OPEN_MS = 80_000;
const MAX_TRIES = 5;
const CLOSE_MS = 25_000;
/** Chats that never got to anyone. Opening one again is the same as starting it. */
const NEW_PREFIX = "squad-new-";
const CHAT_PREFIX = "squad-";
const AGAIN = "Once that's sorted, send your message again.";

/** What T3 Code hears before anyone is picked. Both built-in tools can do all of this. */
const HELLO = {
  protocolVersion: 1,
  agentCapabilities: { loadSession: true, promptCapabilities: { image: true, embeddedContext: true } },
  authMethods: [],
};

interface Picked {
  pick: { grantId: string; name: string } | null;
  others: Array<{ name: string; why: string }>;
}

interface FoundChat {
  entry: string;
  name: string;
  inner: string;
  started: boolean;
  why: string | null;
}

const keyOf = (id: unknown) => JSON.stringify(id);

class Refusal extends Error {}

/** One ordinary connector session with one person. */
class Attempt {
  /** What their tool calls the chat. */
  real = "";
  readonly done: Promise<void>;
  /** Set once this is the one the chat runs on. Until then what it says is kept. */
  #listener: ((message: JsonObject) => void) | null = null;
  #held: JsonObject[] = [];
  #input = new PassThrough();
  #asked = new Map<string, { resolve: (result: JsonObject) => void; reject: (error: Error) => void }>();
  #count = 0;
  #over = false;

  #ended = false;

  constructor(
    readonly grantId: string,
    readonly name: string,
    options: SquadOptions,
    run: RunShim,
    onEnd: (attempt: Attempt, code: number) => void,
  ) {
    const finish = (code: number) => {
      if (this.#ended) return;
      this.#ended = true;
      onEnd(this, code);
    };
    const output = new PassThrough();
    const lines = new LineBuffer(MAX_ACP_LINE + 64 * 1024);
    output.on("data", (chunk: Buffer) => {
      try {
        lines.push(chunk);
      } catch (error) {
        options.log.warn("A Squad connection sent an oversized message", error);
        this.#over = true;
        for (const { reject } of this.#asked.values()) reject(new Refusal("The friend's tool sent a message that was too large."));
        this.#asked.clear();
        this.close();
        output.destroy();
        finish(1);
        return;
      }
      for (let line = lines.next(); line !== undefined; line = lines.next()) {
        const message = objectOf(parseJson(line));
        if (message) this.#onMessage(message);
      }
    });
    const read = new Promise<void>((resolve) => {
      output.once("end", resolve);
      output.once("close", resolve);
    });
    const args = { ...options.args, grant: grantId };
    this.done = run({ ...options, args, plain: true, io: { ...options.io, input: this.#input, output } })
      .catch((error) => {
        options.log.warn("A connection for a Squad chat broke", error);
        return 1;
      })
      .then(async (code) => {
        output.end();
        await read;
        this.#over = true;
        for (const { reject } of this.#asked.values()) reject(new Refusal("The connection closed."));
        this.#asked.clear();
        finish(code);
      });
  }

  #onMessage(message: JsonObject): void {
    const waiting = acp.method(message) === undefined ? this.#asked.get(keyOf(message.id)) : undefined;
    if (waiting) {
      this.#asked.delete(keyOf(message.id));
      const error = objectOf(message.error);
      if (error) waiting.reject(new Refusal(typeof error.message === "string" ? error.message : "no reason given"));
      else waiting.resolve(objectOf(message.result) ?? {});
    } else if (this.#listener) this.#listener(message);
    else this.#held.push(message);
  }

  ask(method: string, params: unknown): Promise<JsonObject> {
    if (this.#over) return Promise.reject(new Refusal("The connection closed."));
    const id = `tokenshare-${++this.#count}`;
    return new Promise((resolve, reject) => {
      this.#asked.set(keyOf(id), { resolve, reject });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  send(message: JsonObject): void {
    if (this.#over || this.#input.writableEnded || this.#input.destroyed) return;
    this.#input.write(`${JSON.stringify(message)}\n`);
  }

  listen(listener: (message: JsonObject) => void): void {
    this.#listener = listener;
    for (const message of this.#held.splice(0)) listener(message);
  }

  /** Its last words don't matter to T3 Code any more. */
  close(): void {
    this.#listener = () => {};
    this.#held = [];
    this.#input.end();
  }
}

class SquadFront {
  readonly #options: SquadOptions;
  readonly #run: RunShim;
  readonly #out: Output;
  readonly #log: Log;
  readonly #entry: string;
  readonly #attempts = new Set<Attempt>();
  #hello: unknown = {};
  #inChat = false;
  /** What T3 Code calls the chat. */
  #thread: string | null = null;
  /** What T3 Code asked for when it opened the chat, to ask the next person the same. */
  #folder: JsonObject = {};
  /** The model and modes picked before the first message, by what they set. */
  readonly #settings = new Map<string, { method: string; params: JsonObject }>();
  readonly #setting = new Map<string, { method: string; params: JsonObject }>();
  #now: Attempt | null = null;
  /** Whether something was sent, so the chat can't go to anyone else. */
  #started = false;
  /** The first message, until its answer is in. */
  #first: JsonObject | null = null;
  /** Whether the chat says who has the first message. */
  #told = false;
  /** Why there is nobody to talk to. */
  #why: string | null = null;
  #theySee = false;
  #skip: string[] = [];
  #failed: Array<{ name: string; why: string }> = [];
  /** Everyone who couldn't take this chat since it was opened. */
  readonly #passedOver = new Set<string>();
  /** Messages T3 Code is waiting on that haven't gone anywhere yet, and which of those it gave up on. */
  readonly #waiting = new Set<string>();
  readonly #cancelled = new Set<string>();
  #moving: Promise<void> | null = null;
  #finished = false;
  #finish!: (code: number) => void;

  constructor(options: SquadOptions, run: RunShim) {
    this.#options = options;
    this.#run = run;
    this.#out = new Output(options.io.output);
    this.#log = options.log;
    this.#entry = options.args.grant;
  }

  async run(): Promise<number> {
    this.#log.info("Squad connector started" + details({ entry: this.#entry }));
    const over = new Promise<number>((resolve) => {
      this.#finish = (code) => {
        this.#finished = true;
        resolve(code);
      };
    });
    const queue = new EventQueue();
    const input = attachStdin(this.#options.io.input, queue);
    void this.#read(queue);
    const code = await over;
    input.close();
    for (const attempt of this.#attempts) attempt.close();
    await withTimeout(Promise.all([...this.#attempts].map(({ done }) => done)), CLOSE_MS, "Closing took too long").catch((error) =>
      this.#log.warn("A Squad chat didn't close cleanly", error),
    );
    await this.#out.write("").catch(() => {});
    this.#log.info("Squad connector finished" + details({ code }));
    return code;
  }

  /** Takes what T3 Code sends one at a time, except giving up on a message, which can't wait its turn. */
  async #read(queue: EventQueue): Promise<void> {
    let turn = Promise.resolve();
    for (;;) {
      const event = await queue.next();
      if (this.#finished) return;
      if (event.kind === "end" || event.kind === "fatal") {
        if (event.kind === "fatal") this.#log.warn(event.why);
        return this.#finish(event.kind === "end" ? 0 : 1);
      }
      if (event.kind !== "line" || !event.line.trim()) continue;
      const message = objectOf(parseJson(event.line));
      if (!message) {
        this.#write(acp.errorReply(null, -32700, "TokenShare couldn't read that message."));
        continue;
      }
      const method = acp.method(message);
      if (method === "session/cancel") {
        for (const key of this.#waiting) this.#cancelled.add(key);
        // If they refuse it after this, it must not go on to someone else.
        if (this.#first) this.#cancelled.add(keyOf(this.#first.id));
        if (this.#first || this.#started) this.#forward(message);
        continue;
      }
      if (method === "session/prompt" && Object.hasOwn(message, "id")) this.#waiting.add(keyOf(message.id));
      turn = turn
        .then(() => this.#handle(message))
        .catch((error) => {
          this.#log.warn("The Squad connector hit an unexpected error", error);
          if (Object.hasOwn(message, "id") && method) this.#write(acp.errorReply(message.id, FAILED, redact(errorText(error))));
          this.#finish(1);
        });
    }
  }

  #write(message: JsonObject): void {
    this.#out.line(JSON.stringify(message)).catch((error) => {
      if (!(error instanceof OutputClosed)) this.#log.warn("Couldn't write to T3 Code", error);
      this.#finish(0);
    });
  }

  #ask<T>(command: string, args: Record<string, unknown>): Promise<T> {
    const port = Number(new URL(this.#options.args.daemonUrl).port || 80);
    return askApp(this.#options.dataDir, port, command, args, 20_000).catch((error: Error) => {
      const code = (error.cause as NodeJS.ErrnoException | undefined)?.code;
      throw code === "ECONNREFUSED" ? new Error(NOT_RUNNING) : error;
    }) as Promise<T>;
  }

  /** Passes something on to whoever has the chat, under the name their tool knows it by. */
  #forward(message: JsonObject): void {
    const params = objectOf(message.params);
    const renamed = params && params.sessionId === this.#thread ? { ...message, params: { ...params, sessionId: this.#now?.real } } : message;
    this.#now?.send(renamed);
  }

  async #handle(message: JsonObject): Promise<void> {
    while (this.#moving) await this.#moving;
    if (this.#finished) return;
    const method = acp.method(message);
    if (method === undefined || !Object.hasOwn(message, "id")) return this.#forward(message);
    const { id } = message;
    if (method === "initialize") {
      this.#hello = message.params;
      this.#inChat = isChat(message);
      return this.#write({ jsonrpc: "2.0", id, result: HELLO });
    }
    if (acp.opensSession(method)) return this.#open(message, method === "session/new" ? null : (acp.sessionId(message) ?? null));
    if (this.#why !== null) {
      this.#waiting.delete(keyOf(id));
      if (method !== "session/prompt") return this.#write(standInReply(id, method));
      return this.#explain(message, this.#why);
    }
    if (this.#thread === null) {
      this.#waiting.delete(keyOf(id));
      return this.#write(acp.errorReply(id, -32601, "Open a chat first."));
    }
    if (method === "session/prompt" && !this.#started && !this.#first) {
      this.#skip = [];
      this.#failed = [];
      return this.#move(message);
    }
    if (method === "session/prompt" && this.#first) {
      this.#waiting.delete(keyOf(id));
      return this.#write(acp.errorReply(id, FAILED, "Wait for your first message to start before sending another."));
    }
    if (!this.#now) {
      // They went offline before anything was sent. Someone else can still take it.
      const why = await this.#take();
      if (why !== null) {
        this.#waiting.delete(keyOf(id));
        return this.#write(acp.errorReply(id, FAILED, why));
      }
      this.#listen();
    }
    if (method.startsWith("session/set_")) this.#setting.set(keyOf(id), { method, params: objectOf(message.params) ?? {} });
    this.#waiting.delete(keyOf(id));
    this.#forward(message);
  }

  /* Opening */

  async #open(message: JsonObject, wanted: string | null): Promise<void> {
    this.#drop();
    this.#started = false;
    this.#first = null;
    this.#why = null;
    this.#skip = [];
    this.#failed = [];
    this.#settings.clear();
    this.#passedOver.clear();
    const { sessionId: _, ...folder } = objectOf(message.params) ?? {};
    this.#folder = folder;
    this.#thread = wanted ?? `${CHAT_PREFIX}${randomHex(16)}`;
    let result: JsonObject | string;
    try {
      const chat = wanted === null ? null : await this.#ask<FoundChat | null>("squadFind", { thread: wanted });
      if (wanted !== null && !chat && !wanted.startsWith(NEW_PREFIX)) result = "TokenShare doesn't know who has this chat any more. Start a new one.";
      else if (chat?.started) result = await this.#reopen(chat);
      else {
        const why = await this.#take();
        result = why ?? this.#result;
      }
    } catch (error) {
      result = redact(errorText(error));
    }
    if (this.#finished) return;
    if (typeof result !== "string") {
      // An old chat's messages come before the answer. After it, they would look new.
      if (this.#started) this.#listen();
      // The id is ours: their computer doesn't get to say which chat this is.
      this.#write({ jsonrpc: "2.0", id: message.id, result: { ...result, sessionId: this.#thread } });
      return this.#listen();
    }
    this.#log.warn("A Squad chat didn't open" + details({ why: result }));
    if (!this.#inChat) {
      this.#write(acp.errorReply(message.id, FAILED, result));
      return this.#finish(1);
    }
    // T3 Code only shows "Failed to open" when opening fails, so the reason is the answer to the first message.
    // It would also quietly start a new chat, which could go to someone else.
    this.#why = result;
    if (wanted === null) this.#thread = `${NEW_PREFIX}${randomHex(16)}`;
    this.#write({ jsonrpc: "2.0", id: message.id, result: { sessionId: this.#thread } });
  }

  /** What opening said, for T3 Code to pick a model from. */
  #result: JsonObject = {};

  #start(grantId: string, name: string): Attempt {
    const attempt = new Attempt(grantId, name, this.#options, this.#run, (ended, code) => {
      this.#attempts.delete(ended);
      if (this.#now === ended) this.#lost(code);
    });
    this.#attempts.add(attempt);
    return attempt;
  }

  /** Only ever goes back to whoever has the chat. */
  async #reopen(chat: FoundChat): Promise<JsonObject | string> {
    if (chat.why) return chat.why;
    const attempt = this.#start(chat.entry, chat.name);
    try {
      const opened = (async () => {
        await attempt.ask("initialize", this.#hello);
        return attempt.ask("session/load", { ...this.#folder, sessionId: chat.inner });
      })();
      const result = await withTimeout(opened, OPEN_MS, "It took too long to open.");
      attempt.real = chat.inner;
      this.#now = attempt;
      this.#started = true;
      return result;
    } catch (error) {
      attempt.close();
      return `${chat.name} has this chat, so it can't go on without them. ${redact(errorText(error))}\n\n${AGAIN} To use someone else's, start a new chat.`;
    }
  }

  /** Finds someone to take the chat, best first. Returns why when nobody can. */
  async #take(): Promise<string | null> {
    const since = Date.now();
    let others: Picked["others"] = [];
    for (let tries = 0; tries < MAX_TRIES && Date.now() - since < PICK_MS && !this.#finished; tries++) {
      let picked: Picked;
      try {
        picked = await this.#ask<Picked>("squadPick", { entry: this.#entry, skip: this.#skip });
      } catch (error) {
        return redact(errorText(error));
      }
      others = picked.others;
      if (!picked.pick || this.#finished) break;
      const { grantId, name } = picked.pick;
      const attempt = this.#start(grantId, name);
      try {
        this.#result = await withTimeout(this.#openWith(attempt), Math.max(1, since + OPEN_MS - Date.now()), "It took too long to open.");
        this.#now = attempt;
        return null;
      } catch (error) {
        attempt.close();
        this.#gaveUp(attempt, errorText(error));
      }
    }
    return this.#nobody(others);
  }

  #gaveUp({ grantId, name }: Attempt, why: string): void {
    this.#skip.push(grantId);
    this.#failed.push({ name, why: redact(why).trim() });
    this.#passedOver.add(name);
    this.#log.warn("A Squad chat has to go to someone else" + details({ grant: grantId, why }));
  }

  async #openWith(attempt: Attempt): Promise<JsonObject> {
    await attempt.ask("initialize", this.#hello);
    const result = await attempt.ask("session/new", this.#folder);
    if (typeof result.sessionId !== "string" || !result.sessionId) throw new Refusal("Their tool didn't open a chat.");
    attempt.real = result.sessionId;
    for (const { method, params } of this.#settings.values()) {
      await attempt.ask(method, { ...params, sessionId: attempt.real }).catch((error) => {
        throw new Refusal(`It can't use the settings you picked (${errorText(error)}).`);
      });
    }
    if (this.#inChat) this.#theySee = (await this.#note(attempt, false)).share;
    return result;
  }

  #note = ({ grantId, real }: Attempt, started: boolean) =>
    this.#ask<{ share: boolean }>("squadNote", { thread: this.#thread, grantId, inner: real, started });

  #nobody(others: Picked["others"]): string {
    const tried = [...new Map(this.#failed.map((one) => [one.name, one])).values()];
    const lines = [
      ...tried.map(({ name, why }) => `- ${name}: ${why}`),
      ...others.filter(({ name }) => !tried.some((one) => one.name === name)).map(({ name, why }) => `- ${name} ${why}.`),
    ];
    if (!lines.length) return "Nobody in your squad shares this with you any more. Ask one of them to share it again in TokenShare.";
    const help = tried.length ? howToDiagnose(this.#entry, this.#options.dataDir) : "";
    return `Nobody in your squad can take this chat right now. Nothing was sent, and your own plan wasn't used.\n\n${lines.join("\n")}\n\n${AGAIN}${help}`;
  }

  /* The first message */

  /** `before` is what has to be done first, whether or not it works. */
  #move(message: JsonObject, before?: Promise<unknown>): Promise<void> {
    const moving = Promise.resolve(before)
      .catch((error) => this.#log.warn("Couldn't note that a Squad chat moves on", error))
      .then(() => this.#sendFirst(message))
      .catch((error) => this.#write(acp.errorReply(message.id, FAILED, redact(errorText(error)))))
      .finally(() => (this.#moving = null));
    this.#moving = moving;
    return moving;
  }

  /** Sends the first message to whoever has the chat, finding someone new when they are gone. */
  async #sendFirst(message: JsonObject): Promise<void> {
    const key = keyOf(message.id);
    const why = this.#now ? null : await this.#take();
    const attempt = this.#now;
    if (this.#finished) return;
    if (this.#now) {
      this.#listen();
      // Before it goes out: if TokenShare closes now, the chat must still come back to them.
      if (this.#inChat && !this.#cancelled.has(key)) await this.#note(this.#now, true).catch((error) => this.#log.warn("Couldn't note who has a Squad chat", error));
    }
    this.#waiting.delete(key);
    if (this.#cancelled.delete(key)) {
      if (this.#now && this.#inChat) void this.#note(this.#now, false).catch(() => {});
      return this.#write({ jsonrpc: "2.0", id: message.id, result: { stopReason: "cancelled" } });
    }
    if (why !== null) return this.#explain(message, why);
    if (!this.#now) {
      // They went in between. Clear the started mark before trying someone else.
      if (attempt) {
        if (this.#inChat) void this.#note(attempt, false).catch(() => {});
        this.#gaveUp(attempt, "The connection closed.");
      }
      this.#waiting.add(key);
      return this.#sendFirst(message);
    }
    this.#first = message;
    this.#told = false;
    this.#forward(message);
  }

  #tellWho(): void {
    this.#told = true;
    if (!this.#inChat || !this.#thread || !this.#now) return;
    const others = [...this.#passedOver].filter((name) => name !== this.#now!.name);
    const moved = others.length ? ` (${others.join(" and ")} couldn't take it.)` : "";
    const seen = this.#theySee ? " They can read it in TokenShare." : "";
    this.#write(chatMessage(this.#thread, `**TokenShare:** ${this.#now.name} has this chat.${moved}${seen}\n\n`));
  }

  /* From whoever has the chat */

  #listen(): void {
    const attempt = this.#now;
    attempt?.listen((message) => this.#fromFriend(attempt, message));
  }

  #fromFriend(attempt: Attempt, message: JsonObject): void {
    if (this.#now !== attempt) return;
    const method = acp.method(message);
    if (method !== undefined) {
      const params = objectOf(message.params);
      if (this.#first && !this.#told && acp.showsWork(message)) this.#tellWho();
      return this.#write(params?.sessionId === attempt.real ? { ...message, params: { ...params, sessionId: this.#thread } } : message);
    }
    const key = keyOf(message.id);
    const setting = this.#setting.get(key);
    this.#setting.delete(key);
    if (setting && !message.error) this.#settings.set(`${setting.method}:${String(setting.params.configId ?? "")}`, setting);
    const error = objectOf(message.error);
    const started = objectOf(error?.data)?.started;
    if (this.#first && key === keyOf(this.#first.id)) {
      const first = this.#first;
      this.#first = null;
      const givenUp = this.#cancelled.delete(key);
      if (error && started === false && givenUp) {
        if (this.#inChat) void this.#note(attempt, false).catch(() => {});
        return this.#write({ jsonrpc: "2.0", id: message.id, result: { stopReason: "cancelled" } });
      }
      if (error && started === false) {
        this.#gaveUp(attempt, typeof error.message === "string" ? error.message : "no reason given");
        this.#drop();
        this.#waiting.add(key);
        void this.#move(first, this.#inChat ? this.#note(attempt, false) : undefined);
        return;
      }
      this.#started = true;
      if (!this.#told) this.#tellWho();
    }
    if (error && started !== undefined) delete error.data;
    this.#write(message);
  }

  #drop(): void {
    const attempt = this.#now;
    this.#now = null;
    this.#setting.clear();
    attempt?.close();
  }

  /** Whoever had the chat is gone. */
  #lost(code: number): void {
    this.#now = null;
    this.#setting.clear();
    if (this.#first) {
      const first = this.#first;
      this.#first = null;
      this.#write(acp.errorReply(first.id, FAILED, "The connection to your friend's computer closed."));
      this.#started = true;
    }
    // Nothing was sent, so the next message can go to someone else. T3 Code starts this again to go on with a chat.
    if (this.#started) this.#finish(code);
  }

  /** The answer to a message nobody can take. T3 Code starts a new connector for the next one. */
  #explain(message: JsonObject, why: string): void {
    this.#waiting.delete(keyOf(message.id));
    if (this.#inChat) {
      this.#write(chatMessage(this.#thread ?? "", `**TokenShare:** ${why}\n`));
      this.#write({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } });
    } else this.#write(acp.errorReply(message.id, FAILED, why));
    this.#finish(1);
  }
}

/** Runs one connector for a "Squad" entry, returning the process exit code. */
export const runSquad = (options: SquadOptions, run: RunShim): Promise<number> => new SquadFront(options, run).run();
