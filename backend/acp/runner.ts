// Runs one local ACP-compatible CLI as a child process for a parallel lender session.
import { spawn as spawnProcess, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import crossSpawn from "cross-spawn";
import { silentLog, type Log } from "../log";
import { LineBuffer } from "../net/lines";
import { redact } from "../redact";
import { errorText } from "../util";
import { MAX_ACP_LINE } from "../wire";

export { extractUsage, extractUsageFromLine, ratesForModel, totalTokens } from "./messages";
export type { TurnUsage, UsageOptions, UsageRates } from "./messages";

export interface Launch {
  program: string;
  args?: readonly string[];
}

export interface AcpExit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

export interface RunnerOptions {
  maxLineBytes?: number;
  maxStderrLineBytes?: number;
  stderrLines?: number;
  stderrBytes?: number;
  /** How long a tool may close itself after its input ends. */
  graceMs?: number;
  /** How long to wait after SIGTERM before sending SIGKILL on Unix. */
  killWaitMs?: number;
  log?: Log;
  env?: NodeJS.ProcessEnv;
}

const DEFAULT_MAX_LINE = MAX_ACP_LINE;
const DEFAULT_MAX_STDERR_LINE = 64 * 1024;
const DEFAULT_STDERR_LINES = 20;
const DEFAULT_STDERR_BYTES = 4096;
const DEFAULT_GRACE_MS = 3000;
const DEFAULT_KILL_WAIT_MS = 1000;
/** Matches the bounded channel the Rust runner used, so a chatty tool blocks instead of filling memory. */
const MAX_QUEUED_LINES = 256;

const byteLength = (text: string) => Buffer.byteLength(text, "utf8");

function waitForExit(exited: Promise<AcpExit>, ms: number): Promise<AcpExit | null> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(null);
    }, ms);
    timer.unref?.();
    void exited.then((exit) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(exit);
    });
  });
}

export class AcpChildHandle {
  readonly #child: ChildProcess;
  readonly #program: string;
  readonly #stdin: NodeJS.WritableStream & { end(): void; destroyed?: boolean; writableEnded?: boolean };
  readonly #stdoutStream: NodeJS.ReadableStream & { pause(): void; resume(): void };
  readonly #log: Log;
  readonly #maxLineBytes: number;
  readonly #maxStderrLineBytes: number;
  readonly #maxStderrLines: number;
  readonly #maxStderrBytes: number;
  readonly #graceMs: number;
  readonly #killWaitMs: number;
  readonly #exited: Promise<AcpExit>;
  readonly #stderrClosed: Promise<void>;
  #resolveExit!: (exit: AcpExit) => void;
  #resolveStderrClosed!: () => void;
  #exit: AcpExit | null = null;
  #exitLogged = false;
  #queue: string[] = [];
  #waiting: ((line: string | null) => void)[] = [];
  #linesClosed = false;
  #stopping = false;
  #stopped = false;
  #stopPromise: Promise<AcpExit> | null = null;
  #stderr: string[] = [];
  #readError: Error | null = null;

