// Keeps friends' chats on this computer in <dataDir>/chats, one folder each, apart from the saved state
// and the history so that none of them can damage another.
//
// Only what a friend agreed to share gets here, and only while they still agree: `hear` takes in their
// choice, `begin` refuses without it, and turning it off deletes what was kept. Nothing in a chat is kept
// longer than KEEP_DAYS, and none of it may reach the log, not even a title.
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { ChatItem, ChatPage, ChatPicture, ChatSummary, TurnReason, Who } from "../../src/types";
import { extensionOf, PICTURE_TYPES, type Picture, type PictureType } from "../acp/pictures";
import { silentLog, type Log } from "../log";
import { randomHex, serial, writeAtomic } from "../util";
import { cleaner } from "./clean";
import { ChatTurn, type TurnBook } from "./turn";

/** How long anything said in a chat is kept. */
export const KEEP_DAYS = 30;
const DAY_MS = 24 * 60 * 60_000;
const SAVE_EVERY_MS = 5_000;
const TIDY_EVERY_MS = 60 * 60_000;
/** A chat nobody is running or looking at is read from disk again when it is needed. */
const FORGET_AFTER_MS = 5 * 60_000;
/** One friend can't fill the disk. Past this a chat stops growing, and past the total the oldest go. */
const MAX_CHAT = 100 * 1024 * 1024;
const MAX_TOTAL = 1024 * 1024 * 1024;

const text = z.string();
const amount = z.number().nonnegative();
const pictures = z
  .array(z.object({ id: z.string().regex(/^[0-9a-f]{16}$/), type: z.enum(PICTURE_TYPES as [PictureType, ...PictureType[]]) }))
  .default(() => []);
const base = { id: text, at: z.number(), rev: z.number().default(0) };
const chatItem = z.discriminatedUnion("kind", [
  z.object({ ...base, kind: z.literal("asked"), text, files: z.array(text), pictures }),
  z.object({ ...base, kind: z.literal("said"), text }),
  z.object({
    ...base,
    kind: z.literal("step"),
    what: z.enum(["read", "edit", "delete", "move", "search", "execute", "think", "fetch", "other"]).catch("other"),
    title: text,
    command: text.nullable(),
    output: text,
    diffs: z.array(z.object({ path: text, before: text.nullable(), after: text })),
    pictures,
    status: z.enum(["running", "done", "failed"]),
    ms: amount.nullable(),
  }),
  z.object({
    ...base,
    kind: z.literal("todo"),
    entries: z.array(z.object({ text, status: z.enum(["pending", "in_progress", "completed"]) })),
  }),
  z.object({
    ...base,
    kind: z.literal("ended"),
    end: z.enum(["running", "done", "stopped", "failed", "unknown"]).catch("unknown"),
    why: text.nullable().transform((why) => why as TurnReason | null),
    usd: amount,
    ms: amount,
  }),
]);

const aboutChat = z.object({
  id: z.string().regex(/^[0-9a-f]{16}$/),
  who: text,
  /** The tool's own id for it, so a chat that is opened again goes on in the same place. */
  thread: text,
  name: text,
  tool: text,
  project: text.nullable(),
  model: text.nullable(),
  title: text,
  startedAt: z.number(),
  updatedAt: z.number(),
  turns: amount,
  usd: amount,
  bytes: amount.default(0),
});

interface Chat {
  about: z.infer<typeof aboutChat>;
  running: Map<string, NonNullable<ChatSummary["running"]>>;
  /** Null while it is only on disk. */
  open: { epoch: string; rev: number; items: Map<string, ChatItem> } | null;
  loading: Promise<void> | null;
  unsaved: Set<ChatItem>;
  aboutChanged: boolean;
  usedAt: number;
  /** Too much of it is worth keeping to go on. */
  full: boolean;
  /** Deleted. Whatever still holds on to it must not bring it back. */
  gone: boolean;
}

const newChat = (about: Chat["about"], open: Chat["open"]): Chat => ({
  about,
  running: new Map(),
  open,
  loading: null,
  unsaved: new Set(),
  aboutChanged: open !== null,
  usedAt: 0,
  full: false,
  gone: false,
});

export interface ChatStart {
  who: Who;
  thread: string;
  name: string;
  tool: string;
  project: string | null;
  model: string | null;
  turnId: string;
  /** The folders the project is in, on this computer and theirs. */
  roots: (string | null | undefined)[];
  /** The message's parts, as their computer sent them. */
  prompt: unknown;
}

