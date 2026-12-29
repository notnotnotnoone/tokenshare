// Opens an empty ACP session with a tool to see whether it starts and is signed in.
import spawn from "cross-spawn";
import type { ChildProcess } from "node:child_process";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { z } from "zod";
import { toolCheck as toolCheckSchema, type ToolCheck, type ToolStatus } from "../types";
import { errorText, randomHex } from "../util";
import { clip } from "./find";
import { killTree, resolveOptions, TailBuffer } from "./runner";
import type { Launch, ToolOptions } from "./types";

/** A running tool may only send this much on one JSON-RPC line. */
const MAX_ACP_LINE = 1024 * 1024;
const MAX_STDERR = 64 * 1024;
/** Stopping a tool and what it started takes a moment on Windows. */
const KILL_WAIT_MS = 5_000;

const rpcMessage = z
  .object({
    id: z.union([z.number(), z.string()]).optional(),
    method: z.string().optional(),
    params: z.unknown().optional(),
    result: z.unknown().optional(),
    error: z.unknown().optional(),
  })
  .catchall(z.unknown());

const rpcError = z
  .object({
    code: z.unknown().optional(),
    message: z.unknown().optional(),
    data: z.unknown().optional(),
  })
  .catchall(z.unknown());

const helloResult = z
  .object({
    agentCapabilities: z
      .object({
        sessionCapabilities: z
          .object({ delete: z.unknown() })
          .catchall(z.unknown())
          .optional(),
      })
      .catchall(z.unknown())
      .optional(),
  })
  .catchall(z.unknown());

class NoAnswerError extends Error {
  constructor() {
    super("the tool closed without answering");
  }
}

interface LineWaiter {
  resolve: (line: string | null) => void;
  reject: (error: unknown) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

/** Splits a program's stdout into JSON-RPC lines without buffering an unbounded line. */
class LineReader {
  private pending = Buffer.alloc(0);
  private readonly lines: string[] = [];
  private readonly waiters: LineWaiter[] = [];
  private ended = false;
  private failure: unknown = null;

  constructor(
    private readonly stream: Readable,
    private readonly maxLine: number,
  ) {
    stream.on("data", this.onData);
    stream.on("end", this.onEnd);
    stream.on("close", this.onEnd);
    stream.on("error", this.onError);
  }

  private readonly onData = (chunk: Buffer) => {
    if (this.ended) return;
    this.pending = Buffer.concat([this.pending, chunk]);
    for (;;) {
      const newline = this.pending.indexOf(0x0a);
      if (newline < 0) break;
      const bytes = this.pending.subarray(0, newline);
      this.pending = this.pending.subarray(newline + 1);
      if (bytes.length > this.maxLine) {
        this.fail(new Error("It sent a reply that was too long."));
        return;
      }
      this.pushLine(bytes.toString("utf8").replace(/\r$/, ""));
      if (this.ended) return;
    }
    if (this.pending.length > this.maxLine) {
      this.fail(new Error("It sent a reply that was too long."));
    }
  };

  private readonly onEnd = () => {
    if (this.ended) return;
    if (this.pending.length > 0) {
      if (this.pending.length > this.maxLine) {
        this.fail(new Error("It sent a reply that was too long."));
        return;
      }
      this.pushLine(this.pending.toString("utf8").replace(/\r$/, ""));
      this.pending = Buffer.alloc(0);
    }
    this.ended = true;
    this.detach();
    for (const waiter of this.waiters.splice(0)) this.resolveWaiter(waiter, null);
  };

  private readonly onError = (error: Error) => {
    this.fail(error);
  };

  private pushLine(line: string): void {
    const waiter = this.waiters.shift();
    if (waiter) this.resolveWaiter(waiter, line);
    else this.lines.push(line);
  }

  private resolveWaiter(waiter: LineWaiter, value: string | null): void {
    if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener("abort", waiter.onAbort);
    waiter.resolve(value);
  }

  private rejectWaiter(waiter: LineWaiter, error: unknown): void {
    if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener("abort", waiter.onAbort);
    waiter.reject(error);
  }

  private detach(): void {
    this.stream.off("data", this.onData);
    this.stream.off("end", this.onEnd);
    this.stream.off("close", this.onEnd);
    this.stream.off("error", this.onError);
  }

  private fail(error: unknown): void {
    if (this.ended) return;
    this.ended = true;
    this.failure = error;
    this.detach();
    for (const waiter of this.waiters.splice(0)) this.rejectWaiter(waiter, error);
    this.stream.destroy();
  }

  next(signal?: AbortSignal): Promise<string | null> {
    if (this.failure !== null) return Promise.reject(this.failure);
    if (this.lines.length > 0) return Promise.resolve(this.lines.shift() ?? null);
    if (this.ended) return Promise.resolve(null);
    if (signal?.aborted) return Promise.reject(signal.reason ?? new Error("aborted"));
    return new Promise((resolve, reject) => {
      const waiter: LineWaiter = { resolve, reject, signal };
      if (signal) {
        waiter.onAbort = () => {
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) this.waiters.splice(index, 1);
          reject(signal.reason ?? new Error("aborted"));
        };
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      this.waiters.push(waiter);
    });
  }