  private constructor(child: ChildProcess, program: string, options: RunnerOptions) {
    this.#child = child;
    this.#program = program;
    this.#log = options.log ?? silentLog;
    this.#maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE;
    this.#maxStderrLineBytes = options.maxStderrLineBytes ?? DEFAULT_MAX_STDERR_LINE;
    this.#maxStderrLines = Math.max(1, options.stderrLines ?? DEFAULT_STDERR_LINES);
    this.#maxStderrBytes = Math.max(1, options.stderrBytes ?? DEFAULT_STDERR_BYTES);
    this.#graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
    this.#killWaitMs = options.killWaitMs ?? DEFAULT_KILL_WAIT_MS;

    const stdin = child.stdin;
    const stdout = child.stdout;
    const stderr = child.stderr;
    if (!stdin || !stdout || !stderr) throw new Error(`Couldn't start ${program}: its input or output is missing.`);
    this.#stdin = stdin;
    this.#stdoutStream = stdout;

    // A tool that exits while we're writing must not crash the app with an unhandled pipe error.
    stdin.on("error", () => {});

    this.#stderrClosed = new Promise<void>((resolve) => {
      this.#resolveStderrClosed = resolve;
    });
    this.#exited = new Promise<AcpExit>((resolve) => {
      this.#resolveExit = resolve;
      const finish = (code: number | null, signal: NodeJS.Signals | null) => this.#finishExit(code, signal);
      if (child.exitCode !== null || child.signalCode !== null) {
        finish(child.exitCode, child.signalCode);
      }
      child.once("exit", (code, signal) => finish(code, signal));
    });
    child.on("error", (error) => {
      const code = (error as NodeJS.ErrnoException).code;
      // cross-spawn reports a missing command on Windows by turning its exit code 1 into an error.
      if (!this.#exit && (code === "ENOENT" || error.message.startsWith("spawn "))) {
        this.#log.warn(`${program} couldn't start`, error);
        this.#finishExit(1, null);
        return;
      }
      this.#log.warn(`${program} had a process error`, error);
    });

    void this.#pumpStdout(stdout);
    void this.#pumpStderr(stderr);
  }

  #finishExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.#exit) return;
    this.#exit = { code, signal };
    this.#log.info(`${this.#program} exited (pid ${this.#child.pid}, code ${code}, signal ${signal}, asked to: ${this.#stopping})`);
    if (!this.#stopping) this.#scheduleLogExit();
    this.#resolveExit(this.#exit);
  }

  static async spawn(launch: Launch, cwd: string, options: RunnerOptions = {}): Promise<AcpChildHandle> {
    const looksLikePath = launch.program.includes("/") || launch.program.includes("\\") || /^[A-Za-z]:/.test(launch.program);
    if (looksLikePath && !existsSync(launch.program)) {
      throw new Error(`Couldn't start ${launch.program}: the program wasn't found.`);
    }
    const env = { ...(options.env ?? process.env) };
    // Set when TokenShare itself was started from inside Claude Code, which won't nest.
    delete env.CLAUDECODE;
    delete env.CLAUDE_CODE_ENTRYPOINT;
    const child = crossSpawn(launch.program, [...(launch.args ?? [])], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      // On Unix a new process group lets stop() signal the tool and everything it started.
      detached: process.platform !== "win32",
    });
    await new Promise<void>((resolve, reject) => {
      const onSpawn = () => {
        cleanup();
        resolve();
      };
      const onError = (error: Error) => {
        cleanup();
        reject(new Error(`Couldn't start ${launch.program}: ${errorText(error)}`));
      };
      const cleanup = () => {
        child.off("spawn", onSpawn);
        child.off("error", onError);
      };
      child.once("spawn", onSpawn);
      child.once("error", onError);
    }).catch((error) => {
      try {
        child.kill();
      } catch {
        // It never started.
      }
      throw error;
    });
    return new AcpChildHandle(child, launch.program, options);
  }

  get pid(): number | undefined {
    return this.#child.pid;
  }

  get exitCode(): number | null {
    return this.#exit?.code ?? null;
  }

  get exitSignal(): NodeJS.Signals | null {
    return this.#exit?.signal ?? null;
  }

  /** Resolves when the child itself has exited. */
  get exited(): Promise<AcpExit> {
    return this.#exited;
  }

  /** Set when the tool sent a line longer than the limit. The stream then ends. */
  get readError(): Error | null {
    return this.#readError;
  }

  /** The last stderr lines, already redacted, bounded by line count and bytes. */
  get stderrTail(): string[] {
    return [...this.#stderr];
  }

  /** A short summary of the most recent stderr, for an error message. */
  stderrSummary(maxChars = 800): string {
    const text = this.#stderr.filter((line) => line.trim()).join("\n").trim();
    const chars = Array.from(text);
    return chars.length <= maxChars ? text : chars.slice(chars.length - maxChars).join("");
  }

  #logExit(): void {
    if (this.#exitLogged) return;
    const exit = this.#exit;
    if (!exit || (exit.code === 0 && !exit.signal)) return;
    this.#exitLogged = true;
    const how = exit.signal ? `signal ${exit.signal}` : `code ${exit.code}`;
    const detail = this.stderrSummary(800);
    this.#log.warn(`${this.#program} stopped working (${how})${detail ? `: ${detail}` : ""}`);
  }

  #scheduleLogExit(): void {
    let timer: NodeJS.Timeout | undefined;
    const once = () => {
      if (timer) clearTimeout(timer);
      this.#logExit();
    };
    void this.#stderrClosed.then(once);
    timer = setTimeout(once, 500);
    timer.unref?.();
  }

  #finishLines(dropQueue: boolean): void {
    this.#linesClosed = true;
    if (dropQueue) this.#queue = [];
    for (const waiter of this.#waiting.splice(0)) waiter(null);
  }

  #pushLine(line: string): void {
    if (this.#linesClosed) return;
    const waiter = this.#waiting.shift();
    if (waiter) waiter(line);
    else this.#queue.push(line);
  }

  #pushStderr(line: string): void {
    const clean = redact(line);
    if (!clean) return;
    this.#stderr.push(clean);
    while (this.#stderr.length > this.#maxStderrLines) this.#stderr.shift();
    let total = this.#stderr.reduce((sum, item) => sum + byteLength(item) + 1, 0);
    while (total > this.#maxStderrBytes && this.#stderr.length > 1) {
      const removed = this.#stderr.shift()!;
      total -= byteLength(removed) + 1;
    }
    if (this.#stderr.length === 1 && total > this.#maxStderrBytes) {
      const chars = Array.from(this.#stderr[0]);
      let bytes = byteLength(this.#stderr[0]);
      let start = 0;
      while (bytes > this.#maxStderrBytes && start < chars.length) {
        bytes -= byteLength(chars[start]);
        start++;
      }
      this.#stderr[0] = chars.slice(start).join("");
    }
  }

  async #pumpStdout(stream: NodeJS.ReadableStream): Promise<void> {
    let buffer = new LineBuffer(this.#maxLineBytes);
    let discarding = false;
    try {
      for await (const chunk of stream) {
        let data = Buffer.isBuffer(chunk) ? chunk : typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk as Uint8Array);
        if (discarding) {
          const newline = data.indexOf(10);
          if (newline < 0) continue;
          data = data.subarray(newline + 1);
          discarding = false;
        }
        try {
          buffer.push(data);
        } catch {
          // Deliver lines already extracted before the oversized one.
          let line: string | undefined;
          while ((line = buffer.next()) !== undefined) this.#pushLine(line);
          if (!this.#readError) this.#readError = new Error("The tool sent a message that was too long.");
          this.#log.warn("The tool sent a message that was too long.");
          this.#finishLines(false);
          buffer = new LineBuffer(this.#maxLineBytes);
          // Keep draining so the tool isn't blocked writing to a full pipe.
          discarding = true;
          this.#stdoutStream.resume();
          continue;
        }
        let line: string | undefined;
        while ((line = buffer.next()) !== undefined) this.#pushLine(line);
        if (!this.#linesClosed && this.#queue.length >= MAX_QUEUED_LINES) stream.pause();
      }
      if (!discarding && !this.#readError) {
        try {
          // Rust's lines() also yields a final line without a newline.
          buffer.push(Buffer.from("\n"));
          let line: string | undefined;
          while ((line = buffer.next()) !== undefined) this.#pushLine(line);
        } catch {
          if (!this.#readError) this.#readError = new Error("The tool sent a message that was too long.");
        }
      }
    } catch (error) {
      if (!this.#stopping) this.#log.warn("Couldn't read the tool's output", error);
    } finally {
      this.#finishLines(false);
    }
  }

  async #pumpStderr(stream: NodeJS.ReadableStream): Promise<void> {
    let buffer = new LineBuffer(this.#maxStderrLineBytes);
    let discarding = false;
    try {
      for await (const chunk of stream) {
        let data = Buffer.isBuffer(chunk) ? chunk : typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk as Uint8Array);
        if (discarding) {
          const newline = data.indexOf(10);
          if (newline < 0) continue;
          data = data.subarray(newline + 1);
          discarding = false;
        }
        try {
          buffer.push(data);
        } catch {
          let line: string | undefined;
          while ((line = buffer.next()) !== undefined) this.#pushStderr(line);
          this.#pushStderr("[stderr line too long]");
          buffer = new LineBuffer(this.#maxStderrLineBytes);
          discarding = true;
          continue;
        }
        let line: string | undefined;
        while ((line = buffer.next()) !== undefined) this.#pushStderr(line);
      }
      if (!discarding) {
        try {
          buffer.push(Buffer.from("\n"));
          let line: string | undefined;
          while ((line = buffer.next()) !== undefined) this.#pushStderr(line);
        } catch {
          // Nothing more useful to keep.
        }
      }
    } catch (error) {
      if (!this.#stopping) this.#log.warn("Couldn't read the tool's error output", error);
    } finally {
      this.#resolveStderrClosed();
    }
  }

  /** Next line of the tool's output, or null once it has ended. */
  nextLine(): Promise<string | null> {
    if (this.#queue.length > 0) {
      const line = this.#queue.shift()!;
      if (this.#queue.length < MAX_QUEUED_LINES && !this.#stopped) this.#stdoutStream.resume();
      return Promise.resolve(line);
    }
    if (this.#linesClosed) return Promise.resolve(null);
    return new Promise((resolve) => this.#waiting.push(resolve));
  }

  async *lines(): AsyncGenerator<string> {
    for (;;) {
      const line = await this.nextLine();
      if (line === null) return;
      yield line;
    }
  }

  async sendLine(line: string): Promise<void> {
    if (this.#stopped || this.#stdin.writableEnded || this.#stdin.destroyed) {
      throw new Error("The tool has stopped working.");
    }
    const data = line.endsWith("\n") ? line : line + "\n";
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error | null) => {
        if (settled) return;
        settled = true;
        this.#stdin.off("error", onError);
        if (error) reject(new Error(`Couldn't write to the tool: ${errorText(error)}`));
        else resolve();
      };
      const onError = (error: Error) => finish(error);
      this.#stdin.once("error", onError);
      try {
        this.#stdin.write(data, (error?: Error | null) => finish(error));
      } catch (error) {
        finish(error as Error);
      }
    });
  }

  /** Lets a tool close itself first on Unix; always kills the whole process tree on stop. */
  stop(): Promise<AcpExit> {
    if (!this.#stopPromise) this.#stopPromise = this.#stop();
    return this.#stopPromise;
  }

  async #stop(): Promise<AcpExit> {
    this.#stopping = true;
    this.#stopped = true;
    // The Rust runner dropped its stdout receiver, so stop delivering lines right away.
    this.#finishLines(true);
    // Resume stdout so a paused tool cannot block on a full pipe during teardown.
    this.#stdoutStream.resume();

    if (process.platform === "win32") {
      // taskkill /T only finds children while the root is still alive, so run it before ending stdin.
      const pid = this.#child.pid;
      if (pid !== undefined) await this.#taskkill(pid);
      try {
        this.#stdin.end();
      } catch {
        // It may already be closed.
      }
      if (!this.#exit) {
        try {
          this.#child.kill();
        } catch {
          // It may have just exited.
        }
      }
      const exited = await waitForExit(this.#exited, 5000);
      if (exited) return exited;
      this.#log.warn(`${this.#program} did not exit after kill (pid ${pid})`);
      return this.#exit ?? { code: null, signal: null };
    }

    try {
      this.#stdin.end();
    } catch {
      // It may already be closed.
    }
    const graceful = await waitForExit(this.#exited, this.#graceMs);
    if (graceful) {
      // A clean exit can still leave helpers in its process group.
      this.#signalGroup("SIGKILL");
      return graceful;
    }
    await this.#killTree();
    return this.#exited;
  }

  #signalGroup(signal: NodeJS.Signals): boolean {
    const pid = this.#child.pid;
    if (pid === undefined) return false;
    try {
      process.kill(-pid, signal);
      return true;
    } catch {
      try {
        return this.#child.kill(signal);
      } catch {
        return false;
      }
    }
  }

  async #taskkill(pid: number): Promise<void> {
    await new Promise<void>((resolve) => {
      let killer: ChildProcess;
      try {
        killer = spawnProcess("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      } catch {
        resolve();
        return;
      }
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, 5000);
      timer.unref?.();
      killer.once("error", finish);
      killer.once("close", finish);
    });
  }

  async #killTree(): Promise<void> {
    this.#signalGroup("SIGTERM");
    const exited = await waitForExit(this.#exited, this.#killWaitMs);
    if (exited) {
      // Clean up any children that outlived the tool itself.
      this.#signalGroup("SIGKILL");
      return;
    }
    this.#signalGroup("SIGKILL");
    try {
      this.#child.kill("SIGKILL");
    } catch {
      // It may have exited between the check and the signal.
    }
  }
}
