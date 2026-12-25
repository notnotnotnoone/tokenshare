// The log an agent or a curious person reads when something fails. Codes and keys are hidden.
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { redact } from "./redact";
import { errorText } from "./util";

/** One older file of this size is kept beside the current one. */
const LARGEST = 2_000_000;

export interface Log {
  info(message: string): void;
  warn(message: string, error?: unknown): void;
  error(message: string, error?: unknown): void;
}

/** Writes to `path`, or only to stderr without one. The app must open even where its log can't be written. */
export function createLog(path: string | null, echo = true): Log {
  const write = (level: string, message: string, error?: unknown) => {
    const detail = error === undefined ? "" : `: ${errorText(error)}`;
    const line = redact(`${new Date().toISOString()} ${level} ${message}${detail}`) + "\n";
    if (echo) process.stderr.write(line);
    if (!path) return;
    try {
      mkdirSync(dirname(path), { recursive: true });
      if ((statSync(path, { throwIfNoEntry: false })?.size ?? 0) > LARGEST) {
        renameSync(path, path.replace(/\.log$/, "") + ".old.log");
      }
      appendFileSync(path, line);
    } catch {
      // Nothing useful to do when the log itself can't be written.
    }
  };
  return {
    info: (message) => write("INFO", message),
    warn: (message, error) => write("WARN", message, error),
    error: (message, error) => write("ERROR", message, error),
  };
}

export const silentLog: Log = { info: () => {}, warn: () => {}, error: () => {} };
