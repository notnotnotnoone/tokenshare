// Pictures a tool looked at, found in its ACP messages. Used on the lender's side to keep them with a
// chat, and on the borrower's side so their T3 Code can show one that isn't on their computer yet.
import { promises as fs } from "node:fs";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";

type Json = Record<string, unknown>;

/** Bigger ones are left out. */
export const MAX_PICTURE = 10 * 1024 * 1024;
export const MAX_PICTURES_EACH = 8;

const EXTENSIONS = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/avif": ".avif",
  "image/bmp": ".bmp",
  "image/x-icon": ".ico",
  "image/svg+xml": ".svg",
} as const;
export type PictureType = keyof typeof EXTENSIONS;
export const PICTURE_TYPES = Object.keys(EXTENSIONS) as PictureType[];
export const extensionOf = (type: PictureType) => EXTENSIONS[type];

export interface Picture {
  type: PictureType;
  data: Buffer;
}

const objectOf = (value: unknown): Json | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : null;

/** What a file really is, going by how it starts. Its name and what the tool called it prove nothing. */
export function pictureType(data: Buffer): PictureType | null {
  const ascii = (from: number, to: number) => data.subarray(from, to).toString("latin1");
  if (ascii(0, 8) === "\x89PNG\r\n\x1a\n") return "image/png";
  if (ascii(0, 3) === "\xff\xd8\xff") return "image/jpeg";
  if (/^GIF8[79]a/.test(ascii(0, 6))) return "image/gif";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  if (ascii(4, 8) === "ftyp" && /avi[fs]/.test(ascii(8, 32))) return "image/avif";
  if (ascii(0, 2) === "BM" && data.length > 26) return "image/bmp";
  if (ascii(0, 4) === "\0\0\x01\0") return "image/x-icon";
  const start = data.subarray(0, 4096).toString("utf8").replace(/^﻿/, "").replace(/<!--[\s\S]*?-->/g, "");
  if (/^\s*(?:<\?xml[^>]*>\s*)?(?:<!DOCTYPE svg[^>]*>\s*)?<svg[\s>]/i.test(start)) return "image/svg+xml";
  return null;
}

export function pictureFrom(base64: unknown): Picture | null {
  if (typeof base64 !== "string" || !base64 || base64.length > (MAX_PICTURE * 4) / 3 + 4) return null;
  const data = Buffer.from(base64, "base64");
  const type = data.length <= MAX_PICTURE ? pictureType(data) : null;
  return type && { type, data };
}

/** The pictures inside a tool's result or a message, without the same one twice. */
export function picturesIn(...values: unknown[]): Picture[] {
  const found = new Map<string, Picture>();
  const look = (value: unknown, depth: number) => {
    if (found.size >= MAX_PICTURES_EACH || depth > 4) return;
    if (Array.isArray(value)) {
      for (const one of value.slice(0, 200)) look(one, depth + 1);
      return;
    }
    const block = objectOf(value);
    if (!block) return;
    if (block.type === "image") {
      const base64 = objectOf(block.source)?.data ?? block.data;
      const picture = typeof base64 === "string" && !found.has(base64) ? pictureFrom(base64) : null;
      if (picture) found.set(base64 as string, picture);
    } else if (block.content !== undefined) look(block.content, depth + 1);
  };
  for (const value of values) look(value, 0);
  return [...found.values()];
}

/** The names T3 Code takes for a picture. */
const NAMED = /\.(?:apng|avif|bmp|gif|ico|jfif|jpe?g|png|svg|webp)$/i;
export const isPictureName = (path: string) => path.length <= 4096 && !/[\r\n]/.test(path) && NAMED.test(path.trim());

export interface PictureRead {
  /** The file it read, where that is named like a picture. */
  path: string | null;
  /** The pictures in its result. */
  pictures: Picture[];
}

/** Follows tool calls, since only the first message about one says what kind it is and which file it reads. */
export class PictureReads {
  readonly #calls = new Map<string, { read: boolean; path: string | null }>();

  /** What a step that just finished looked at, or null when that was no picture. */
  observe(message: unknown): PictureRead | null {
    const update = objectOf(objectOf(objectOf(message)?.params)?.update);
    const id = update?.toolCallId;
    if (!update || typeof id !== "string") return null;
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return null;
    let call = this.#calls.get(id);
    if (!call) {
      if (this.#calls.size >= 1000) this.#calls.delete(this.#calls.keys().next().value!);
      this.#calls.set(id, (call = { read: false, path: null }));
    }
    if (typeof update.kind === "string") call.read = update.kind === "read";
    const input = objectOf(update.rawInput);
    const first = Array.isArray(update.locations) ? objectOf(update.locations[0])?.path : undefined;
    const path = [first, input?.path, input?.filePath, input?.file_path].find((one) => typeof one === "string" && one.trim() !== "");
    if (path !== undefined) call.path = path as string;
    if (update.status !== "completed" && update.status !== "failed") return null;
    this.#calls.delete(id);
    if (update.status === "failed") return null;
    const pictures = picturesIn(update.rawOutput, update.content);
    const read = call.read && call.path !== null && isPictureName(call.path) ? call.path : null;
    return read !== null || pictures.length ? { path: read, pictures } : null;
  }
}

export async function readPicture(path: string): Promise<Picture | null> {
  const handle = await fs.open(resolve(path), "r").catch(() => null);
  if (!handle) return null;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_PICTURE) return null;
    const { bytesRead, buffer } = await handle.read(Buffer.alloc(stat.size), 0, stat.size, 0);
    const data = buffer.subarray(0, bytesRead);
    const type = pictureType(data);
    return type && { type, data };
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => {});
  }
}

function isInside(root: string, path: string): boolean {
  const inside = relative(root, path);
  return inside !== "" && inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside);
}

/** Reads a picture, but only from inside `root` once every link on the way is followed. */
export async function readPictureInside(root: string, path: string): Promise<Picture | null> {
  try {
    const top = await fs.realpath(root);
    const asked = isAbsolute(path) ? resolve(path) : join(top, path);
    // Before touching it: just looking for a network path would sign in to the computer it names.
    if (!isInside(resolve(root), asked) && !isInside(top, asked)) return null;
    const real = await fs.realpath(asked);
    if (!isInside(top, real)) return null;
    return await readPicture(real);
  } catch {
    return null;
  }
}

/** The same name, with the ending that fits what the picture really is. */
export function pictureName(path: string, type: PictureType): string {
  const name = path.split(/[\\/]+/).at(-1)!.replace(/[<>:"|?*\p{Cc}]/gu, "").trim();
  const ending = extname(name);
  const stem = (ending ? name.slice(0, -ending.length) : name).replace(/^\.+/, "").slice(0, 100).trim() || "picture";
  const fits = type === "image/jpeg" ? /^\.(?:jpe?g|jfif)$/i.test(ending) : ending.toLowerCase() === extensionOf(type);
  return stem + (fits ? ending : extensionOf(type));
}

/** Where a picture's bytes travel to the friend's connector, which takes them out again. */
export const PICTURE_META = "tokenshare/picture";