  close(): void {
    this.ended = true;
    this.detach();
    for (const waiter of this.waiters.splice(0)) this.resolveWaiter(waiter, null);
  }
}

function isAuthError(message: string, data: unknown): boolean {
  let extra = "";
  if (data !== undefined && data !== null) {
    try {
      extra = typeof data === "string" ? data : JSON.stringify(data);
    } catch {
      extra = "";
    }
  }
  return /auth|sign[\s_-]?in|log[\s_-]?in|login|credential|not signed|signed out|unauthori[sz]ed|expired/i.test(
    `${message} ${extra}`,
  );
}

function canDelete(hello: unknown): boolean {
  const result =
    hello && typeof hello === "object" ? (hello as Record<string, unknown>).result : undefined;
  const parsed = helloResult.safeParse(result);
  if (!parsed.success) return false;
  const value = parsed.data.agentCapabilities?.sessionCapabilities?.delete;
  return value === true || (typeof value === "object" && value !== null && !Array.isArray(value));
}

function sessionIdOf(session: unknown): string | null {
  if (!session || typeof session !== "object") return null;
  const result = (session as Record<string, unknown>).result;
  if (!result || typeof result !== "object") return null;
  const id = (result as Record<string, unknown>).sessionId;
  return typeof id === "string" && id.length > 0 ? id : null;
}

async function writeLine(stdin: Writable, line: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    try {
      stdin.write(line, (error) => (error ? reject(error) : resolve()));
    } catch (error) {
      reject(error);
    }
  });
}

async function limitWait(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  try {
    await Promise.race([work, limit]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** A short ACP conversation with a tool. */
class Talk {
  private nextId = 0;
  signedIn = true;

  constructor(
    private readonly stdin: Writable,
    private readonly reader: LineReader,
    private readonly deleteMs: number,
  ) {}

  async openAndDiscard(folder: string, signal?: AbortSignal): Promise<boolean> {
    const hello = await this.ask("initialize", { protocolVersion: 1, clientCapabilities: {} }, signal);
    if (!this.signedIn) return false;
    const version = (hello.result as { protocolVersion?: unknown } | undefined)?.protocolVersion;
    // Newer ones answer a prompt before the work is done, which would end every friend's turn at once.
    if (typeof version === "number" && version !== 1) throw new Error("It needs a newer TokenShare.");
    const session = await this.ask("session/new", { cwd: folder, mcpServers: [] }, signal);
    if (!this.signedIn) return false;
    const sessionId = sessionIdOf(session);
    if (!sessionId) throw new Error("It answered without opening a session.");
    // Don't leave an empty session behind in the tool's own history.
    const signedIn = this.signedIn;
    if (canDelete(hello)) {
      const gone = this.ask("session/delete", { sessionId }, signal).catch(() => {});
      await limitWait(gone, this.deleteMs);
    }
    return signedIn;
  }

  private async ask(method: string, params: unknown, signal?: AbortSignal): Promise<z.infer<typeof rpcMessage>> {
    this.nextId += 1;
    const id = this.nextId;
    const request = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    try {
      await writeLine(this.stdin, `${request}\n`);
    } catch {
      throw new NoAnswerError();
    }
    for (;;) {
      const raw = await this.reader.next(signal);
      if (raw === null) throw new NoAnswerError();
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        continue;
      }
      const checked = rpcMessage.safeParse(parsed);
      if (!checked.success) continue;
      const message = checked.data;
      if (message.method === "auth/status_update" && message.params && typeof message.params === "object") {
        const state = (message.params as Record<string, unknown>).state;
        if (typeof state === "string") {
          if (state === "authenticated") this.signedIn = true;
          else if (state === "unauthenticated" || state === "expired" || state === "signed_out") {
            this.signedIn = false;
          }
        }
      }
      if (message.id !== id || message.method !== undefined) continue;
      if (message.error !== undefined && message.error !== null) {
        const parsedError = rpcError.safeParse(message.error);
        if (!parsedError.success) throw new Error("It refused to open a session.");
        const code = typeof parsedError.data.code === "number" ? parsedError.data.code : null;
        const said = typeof parsedError.data.message === "string" ? parsedError.data.message : "";
        if (code === -32000 && isAuthError(said, parsedError.data.data)) {
          this.signedIn = false;
        } else {
          throw new Error(clip(said || "It refused to open a session."));
        }
      }
      return message;
    }
  }
}

interface SessionSettings {
  env: NodeJS.ProcessEnv;
  checkTimeoutMs: number;
  deleteMs: number;
  exitMs: number;
  stderrMs: number;
}

function waitSpawn(child: ChildProcess, signal: AbortSignal): Promise<void> {
  if (child.pid) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      child.off("spawn", onSpawn);
      child.off("error", onError);
      signal.removeEventListener("abort", onAbort);
    };
    const onSpawn = () => {
      cleanup();
      resolve();
    };
    const onError = (error: Error) => {
      cleanup();
      reject(new Error(`It didn't start: ${error.message}`));
    };
    const onAbort = () => {
      cleanup();
      reject(signal.reason ?? new Error("aborted"));
    };
    child.once("spawn", onSpawn);
    child.once("error", onError);
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function waitForExit(child: ChildProcess, ms: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    let done = false;
    const finish = (exited: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.off("exit", onExit);
      resolve(exited);
    };
    const onExit = () => finish(true);
    const timer = setTimeout(() => finish(false), ms);
    child.once("exit", onExit);
  });
}

