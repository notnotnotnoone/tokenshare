// What a friend's turn did, for the log: when it started, which tools ran, how it ended and what it
// was charged. Names, sizes and times only, never the prompt, a command or a file's contents.
import { details, type Log } from "../log";
import type { Charge } from "./meter";

type Json = Record<string, unknown>;

const HEARTBEAT_MS = 30_000;

const objectOf = (value: unknown): Json | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : null;
const textOf = (value: unknown): string | undefined => (typeof value === "string" && value ? value : undefined);

/** One spelling for a path, so `C:\a`, `c:/a` and Git Bash's `/c/a` compare equal. */
const samePath = (path: string) =>
  path.replace(/[\\/]+/g, "/").replace(/^\/([a-z])(?=\/|$)/i, "$1:").replace(/\/$/, "").toLowerCase();

const PATHS_IN_COMMAND = /(?<![\w:/\\.~-])(?:~[\\/]|\$HOME\b|\$\{HOME\}|%USERPROFILE%|[a-z]:[\\/]|\/[a-z]\/|\/(?:home|Users)\/)[^\s"'`;|&<>)]*/gi;

/** Whether a tool call names a path outside the project copy. Commands are searched, so it is a good guess, not proof. */
export function leavesCopy(root: string, call: unknown): boolean {
  const update = objectOf(call);
  const input = objectOf(update?.rawInput);
  const inside = (path: string) => {
    const [at, top] = [samePath(path), samePath(root)];
    return at === top || at.startsWith(`${top}/`);
  };
  const absolute = (path: string) => /^(?:[a-z]:[\\/]|[\\/])/i.test(path);
  const named = [
    ...(Array.isArray(update?.locations) ? update.locations.map((one) => objectOf(one)?.path) : []),
    input?.file_path,
    input?.path,
    input?.cwd,
  ].filter((path): path is string => typeof path === "string" && absolute(path));
  const command = textOf(input?.command) ?? "";
  return [...named, ...(command.match(PATHS_IN_COMMAND) ?? [])].some((path) => !inside(path));
}

export interface TurnStart {
  session: string;
  turn: number;
  friend: string;
  grant: string;
  thread: string;
  /** The folder the turn should stay in. */
  root: string;
  model?: string;
  promptChars: number;
  promptParts: number;
}

interface Call {
  name: string;
  at: number;
  outside: boolean;
}

export class TurnTrace {
  readonly #log: Log;
  readonly #start: TurnStart;
  readonly #now: () => number;
  readonly #waiting: () => number;
  readonly #startedAt: number;
  readonly #calls = new Map<string, Call>();
  readonly #heartbeat: NodeJS.Timeout;
  #lastOutput: number | null = null;
  #messages = 0;
  #tools = 0;
  #failed = 0;
  #outside = 0;
  #context = 0;
  #rateLimit = "";
  #limitReached = false;
  #cancelledAt: number | null = null;
  #ended = false;
  /** Failed calls that named a place outside the project copy, for a tool that refuses those itself. */
  readonly refused = { file: 0, command: 0 };

  get tools(): number {
    return this.#tools;
  }

  get wasCancelled(): boolean {
    return this.#cancelledAt !== null;
  }

  /** The lender's plan had nothing left for this turn. */
  get limitReached(): boolean {
    return this.#limitReached;
  }

  /** `waiting` says how many messages have not reached the friend's computer yet. */
  constructor(log: Log, start: TurnStart, waiting: () => number = () => 0, now: () => number = Date.now) {
    this.#log = log;
    this.#start = start;
    this.#now = now;
    this.#waiting = waiting;
    this.#startedAt = now();
    const { friend, grant, thread, model, promptChars, promptParts } = start;
    this.#say("Turn started", { friend, grant, thread, model, promptChars, promptParts });
    this.#heartbeat = setInterval(() => this.progress(), HEARTBEAT_MS);
    this.#heartbeat.unref?.();
  }

  #say(what: string, fields: Parameters<typeof details>[0] = {}, warn = false): void {
    const line = what + details({ session: this.#start.session, turn: this.#start.turn, ...fields });
    if (warn) this.#log.warn(line);
    else this.#log.info(line);
  }

  /** Written while a turn runs, so one that hangs or is killed still leaves its last known state. */
  progress(): void {
    const now = this.#now();
    this.#say("Turn still running", {
      ms: now - this.#startedAt,
      quietMs: now - (this.#lastOutput ?? this.#startedAt),
      messages: this.#messages,
      tools: this.#tools,
      running: [...this.#calls.values()].map((call) => call.name).join(",") || undefined,
      contextTokens: this.#context,
      unsent: this.#waiting(),
    });
  }

  /** The friend pressed stop, or T3 Code did it for them. */
  cancelled(): void {
    this.#cancelledAt ??= this.#now();
    this.#say("Friend asked to stop the turn", { ms: this.#now() - this.#startedAt });
  }

  /** Takes in one message from the tool. */
  observe(message: unknown): void {
    if (this.#ended) return;
    const now = this.#now();
    const envelope = objectOf(message);
    const method = textOf(envelope?.method);
    if (this.#lastOutput === null) this.#say("First output", { ms: now - this.#startedAt });
    this.#lastOutput = now;
    this.#messages++;
    if (method !== undefined && method !== "session/update") {
      this.#say("Tool asked T3 Code for something", { method });
      return;
    }
    const update = objectOf(objectOf(envelope?.params)?.update);
    const kind = update?.sessionUpdate;
    if (kind === "tool_call" || kind === "tool_call_update") this.#observeCall(update!, now);
    else if (kind === "usage_update") this.#observeUsage(update!);
  }

  #observeCall(update: Json, now: number): void {
    const id = textOf(update.toolCallId);
    if (!id) return;
    let call = this.#calls.get(id);
    if (!call) {
      // An update for a call that already ended must not count it again.
      if (update.sessionUpdate !== "tool_call") return;
      const name = textOf(objectOf(objectOf(update._meta)?.claudeCode)?.toolName) ?? textOf(update.kind) ?? "tool";
      call = { name, at: now, outside: false };
      this.#calls.set(id, call);
      this.#tools++;
      this.#say("Tool call started", { tool: name, call: this.#tools });
    }
    if (!call.outside && leavesCopy(this.#start.root, update)) {
      call.outside = true;
      this.#outside++;
      this.#say("Tool call reaches outside the project copy, so what it changes there won't be sent back", { tool: call.name }, true);
    }
    if (update.status === "completed" || update.status === "failed") {
      this.#calls.delete(id);
      if (update.status === "failed") {
        this.#failed++;
        if (call.outside) this.refused[/^(?:execute|bash|shell)$/i.test(call.name) ? "command" : "file"]++;
      }
      this.#say("Tool call ended", { tool: call.name, status: update.status, ms: now - call.at });
    }
  }

  #observeUsage(update: Json): void {
    const cost = objectOf(update.cost)?.amount;
    if (typeof update.used === "number" && update.used !== this.#context) {
      this.#context = update.used;
      this.#say("Context size", { contextTokens: update.used, size: typeof update.size === "number" ? update.size : undefined });
    }
    if (typeof cost === "number") this.#say("Tool reported its cost", { threadUsd: cost });
    const limit = objectOf(objectOf(update._meta)?.["_claude/rateLimit"]);
    if (!limit) return;
    // Paid extra usage carries on where the plan stops.
    this.#limitReached = limit.status === "rejected" && limit.isUsingOverage !== true && limit.overageStatus !== "allowed";
    const known = details({
      status: textOf(limit.status),
      window: textOf(limit.rateLimitType),
      used: typeof limit.utilization === "number" ? limit.utilization : undefined,
      resetsAt: typeof limit.resetsAt === "number" ? limit.resetsAt : textOf(limit.resetsAt),
    });
    if (known === this.#rateLimit) return;
    this.#rateLimit = known;
    this.#say(`Provider's rate limit:${known}`, {}, limit.status === "rejected");
  }

  /** `response` is null when the tool never answered, and `why` then says what cut it off. */
  ended(response: unknown, charge: Charge | null, why: string | null): void {
    if (this.#ended) return;
    this.#ended = true;
    clearInterval(this.#heartbeat);
    const now = this.#now();
    const answer = objectOf(response);
    const error = objectOf(answer?.error);
    this.#say(
      response === null ? "Turn cut off" : error ? "Turn failed" : "Turn ended",
      {
        why: response === null ? (why ?? "unknown") : undefined,
        stopReason: textOf(objectOf(answer?.result)?.stopReason),
        error: error ? (textOf(error.message) ?? "no reason given") : undefined,
        ms: now - this.#startedAt,
        stoppedAfterMs: this.#cancelledAt === null ? undefined : now - this.#cancelledAt,
        messages: this.#messages,
        tools: this.#tools,
        failedTools: this.#failed,
        outsideCopy: this.#outside,
        unfinishedTools: [...this.#calls.values()].map((call) => call.name).join(",") || undefined,
        contextTokens: this.#context,
        usd: charge?.estimatedUsd.toFixed(4) ?? "unknown",
        input: charge?.inputTokens,
        output: charge?.outputTokens,
        cached: charge?.cachedTokens,
      },
      response === null || error !== null,
    );
    if (!charge && this.#messages > 0) {
      this.#say("Turn used your plan but the tool never said how much, so nothing was charged to your friend", {}, true);
    }
  }
}
