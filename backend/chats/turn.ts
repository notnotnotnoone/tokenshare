// Writes down one turn of a friend's chat from the ACP messages that pass through this computer.
import type { ChatDiff, ChatItem, ChatPicture, StepKind, TurnEnd, TurnReason } from "../../src/types";
import { picturesIn, type Picture } from "../acp/pictures";
import { middleOut, type Clean } from "./clean";

type Json = Record<string, unknown>;
type Step = Extract<ChatItem, { kind: "step" }>;
type Said = Extract<ChatItem, { kind: "said" }>;
type Todo = Extract<ChatItem, { kind: "todo" }>;
/** An item before the chat gives it its place. */
export type Fresh = ChatItem extends infer One ? (One extends ChatItem ? Omit<One, "id" | "at" | "rev"> : never) : never;

const MAX_TEXT = 200_000;
const MAX_TITLE = 300;
const MAX_COMMAND = 20_000;
const MAX_OUTPUT = 40_000;
const MAX_DIFF = 100_000;
const MAX_DIFFS = 40;

/** What a turn needs from the chat it is part of. */
export interface TurnBook {
  now(): number;
  /** Null once nothing more of this chat may be kept. `last` is for the end of a turn, which always fits. */
  add(item: Fresh, last?: boolean): ChatItem | null;
  changed(item: ChatItem): void;
  keep(picture: Picture): ChatPicture | null;
  /** What it is doing now, and what it has cost so far. */
  progress(now: string | null, usd?: number): void;
  end(usd: number): void;
}

const objectOf = (value: unknown): Json | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : null;
const listOf = (value: unknown): Json[] =>
  Array.isArray(value) ? value.slice(0, 500).map(objectOf).filter((one): one is Json => one !== null) : [];
const textOf = (value: unknown) => (typeof value === "string" ? value : "");

const DOING: Record<StepKind, string> = {
  read: "Reading",
  edit: "Editing",
  delete: "Deleting",
  move: "Moving",
  search: "Searching",
  execute: "Running",
  think: "Working on",
  fetch: "Looking up",
  other: "Using",
};
const kindOf = (kind: string): StepKind => (Object.hasOwn(DOING, kind) ? (kind as StepKind) : "other");

