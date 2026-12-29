// Structured client-side logging, buffered and flushed to the desktop app's `logs/client.log`.
// Never logs codes, secrets, prompts, or chat contents (the main process also redacts every line).

export type ClientLogLevel = "INFO" | "WARN" | "ERROR";

export interface ClientLogEntry {
  at: string;
  level: ClientLogLevel;
  scope: string;
  message: string;
}

export type LogFields = Record<string, string | number | boolean | null | undefined>;

const FLUSH_MS = 1000;
const MAX_BUFFER = 100;
const MAX_BATCH = 50;
const MAX_PER_SECOND = 200;
const MAX_VALUE = 800;
const MAX_MESSAGE = 2000;

export function formatFields(fields?: LogFields): string {
  if (!fields) return "";
  let out = "";
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null) continue;
    const text = String(value).replace(/[\r\n\t]+/g, " ").slice(0, MAX_VALUE);
    out += ` ${key}=${/^[^\s"]+$/.test(text) ? text : JSON.stringify(text)}`;
  }
  return out;
}

export function formatError(error: unknown): string {
  if (error instanceof Error) {
    const stack = error.stack ? ` | ${error.stack.replace(/[\r\n]+/g, " <- ").slice(0, 600)}` : "";
    return `${error.name}: ${error.message}${stack}`;
  }
  if (typeof error === "string") return error.slice(0, 600);
  if (error === undefined) return "undefined";
  try {
    return (JSON.stringify(error) ?? String(error)).slice(0, 600);
  } catch {
    return String(error).slice(0, 600);
  }
}

let buffer: ClientLogEntry[] = [];
let flushTimer: number | undefined;
let windowStart = Date.now();
let sentInWindow = 0;
let droppedInWindow = 0;
let handlersInstalled = false;

function sink(entries: ClientLogEntry[]): void {
  const send = typeof window !== "undefined" ? window.tokenshare?.log : undefined;
  if (send) {
    try {
      send(entries);
    } catch {
      // Never break the UI because logging failed.
    }
    return;
  }
  if (import.meta.env?.DEV) {
    for (const entry of entries) {
      const fn = entry.level === "ERROR" ? console.error : entry.level === "WARN" ? console.warn : console.info;
      fn(`[${entry.scope}] ${entry.message}`);
    }
  }
}

export function flushClientLog(): void {
  if (flushTimer !== undefined) {
    clearTimeout(flushTimer);
    flushTimer = undefined;
  }
  if (!buffer.length) return;
  const batch = buffer.splice(0, buffer.length);
  for (let i = 0; i < batch.length; i += MAX_BATCH) {
    sink(batch.slice(i, i + MAX_BATCH));
  }
}

function enqueue(level: ClientLogLevel, scope: string, message: string): void {
  const now = Date.now();
  if (now - windowStart >= 1000) {
    if (droppedInWindow > 0) {
      buffer.push({
        at: new Date(now).toISOString(),
        level: "WARN",
        scope: "log",
        message: `Dropped ${droppedInWindow} client log lines due to rate limit`,
      });
    }
    windowStart = now;
    sentInWindow = 0;
    droppedInWindow = 0;
  }
  if (sentInWindow >= MAX_PER_SECOND) {
    droppedInWindow++;
    return;
  }
  sentInWindow++;
  buffer.push({
    at: new Date(now).toISOString(),
    level,
    scope: scope.slice(0, 48),
    message: message.slice(0, MAX_MESSAGE),
  });
  if (level === "ERROR" || buffer.length >= MAX_BUFFER) {
    flushClientLog();
    return;
  }
  if (flushTimer === undefined && typeof window !== "undefined") {
    flushTimer = window.setTimeout(flushClientLog, FLUSH_MS);
  }
}

export interface ClientLogger {
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields, error?: unknown): void;
  error(message: string, fields?: LogFields, error?: unknown): void;
}

export function clientLog(scope: string): ClientLogger {
  const line = (message: string, fields?: LogFields, error?: unknown) =>
    `${message}${formatFields(fields)}${error === undefined ? "" : ` err=${JSON.stringify(formatError(error))}`}`;
  return {
    info: (message, fields) => enqueue("INFO", scope, line(message, fields)),
    warn: (message, fields, error) => enqueue("WARN", scope, line(message, fields, error)),
    error: (message, fields, error) => enqueue("ERROR", scope, line(message, fields, error)),
  };
}

export function installClientErrorHandlers(): void {
  if (handlersInstalled || typeof window === "undefined") return;
  handlersInstalled = true;
  const log = clientLog("window");
  window.addEventListener("error", (event) => {
    log.error(
      "Uncaught error",
      { file: event.filename || undefined, line: event.lineno || undefined, col: event.colno || undefined, message: event.message },
      event.error,
    );
  });
  window.addEventListener("unhandledrejection", (event) => {
    log.error("Unhandled promise rejection", undefined, event.reason);
  });
  window.addEventListener("pagehide", () => flushClientLog());
  window.addEventListener("beforeunload", () => flushClientLog());
  document.addEventListener("visibilitychange", () => {
    log.info("Visibility changed", { hidden: document.hidden });
    if (document.hidden) flushClientLog();
  });
  log.info("Client started", {
    href: window.location.protocol,
    dpr: window.devicePixelRatio || 1,
    width: window.innerWidth,
    height: window.innerHeight,
    hidden: document.hidden,
  });
}
