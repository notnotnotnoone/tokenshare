// How the connector talks to T3 Code: its messages on stdin and stdout, and what it says when there is
// no session to pass them to.
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import * as acp from "../acp/messages";
import type { Log } from "../log";
import { LineBuffer } from "../net/lines";
import { redact } from "../redact";
import { errorText, isPlainId, serial } from "../util";
import { MAX_ACP_LINE, type LenderFrame } from "../wire";

export const FAILED = -32029;

export const NOT_RUNNING = "TokenShare isn't running on this computer. Open it, then try again.";

export type JsonObject = Record<string, unknown>;

export class OutputClosed extends Error {}

export function objectOf(value: unknown): JsonObject | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as JsonObject) : null;
}

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function isChat(initialize: unknown): boolean {
  const params = objectOf(objectOf(initialize)?.params);
  return objectOf(params?.clientInfo)?.name === "t3-code";
}

export function standInReply(id: unknown, method: string): JsonObject {
  let result: unknown;
  switch (method) {
    case "initialize":
      result = { protocolVersion: 1, agentCapabilities: { loadSession: false } };
      break;
    case "session/new":
      result = { sessionId: `tokenshare-${process.pid}` };
      break;
    case "session/load":
    case "session/resume":
    case "session/set_model":
    case "session/set_mode":
    case "session/set_config_option":
      result = {};
      break;
    default:
      return acp.errorReply(id, -32601, "Not available right now.");
  }
  return { jsonrpc: "2.0", id, result };
}

export function chatMessage(thread: string, text: string): JsonObject {
  return {
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: thread,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
    },
  };
}

export function howToDiagnose(grant: string, dataDir: string): string {
  const names = process.platform === "win32" ? ["tokenshare.cmd", "tokenshare.exe"] : ["tokenshare"];
  let command: string | null = null;
  for (const folder of [join(dataDir, "bin"), dirname(process.execPath)]) {
    for (const name of names) {
      const found = join(folder, name);
      if (existsSync(found)) {
        command = found;
        break;
      }
    }
    if (command) break;
  }
  if (!command) return "";
  const shown = isPlainId(grant) ? grant : JSON.stringify(grant);
  const quoted = process.platform === "win32" ? `"${command}"` : `'${command.replace(/'/g, "'\\''")}'`;
  return `\n\nTo diagnose: ${quoted} doctor --grant ${shown}`;
}

export interface TaskToken {
  id: number;
  kind: string;
}

export class Output {
  #queue = serial();
  #failed: Error | null = null;

  constructor(private stream: NodeJS.WritableStream) {
    stream.on("error", (error) => {
      this.#failed ??= error;
    });
  }

  write(text: string): Promise<void> {
    return this.#queue(
      () =>
        new Promise<void>((resolve, reject) => {
          if (this.#failed) return reject(new OutputClosed(errorText(this.#failed)));
          try {
            this.stream.write(text, (error?: Error | null) => {
              if (error) reject(new OutputClosed(errorText(error)));
              else resolve();
            });
          } catch (error) {
            reject(new OutputClosed(errorText(error)));
          }
        }),
    );
  }

  line(text: string): Promise<void> {
    return this.write(`${text}\n`);
  }
}

export type ShimEvent =
  | { kind: "line"; line: string }
  | { kind: "end" }
  | { kind: "lender"; frame: LenderFrame; size: number }
  | { kind: "fatal"; why: string }
  | { kind: "task"; token: TaskToken; ok: true; value: unknown }
  | { kind: "task"; token: TaskToken; ok: false; error: unknown }
  | { kind: "timer"; token: TaskToken; name: string };

export class EventQueue {
  #items: ShimEvent[] = [];
  #waiters: ((event: ShimEvent) => void)[] = [];
  #held = 0;

  /** Bytes from the friend's computer that are waiting to be handled. */
  get held(): number {
    return this.#held;
  }

  push(event: ShimEvent): void {
    const waiting = this.#waiters.shift();
    if (waiting) return waiting(event);
    if (event.kind === "lender") this.#held += event.size;
    this.#items.push(event);
  }

  next(): Promise<ShimEvent> {
    const event = this.#items.shift();
    if (!event) return new Promise((resolve) => this.#waiters.push(resolve));
    if (event.kind === "lender") this.#held -= event.size;
    return Promise.resolve(event);
  }
}

export interface InputHandle {
  close(): void;
}

export function attachStdin(input: NodeJS.ReadableStream, queue: EventQueue): InputHandle {
  const lines = new LineBuffer(MAX_ACP_LINE);
  let closed = false;
  const detach = () => {
    input.off("data", onData);
    input.off("end", onEnd);
    input.off("close", onEnd);
    input.off("error", onEnd);
  };
  const onData = (chunk: Buffer | string) => {
    if (closed) return;
    try {
      lines.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    } catch {
      for (let line = lines.next(); line !== undefined; line = lines.next()) queue.push({ kind: "line", line });
      closed = true;
      detach();
      queue.push({ kind: "fatal", why: "A message was too large to send." });
      return;
    }
    for (let line = lines.next(); line !== undefined; line = lines.next()) queue.push({ kind: "line", line });
  };
  const onEnd = () => {
    if (closed) return;
    closed = true;
    detach();
    queue.push({ kind: "end" });
  };
  if ((input as { readableEnded?: boolean }).readableEnded) queue.push({ kind: "end" });
  else {
    input.on("data", onData);
    input.on("end", onEnd);
    input.on("close", onEnd);
    input.on("error", onEnd);
  }
  return {
    close() {
      if (!closed) {
        closed = true;
        detach();
      }
    },
  };
}

export interface ExplainOptions {
  why: string;
  unopened: Array<{ rawId: unknown; method: string }>;
  chat: boolean;
  /** Fails the first request even in a chat. */
  plain?: boolean;
  queue: EventQueue;
  out: Output;
  log: Log;
}

/**
 * Tells T3 Code why there is no session, and returns once it knows. In a chat it only shows
 * "Failed to open provider session" when opening fails, so the thread opens and the first message
 * is answered with the reason. Everywhere else the first request fails.
 */
export async function explain({ why, unopened, chat, plain, queue, out, log }: ExplainOptions): Promise<void> {
  const reason = redact(why);
  log.warn(reason);
  for (const { rawId, method } of unopened) {
    await out.line(JSON.stringify(standInReply(rawId, method)));
  }
  let inChat = chat || unopened.length > 0;
  for (;;) {
    const event = await queue.next();
    if (event.kind === "end") return;
    if (event.kind !== "line" || event.line.trim() === "") continue;
    const message = objectOf(parseJson(event.line));
    if (!message) continue;
    const method = acp.method(message);
    if (!Object.hasOwn(message, "id") || method === undefined) continue;
    if (!plain && method === "initialize" && isChat(message)) inChat = true;
    if (!inChat) {
      await out.line(JSON.stringify(acp.errorReply(message.id, FAILED, reason)));
      return;
    }
    if (method !== "session/prompt") {
      await out.line(JSON.stringify(standInReply(message.id, method)));
      continue;
    }
    const thread = acp.sessionId(message) ?? "";
    const text = `**TokenShare couldn't open this:** ${reason}\n\nOnce that's sorted, send your message again.\n`;
    await out.line(JSON.stringify(chatMessage(thread, text)));
    await out.line(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } }));
    return;
  }
}