const unfence = (text: string) => /^\s*(`{3,})[^\n]*\n([\s\S]*?)\n?\1\s*$/.exec(text)?.[2] ?? text;
const oneLine = (text: string, max: number) => {
  const line = text.split("\n").find((one) => one.trim())?.trim() ?? "";
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
};

function decode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

export class ChatTurn {
  readonly #book: TurnBook;
  readonly #clean: Clean;
  readonly #startedAt: number;
  readonly #steps = new Map<string, { item: Step; at: number; where: string }>();
  /** The message being written. Whole lines are cleaned once, and only the last one again with each new piece. */
  #said: { item: Said; lines: string; rest: string } | null = null;
  #todo: Todo | null = null;
  #over = false;

  constructor(book: TurnBook, clean: Clean, prompt: unknown) {
    this.#book = book;
    this.#clean = clean;
    this.#startedAt = book.now();
    const parts = listOf(prompt);
    const text = parts.filter((part) => part.type === "text").map((part) => textOf(part.text)).join("\n").trim();
    const files = parts
      .filter((part) => part.type === "resource_link" || part.type === "resource")
      .map((part) => textOf(part.name) || textOf(part.uri) || textOf(objectOf(part.resource)?.uri))
      .map((name) => clean(decode(name.replace(/^file:\/\/\/(?=[a-z]:)|^file:\/\//i, "")), MAX_TITLE))
      .filter(Boolean)
      .slice(0, 50);
    book.add({ kind: "asked", text: clean(text, MAX_TEXT), files, pictures: this.#keep(picturesIn(parts)) });
    book.progress("Starting");
  }

  #keep(pictures: Picture[]): ChatPicture[] {
    return pictures.map((one) => this.#book.keep(one)).filter((one): one is ChatPicture => one !== null);
  }

  /** `seen` holds the pictures of a step that just finished, wherever they came from. */
  observe(message: unknown, seen: Picture[] = []): void {
    if (this.#over) return;
    const update = objectOf(objectOf(objectOf(message)?.params)?.update);
    switch (update?.sessionUpdate) {
      case "agent_message_chunk":
        return this.#say(textOf(objectOf(update.content)?.text));
      case "agent_thought_chunk":
        this.#said = null;
        return this.#book.progress(this.#doing() ?? "Thinking");
      case "tool_call":
      case "tool_call_update":
        return this.#step(update, seen);
      case "plan":
        return this.#plan(update);
    }
  }

  usd(usd: number): void {
    if (!this.#over) this.#book.progress(null, usd);
  }

  #say(text: string): void {
    if (!text) return;
    this.#book.progress(this.#doing() ?? "Writing");
    if (!this.#said) {
      if (!text.trim()) return;
      const item = this.#book.add({ kind: "said", text: "" }) as Said | null;
      if (!item) return;
      this.#said = { item, lines: "", rest: "" };
      text = text.replace(/^\n+/, "");
    }
    const said = this.#said;
    if (said.lines.length > MAX_TEXT) return;
    said.rest += text;
    const line = said.rest.lastIndexOf("\n") + 1;
    said.lines += this.#clean(said.rest.slice(0, line), MAX_TEXT);
    said.rest = said.rest.slice(line);
    if (said.lines.length > MAX_TEXT) said.item.text = `${said.lines.slice(0, MAX_TEXT)}\n(cut off here)`;
    else said.item.text = said.lines + this.#clean(said.rest, MAX_TEXT);
    this.#book.changed(said.item);
  }

  #step(update: Json, seen: Picture[]): void {
    const id = textOf(update.toolCallId);
    if (!id) return;
    let step = this.#steps.get(id);
    if (!step) {
      // An update alone can be the late output of a step from an earlier turn.
      if (update.sessionUpdate !== "tool_call") return;
      this.#said = null;
      const item = this.#book.add({ kind: "step", what: "other", title: "", command: null, output: "", diffs: [], pictures: [], status: "running", ms: null }) as Step | null;
      if (!item) return;
      this.#steps.set(id, (step = { item, at: this.#book.now(), where: "" }));
    }
    const { item } = step;
    if (typeof update.kind === "string") item.what = kindOf(update.kind);
    const input = objectOf(update.rawInput);
    const command = Array.isArray(input?.command) ? input.command.map(String).join(" ") : textOf(input?.command);
    if (command && (item.what === "execute" || item.what === "other")) item.command = this.#clean(command, MAX_COMMAND);
    const title = item.what === "execute" ? textOf(input?.description) : textOf(update.title);
    if (title) item.title = this.#clean(title.replace(/^`([^`]*)`$/, "$1"), MAX_TITLE);
    const path = textOf(listOf(update.locations)[0]?.path) || textOf(input?.file_path) || textOf(input?.path);
    if (path) step.where = this.#clean(path, MAX_TITLE);
    const diffs = listOf(update.content)
      .filter((one) => one.type === "diff")
      .slice(0, MAX_DIFFS)
      .map(
        (one): ChatDiff => ({
          path: this.#clean(textOf(one.path), MAX_TITLE),
          before: typeof one.oldText === "string" ? this.#clean(one.oldText, MAX_DIFF) : null,
          after: this.#clean(textOf(one.newText), MAX_DIFF),
        }),
      );
    if (diffs.length) item.diffs = diffs;
    this.#output(item, update);
    if (seen.length) item.pictures = this.#keep(seen);
    if (update.status === "completed" || update.status === "failed") {
      item.status = update.status === "failed" ? "failed" : "done";
      item.ms = Math.max(0, this.#book.now() - step.at);
      // What a file says is in the project already.
      if (item.status === "done" && (item.what === "read" || item.what === "edit")) item.output = "";
    }
    this.#book.changed(item);
    this.#book.progress(this.#doing() ?? "Thinking");
  }

  #stepRaw = new WeakMap<Step, string>();

  #output(item: Step, update: Json): void {
    const meta = objectOf(update._meta);
    const whole = objectOf(meta?.terminal_output)?.data;
    const more = objectOf(meta?.terminal_output_delta)?.data;
    let output = "";
    if (typeof whole === "string") output = whole;
    else if (typeof more === "string") output = (this.#stepRaw.get(item) ?? item.output) + more;
    // Before it has run, what it says is about itself.
    else if (update.status === "completed" || update.status === "failed" || update.status === "in_progress") {
      output = listOf(update.content)
        .filter((one) => one.type === "content" && objectOf(one.content)?.type === "text")
        .map((one) => unfence(textOf(objectOf(one.content)?.text)))
        .join("\n");
      output ||= textOf(update.rawOutput);
    }
    if (output) {
      const cleaned = this.#clean(output, MAX_OUTPUT * 8);
      if (typeof more === "string" || typeof whole === "string") this.#stepRaw.set(item, cleaned);
      item.output = middleOut(cleaned, MAX_OUTPUT);
    }
  }

  #plan(update: Json): void {
    const entries = listOf(update.entries).map((one): Todo["entries"][number] => ({
      text: this.#clean(textOf(one.content), MAX_TITLE),
      status: one.status === "completed" || one.status === "in_progress" ? one.status : "pending",
    }));
    if (this.#todo) {
      this.#todo.entries = entries;
      this.#book.changed(this.#todo);
    } else if (entries.length) {
      this.#said = null;
      this.#todo = this.#book.add({ kind: "todo", entries }) as Todo | null;
    }
  }

  /** The last step still going, in a few words. */
  #doing(): string | null {
    const step = [...this.#steps.values()].filter((one) => one.item.status === "running").at(-1);
    if (!step) return null;
    const { item, where } = step;
    return `${DOING[item.what]} ${oneLine(item.what === "execute" ? (item.command ?? item.title) : where || item.title, 90)}`.trim();
  }

  end(end: TurnEnd, why: TurnReason | null, usd: number): void {
    if (this.#over) return;
    this.#over = true;
    const now = this.#book.now();
    for (const { item, at } of this.#steps.values()) {
      if (item.status !== "running") continue;
      item.status = end === "done" ? "done" : "failed";
      item.ms = Math.max(0, now - at);
      this.#book.changed(item);
    }
    this.#book.add({ kind: "ended", end, why, usd, ms: Math.max(0, now - this.#startedAt) }, true);
    this.#book.end(usd);
  }
}
