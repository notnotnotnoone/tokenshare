// Small helpers used across the backend.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import { dirname } from "node:path";
import { PLAIN_ID } from "./types";

export const isPlainId = (id: string) => PLAIN_ID.test(id);
export const randomHex = (bytes: number) => randomBytes(bytes).toString("hex");
/** 32 hex characters, like a v4 UUID without dashes. */
export const newSecret = () => randomHex(16);
export const nowIso = (now = Date.now()) => new Date(now).toISOString();
export const toMs = (iso: string) => Date.parse(iso);

/** A valid T3 Code id: `[a-z0-9_-]`, at most 64 characters. */
export function sanitizeT3Id(raw: string): string {
  let out = "";
  let dash = false;
  for (const ch of raw) {
    if (out.length >= 64) break;
    if (/[A-Za-z0-9_]/.test(ch)) {
      out += ch.toLowerCase();
      dash = false;
    } else if (!dash && out) {
      out += "-";
      dash = true;
    }
  }
  return out.replace(/-+$/, "") || "ts-grant";
}

/** One line, short enough for a tile. */
export function shortName(raw: string): string {
  const clean = raw.replace(/\p{Cc}/gu, "").trim();
  return Array.from(clean).slice(0, 40).join("").trimEnd();
}

/** Compares secrets without telling how much of them matched. */
export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Rejects with `message` if `work` takes longer than `ms`. The work itself keeps going. */
export function withTimeout<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

export const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Windows refuses a rename while a virus scanner or indexer has the file open. */
export async function renameRetrying(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fs.rename(from, to);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 9 || !["EPERM", "EACCES", "EBUSY"].includes(code ?? "")) throw error;
      await sleep(20 * (attempt + 1));
    }
  }
}

/** Replaces a file all at once, so a crash leaves either the old contents or the new. */
export async function writeAtomic(path: string, data: string | Uint8Array, mode = 0o600): Promise<void> {
  await fs.mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${randomHex(4)}.tmp`;
  const handle = await fs.open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, mode);
  try {
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await renameRetrying(tmp, path);
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

/** Runs tasks one at a time, in the order they were asked for. */
export function serial() {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(task: () => Promise<T>): Promise<T> => {
    const next = tail.then(task, task);
    tail = next.catch(() => {});
    return next;
  };
}