export interface ChatsOptions {
  log?: Log;
  now?: () => number;
  /** Tests turn off the timers and call `save` and `tidy` themselves. */
  background?: boolean;
  /** For tests. */
  maxChatBytes?: number;
}

function titleOf(chat: Chat): string {
  const first = [...(chat.open?.items.values() ?? [])].find((item) => item.kind === "asked");
  if (first?.kind !== "asked") return "Untitled chat";
  const line = first.text.split("\n").find((one) => one.trim())?.trim() ?? "";
  if (!line) return first.pictures.length ? "A picture" : "Untitled chat";
  return line.length > 120 ? `${line.slice(0, 119).trimEnd()}…` : line;
}

export class Chats {
  readonly #dir: string;
  readonly #log: Log;
  readonly #now: () => number;
  readonly #maxChat: number;
  readonly #chats = new Map<string, Chat>();
  /** What each friend last said about sharing, since this started. */
  readonly #choices = new Map<Who, { share: boolean; at: number }>();
  readonly #queue = serial();
  readonly #timers: NodeJS.Timeout[] = [];
  #failing = false;

  private constructor(dataDir: string, options: ChatsOptions) {
    this.#dir = join(dataDir, "chats");
    this.#log = options.log ?? silentLog;
    this.#now = options.now ?? Date.now;
    this.#maxChat = options.maxChatBytes ?? MAX_CHAT;
  }

