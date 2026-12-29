// Runs a program and collects a bounded amount of its output. Used for npm, --version and shell probes.
import { homedir } from "node:os";
import spawn from "cross-spawn";
import type { ChildProcess } from "node:child_process";
import { silentLog } from "../log";
import {
  DEFAULT_TIMEOUTS,
  type CommandRunner,
  type RunOptions,
  type RunResult,
  type ToolEnvOptions,
  type ToolTimeouts,
} from "./types";

const MAX_STDERR = 64 * 1024;
const MAX_STDOUT = 256 * 1024;
/** Stopping a program and what it started takes a moment on Windows. */
const KILL_WAIT_MS = 5_000;

/** Keeps the last `limit` bytes of a stream without letting it grow without bound. */
export class TailBuffer {
  private chunks: Buffer[] = [];
  private length = 0;

  constructor(private readonly limit: number) {}

  push(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.length += chunk.length;
    while (this.chunks.length > 1 && this.length - this.chunks[0].length >= this.limit) {
      this.length -= this.chunks[0].length;
      this.chunks.shift();
    }
  }

  text(): string {
    if (this.length === 0) return "";
    const all = Buffer.concat(this.chunks);
    return all.subarray(Math.max(0, all.length - this.limit)).toString("utf8");
  }
}

/** Kills a child and its grandchildren. Windows needs the tree kill for .cmd wrappers. */
export function killTree(child: ChildProcess): void {
  const alone = () => {
    try {
      child.kill();
    } catch {
      // Already gone.
    }
  };
  if (process.platform !== "win32") {
    try {
      if (child.pid) process.kill(-child.pid, "SIGTERM");
      else child.kill("SIGTERM");
    } catch {
      alone();
    }
    const hard = setTimeout(() => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
    }, 500);
    child.once("exit", () => clearTimeout(hard));
    hard.unref?.();
    return;
  }
  if (!child.pid) return alone();
  try {
    // Only this at first: once the wrapper itself is gone, taskkill can't find what it started.
    const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    killer.once("error", alone);
    killer.once("close", alone);
  } catch {
    alone();
  }
}

export const defaultRunner: CommandRunner = (program, args, options) =>
  new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn(program, [...args], {
        cwd: options.cwd,
        env: options.env,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      reject(error);
      return;
    }
    let stdout = "";
    const stderr = new TailBuffer(MAX_STDERR);
    let settled = false;
    let timer: NodeJS.Timeout | undefined;

    const finish = (result: RunResult) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      reject(error);
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length >= MAX_STDOUT) return;
      stdout += chunk.toString("utf8").slice(0, MAX_STDOUT - stdout.length);
    });
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.once("error", fail);
    child.once("close", (code, signal) => {
      finish({ code, signal, stdout, stderr: stderr.text(), timedOut: false });
    });

    if (options.timeoutMs !== undefined) {
      timer = setTimeout(() => {
        const stopped = () => {
          finish({ code: null, signal: null, stdout, stderr: stderr.text(), timedOut: true });
          child.stdout?.destroy();
          child.stderr?.destroy();
        };
        if (child.exitCode !== null || child.signalCode !== null) {
          killTree(child);
          stopped();
          return;
        }
        // Whoever asked may delete its files next, so it goes first, but nobody waits for it forever.
        const giveUp = setTimeout(stopped, KILL_WAIT_MS);
        giveUp.unref?.();
        child.removeAllListeners("close");
        child.once("exit", () => {
          clearTimeout(giveUp);
          stopped();
        });
        killTree(child);
      }, options.timeoutMs);
      timer.unref?.();
    }
  });

export interface ResolvedOptions {
  home: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  runner: CommandRunner;
  log: typeof silentLog;
  timeouts: ToolTimeouts;
}

export function resolveOptions(options: ToolEnvOptions = {}): ResolvedOptions {
  return {
    home: options.home ?? homedir(),
    env: options.env ?? process.env,
    platform: options.platform ?? process.platform,
    runner: options.runner ?? defaultRunner,
    log: options.log ?? silentLog,
    timeouts: { ...DEFAULT_TIMEOUTS, ...options.timeouts },
  };
}

export type { RunOptions };