async function waitValue<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  try {
    return await Promise.race([work.catch(() => fallback), limit]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Returns whether the tool is signed in. */
async function openSession(
  launch: Launch,
  folder: string,
  settings: SessionSettings,
): Promise<boolean> {
  const env = { ...settings.env };
  // Set when TokenShare itself was started from inside Claude Code, which won't nest.
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  const child = spawn(launch.program, launch.args, {
    cwd: folder,
    env,
    detached: process.platform !== "win32",
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  child.on("error", () => {});
  child.stdin?.on("error", () => {});

  const stderrTail = new TailBuffer(MAX_STDERR);
  let stderrDone: Promise<void> = Promise.resolve();
  if (child.stderr) {
    const stream = child.stderr;
    stderrDone = new Promise<void>((resolve) => {
      const onData = (chunk: Buffer) => stderrTail.push(chunk);
      const done = () => {
        stream.off("data", onData);
        resolve();
      };
      stream.on("data", onData);
      stream.once("end", done);
      stream.once("close", done);
      stream.once("error", done);
    });
  }

  const abort = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    abort.abort(new Error("timeout"));
    killTree(child);
  }, settings.checkTimeoutMs);

  let reader: LineReader | null = null;
  let result: { ok: true; signedIn: boolean } | { ok: false; error: unknown };
  try {
    await waitSpawn(child, abort.signal);
    if (!child.stdin || !child.stdout) throw new Error("It didn't start");
    reader = new LineReader(child.stdout, MAX_ACP_LINE);
    const talk = new Talk(child.stdin, reader, settings.deleteMs);
    const signedIn = await talk.openAndDiscard(folder, abort.signal);
    result = { ok: true, signedIn };
  } catch (error) {
    result = { ok: false, error };
  } finally {
    clearTimeout(timer);
    try {
      child.stdin?.end();
    } catch {
      // Already closed.
    }
  }

  if (child.pid && child.exitCode === null && child.signalCode === null) {
    const exited = await waitForExit(child, settings.exitMs);
    if (!exited) {
      killTree(child);
      // Its folder can't be deleted while it still runs.
      await waitForExit(child, KILL_WAIT_MS);
    }
  }
  reader?.close();
  child.stdin?.destroy();
  child.stdout?.destroy();

  if (result.ok) {
    child.stderr?.destroy();
    return result.signedIn;
  }
  if (timedOut) {
    child.stderr?.destroy();
    throw new Error("It started but didn't answer in time.");
  }
  if (result.error instanceof NoAnswerError) {
    await waitValue(stderrDone, settings.stderrMs, undefined);
    const said = stderrTail.text();
    child.stderr?.destroy();
    const line = said
      .split(/\r?\n/)
      .map((part) => part.trim())
      .filter((part) => part.length > 0)
      .pop();
    if (line) throw new Error(`It stopped: ${clip(line)}`);
    throw new Error("It stopped without saying why.");
  }
  child.stderr?.destroy();
  if (result.error instanceof Error) throw result.error;
  throw new Error(errorText(result.error));
}

/** Starts a tool and opens an empty session, as a friend's session would. Sends no prompt. */
export async function checkLaunch(launch: Launch, options: ToolOptions): Promise<ToolCheck> {
  const s = resolveOptions(options);
  const now = options.now ?? Date.now;
  const folder = join(options.dataDir, "checks", randomHex(16));
  let status: ToolStatus = "failed";
  let detail: string | null = null;
  try {
    await fs.mkdir(folder, { recursive: true });
    try {
      const signedIn = await openSession(launch, folder, {
        env: s.env,
        checkTimeoutMs: s.timeouts.checkMs,
        deleteMs: s.timeouts.deleteMs,
        exitMs: s.timeouts.exitMs,
        stderrMs: s.timeouts.stderrMs,
      });
      status = signedIn ? "ready" : "signedOut";
    } catch (error) {
      status = "failed";
      detail = errorText(error);
    }
  } catch (error) {
    status = "failed";
    detail = errorText(error);
  }
  await fs.rm(folder, { recursive: true, force: true }).catch(() => {});
  return toolCheckSchema.parse({ status, detail, checkedAt: new Date(now()).toISOString() });
}