  /** Never fails: a chat that can't be read is left out, and sharing goes on. */
  static async open(dataDir: string, options: ChatsOptions = {}): Promise<Chats> {
    const chats = new Chats(dataDir, options);
    await chats.#load().catch(() => chats.#log.error("Couldn't read friends' chats"));
    await chats.tidy();
    if (options.background ?? true) {
      const every = (ms: number, work: () => Promise<void>) => {
        const timer = setInterval(() => void work(), ms);
        timer.unref?.();
        chats.#timers.push(timer);
      };
      every(SAVE_EVERY_MS, () => chats.save().catch((error) => chats.#log.warn("Couldn't save friends' chats", error)));
      every(TIDY_EVERY_MS, () => chats.tidy().catch((error) => chats.#log.warn("Couldn't tidy friends' chats", error)));
    }
    return chats;
  }

  async #load(): Promise<void> {
    const names = await fs.readdir(this.#dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [] as string[];
      throw error;
    });
    let unreadable = 0;
    for (const name of names.filter((one) => /^[0-9a-f]{16}$/.test(one))) {
      const folder = join(this.#dir, name);
      try {
        const about = aboutChat.parse(JSON.parse(await fs.readFile(join(folder, "about.json"), "utf8")));
        if (about.id !== name) throw new Error("another chat's");
        this.#chats.set(name, newChat(about, null));
      } catch {
        unreadable++;
        // It can't be shown, but it still must not outlive the others. Skip transient stat errors.
        const stat = await fs.stat(folder).catch(() => null);
        if (stat && this.#now() - stat.mtimeMs > KEEP_DAYS * DAY_MS) await fs.rm(folder, { recursive: true, force: true }).catch(() => {});
      }
    }
    if (unreadable) this.#log.warn(`${unreadable} of friends' chats couldn't be read and were left out`);
  }

  /* Whether anything may be kept */

  /** Takes in what a friend's computer said about sharing. An older word than the last one is ignored. */
  async hear(who: Who, { share, at }: { share: boolean; at: number }): Promise<void> {
    const known = this.#choices.get(who);
    if (known && at < known.at) return;
    this.#choices.set(who, { share, at });
    if (!share) await this.forget(who);
  }

  allows(who: Who): boolean {
    return this.#choices.get(who)?.share === true;
  }

  /** Deletes everything kept from one friend. */
  async forget(who: Who): Promise<void> {
    await Promise.all([...this.#chats.values()].filter((chat) => chat.about.who === who).map((chat) => this.#remove(chat)));
  }

  async #remove(chat: Chat): Promise<void> {
    // At once, so nothing shows it while the files go.
    chat.gone = true;
    chat.running.clear();
    chat.open = null;
    chat.unsaved.clear();
    this.#chats.delete(chat.about.id);
    await this.#queue(() => fs.rm(this.#folder(chat), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })).catch(() =>
      this.#log.warn("Couldn't delete a friend's chat"),
    );
  }

  /* Writing one down */

  /** Starts a turn, in the chat it belongs to. Null when this friend doesn't share theirs. */
  async begin({ who, thread, name, tool, project, model, turnId, roots, prompt }: ChatStart): Promise<ChatTurn | null> {
    if (!this.allows(who)) return null;
    const now = this.#now();
    let chat = [...this.#chats.values()].find((one) => one.about.who === who && one.about.thread === thread);
    if (chat) {
      await this.#ready(chat);
      // They may have changed their mind meanwhile.
      if (chat.gone || !this.allows(who)) return null;
    } else {
      const about = { id: randomHex(8), who, thread, name, tool, project, model, title: "", startedAt: now, updatedAt: now, turns: 0, usd: 0, bytes: 0 };
      chat = newChat(about, { epoch: randomHex(4), rev: 0, items: new Map() });
      chat.usedAt = now;
      this.#chats.set(about.id, chat);
    }
    Object.assign(chat.about, { name, tool, project, model, updatedAt: now, turns: chat.about.turns + 1 });
    chat.running.set(turnId, { turnId, at: now, usd: 0, now: "Starting" });
    const turn = new ChatTurn(this.#book(chat, turnId), cleaner(roots), prompt);
    chat.about.title ||= titleOf(chat);
    return turn;
  }

  #book(chat: Chat, turnId: string): TurnBook {
    const stopped = () => chat.gone || !this.allows(chat.about.who);
    const full = () => chat.full || chat.about.bytes > this.#maxChat;
    return {
      now: this.#now,
      add: (fresh, last) => {
        if (stopped() || !chat.open || (full() && !last)) return null;
        const item = { ...fresh, id: randomHex(6), at: this.#now(), rev: 0 } as ChatItem;
        chat.open.items.set(item.id, item);
        this.#changed(chat, item);
        return item;
      },
      changed: (item) => {
        // A step that keeps growing counts too. How a turn ended always fits.
        if (!stopped() && !(chat.full && item.kind !== "ended")) this.#changed(chat, item);
      },
      keep: (picture) => (stopped() || full() ? null : this.#keepPicture(chat, picture)),
      progress: (doing, usd) => {
        const entry = chat.running.get(turnId);
        if (stopped() || !entry) return;
        if (doing !== null) entry.now = doing;
        if (usd !== undefined) entry.usd = usd;
      },
      end: (usd) => {
        chat.running.delete(turnId);
        if (stopped()) return;
        chat.about.usd += usd;
        chat.about.updatedAt = this.#now();
        chat.aboutChanged = true;
      },
    };
  }

  #changed(chat: Chat, item: ChatItem): void {
    if (!chat.open) return;
    item.rev = ++chat.open.rev;
    chat.unsaved.add(item);
    chat.usedAt = chat.about.updatedAt = this.#now();
  }

  #keepPicture(chat: Chat, { type, data }: Picture): ChatPicture {
    const id = randomHex(8);
    chat.about.bytes += data.length;
    void this.#queue(async () => {
      if (chat.gone) return;
      const folder = join(this.#folder(chat), "pictures");
      await fs.mkdir(folder, { recursive: true, mode: 0o700 });
      await fs.writeFile(join(folder, id + extensionOf(type)), data, { mode: 0o600 });
    }).catch(() => this.#log.warn("Couldn't keep a picture from a friend's chat"));
    return { id, type };
  }

  /* Files */

  #folder(chat: Chat): string {
    return join(this.#dir, chat.about.id);
  }

  /** Reads a chat's items from disk, if they aren't here. */
  async #ready(chat: Chat): Promise<void> {
    chat.usedAt = this.#now();
    if (chat.open) return;
    chat.loading ??= this.#queue(() => this.#readItems(chat)).finally(() => (chat.loading = null));
    await chat.loading;
  }

  async #readItems(chat: Chat): Promise<void> {
    if (chat.gone || chat.open) return;
    const raw = await fs.readFile(join(this.#folder(chat), "chat.jsonl"), "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    const items = new Map<string, ChatItem>();
    let damaged = 0;
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        // The last line about something counts, in the place of the first.
        const item = chatItem.parse(JSON.parse(line)) as ChatItem;
        items.set(item.id, item);
      } catch {
        damaged++;
      }
    }
    if (damaged) this.#log.warn(`${damaged} lines of a friend's chat couldn't be read and were left out`);
    let rev = 0;
    for (const item of items.values()) {
      item.rev = ++rev;
      if (item.kind === "step" && item.status === "running") item.status = "failed";
    }
    const last = [...items.values()].at(-1);
    // Nothing is running that was only just read, so it was cut off by this computer.
    if (last && last.kind !== "ended") {
      const cutId = `cut-${randomHex(4)}`;
      items.set(cutId, { id: cutId, at: last.at, rev: ++rev, kind: "ended", end: "failed", why: "appClosed", usd: 0, ms: 0 });
    }
    // Deleted while it was being read.
    if (!chat.gone) chat.open = { epoch: randomHex(4), rev, items };
  }

  /** Writes what is new. Whatever can't be written is tried again next time. */
  save(): Promise<void> {
    return this.#queue(async () => {
      const now = this.#now();
      for (const chat of [...this.#chats.values()]) {
        await this.#saveOne(chat);
        if (!chat.running.size && !chat.unsaved.size && now - chat.usedAt > FORGET_AFTER_MS) chat.open = null;
      }
    });
  }

  async #saveOne(chat: Chat): Promise<void> {
    if (chat.gone || (!chat.unsaved.size && !chat.aboutChanged)) return;
    const items = [...chat.unsaved];
    chat.unsaved.clear();
    chat.aboutChanged = false;
    let appended = false;
    try {
      await fs.mkdir(this.#folder(chat), { recursive: true, mode: 0o700 });
      if (items.length) {
        // Starts on a new line, in case the one before was cut off.
        const lines = `\n${items.map((item) => JSON.stringify(item)).join("\n")}\n`;
        const size = Buffer.byteLength(lines);
        if (!chat.full && chat.open && chat.about.bytes + size > this.#maxChat) {
          // Most of it can be older versions of the same few items, which don't need keeping.
          const before = chat.about.bytes;
          const rewritten = await this.#rewrite(chat, chat.open.items);
          chat.about.bytes = Math.max(0, chat.about.bytes + rewritten - before);
          // Rewriting a big one over and over would keep the disk busy, so then it stops here.
          chat.full = chat.about.bytes > this.#maxChat / 2;
        } else {
          await fs.appendFile(join(this.#folder(chat), "chat.jsonl"), lines, { mode: 0o600 });
          chat.about.bytes += size;
        }
        appended = true;
      }
      if (chat.gone) return;
      await writeAtomic(join(this.#folder(chat), "about.json"), JSON.stringify(chat.about));
      this.#failing = false;
    } catch {
      if (chat.gone) return;
      if (!appended) {
        const ordered = [...new Set([...items, ...chat.unsaved])].sort((a, b) => a.rev - b.rev);
        chat.unsaved.clear();
        for (const item of ordered) chat.unsaved.add(item);
      }
      chat.aboutChanged = true;
      if (!this.#failing) this.#log.warn("Couldn't save friends' chats");
      this.#failing = true;
    }
  }

  /** Drops what is older than it may be, and the oldest chats if there is too much. */
  async tidy(): Promise<void> {
    const cutoff = this.#now() - KEEP_DAYS * DAY_MS;
    const idle = () => [...this.#chats.values()].filter((chat) => !chat.running.size);
    for (const chat of idle()) {
      if (chat.running.size || chat.gone) continue;
      if (chat.about.updatedAt < cutoff) await this.#remove(chat);
      else if (chat.about.startedAt < cutoff) await this.#trim(chat, cutoff);
    }
    let total = [...this.#chats.values()].reduce((sum, chat) => sum + chat.about.bytes, 0);
    for (const chat of idle().sort((a, b) => a.about.updatedAt - b.about.updatedAt)) {
      if (total <= MAX_TOTAL) break;
      if (chat.running.size || chat.gone) continue;
      total -= chat.about.bytes;
      await this.#remove(chat);
    }
  }

  /** Takes the old part out of a chat that is still being used. */
  async #trim(chat: Chat, cutoff: number): Promise<void> {
    await this.save();
    try {
      await this.#ready(chat);
    } catch {
      this.#log.warn("Couldn't read a friend's chat to trim it");
      return;
    }
    if (!chat.open || chat.running.size || chat.gone) return;
    const kept = [...chat.open.items.values()].filter((item) => item.at >= cutoff);
    if (!kept.length) return this.#remove(chat);
    await this.#queue(async () => {
      if (!chat.open || chat.running.size || chat.gone) return;
      const keptNow = [...chat.open.items.values()].filter((item) => item.at >= cutoff);
      if (!keptNow.length) return;
      const nextItems = new Map(keptNow.map((item) => [item.id, item]));
      const nextEpoch = randomHex(4);
      const firstAsked = keptNow.find((item) => item.kind === "asked");
      const firstLine = firstAsked?.kind === "asked" ? firstAsked.text.split("\n").find((one) => one.trim())?.trim() ?? "" : "";
      const nextTitle = firstAsked?.kind === "asked"
        ? firstLine
          ? firstLine.length > 120
            ? `${firstLine.slice(0, 119).trimEnd()}…`
            : firstLine
          : firstAsked.pictures.length
            ? "A picture"
            : "Untitled chat"
        : "Untitled chat";
      const nextAbout = {
        ...chat.about,
        startedAt: keptNow[0].at,
        title: nextTitle,
        turns: keptNow.filter((item) => item.kind === "ended").length,
      };
      const beforeBytes = chat.about.bytes;
      const rewrittenBytes = await this.#rewrite(chat, nextItems);
      const nextBytes = Math.max(0, chat.about.bytes + rewrittenBytes - beforeBytes);
      nextAbout.bytes = nextBytes;
      await writeAtomic(join(this.#folder(chat), "about.json"), JSON.stringify(nextAbout));
      chat.open.items = nextItems;
      chat.open.epoch = nextEpoch;
      chat.about = nextAbout;
      chat.full = false;
    }).catch(() => this.#log.warn("Couldn't take the old part out of a friend's chat"));
  }

  /** Writes a chat's file again with only what `items` has now, and drops pictures none of them show. */
  async #rewrite(chat: Chat, items: ReadonlyMap<string, ChatItem>): Promise<number> {
    const all = [...items.values()];
    const lines = `${all.map((item) => JSON.stringify(item)).join("\n")}\n`;
    const known = new Set(all.flatMap((item) => ("pictures" in item ? item.pictures : [])).map((one) => one.id + extensionOf(one.type as PictureType)));
    await writeAtomic(join(this.#folder(chat), "chat.jsonl"), lines);
    const folder = join(this.#folder(chat), "pictures");
    let bytes = Buffer.byteLength(lines);
    for (const name of await fs.readdir(folder).catch(() => [] as string[])) {
      if (known.has(name)) {
        const stat = await fs.stat(join(folder, name)).catch(() => null);
        if (stat) bytes += stat.size;
      } else {
        await fs.rm(join(folder, name), { force: true }).catch(() => {});
      }
    }
    return bytes;
  }

  /* Looking at them */

  #summary({ about, running }: Chat): ChatSummary {
    const { thread: _thread, bytes: _bytes, ...rest } = about;
    const live = [...running.values()];
    const usd = live.reduce((sum, one) => sum + one.usd, 0);
    const latest = live.at(-1) ?? null;
    return { ...rest, usd: about.usd + usd, running: latest && { ...latest } };
  }

  /** Running ones first, then the newest. */
  list(): ChatSummary[] {
    return [...this.#chats.values()]
      .map((chat) => this.#summary(chat))
      .sort((a, b) => Number(!!b.running) - Number(!!a.running) || b.updatedAt - a.updatedAt);
  }

  /** The chat a running turn is in. */
  withTurn(turnId: string): ChatSummary | null {
    const chat = [...this.#chats.values()].find((one) => one.running.has(turnId));
    return chat ? this.#summary(chat) : null;
  }

  /** A chat, or only what changed since `rev` when `epoch` is still the same. */
  async read(id: string, epoch: string | null, since: number): Promise<ChatPage> {
    const chat = this.#chats.get(id);
    if (chat) await this.#ready(chat);
    if (!chat?.open || chat.gone) throw new Error("That chat isn't here any more.");
    const { open } = chat;
    const from = epoch === open.epoch ? since : 0;
    const items = structuredClone([...open.items.values()].filter((item) => item.rev > from));
    return { chat: this.#summary(chat), epoch: open.epoch, rev: open.rev, items };
  }

  async picture(id: string, picture: string): Promise<{ type: string; data: string }> {
    const chat = this.#chats.get(id);
    if (chat) await this.#ready(chat);
    const all = [...(chat?.open?.items.values() ?? [])].flatMap((item) => ("pictures" in item ? item.pictures : []));
    const known = all.find((one) => one.id === picture);
    if (!chat || !known) throw new Error("That picture isn't here any more.");
    const path = join(this.#folder(chat), "pictures", known.id + extensionOf(known.type as PictureType));
    // In line behind the write, for one that was only just taken.
    const data = await this.#queue(() => fs.readFile(path)).catch(() => null);
    if (!data) throw new Error("That picture couldn't be read.");
    return { type: known.type, data: data.toString("base64") };
  }

  async close(): Promise<void> {
    for (const timer of this.#timers.splice(0)) clearInterval(timer);
    await this.save();
  }
}
