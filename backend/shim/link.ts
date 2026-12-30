// The connector's side of sending a project straight to a friend's computer: ask what they have, send
// the rest in chunks no faster than they take them in, and collect what comes back.
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chunksOf, PackInbox, type PackFile, type ProjectLink } from "../git/pack";
import { SyncError } from "../git/run";
import { redact } from "../redact";
import { errorText, serial } from "../util";
import type { BorrowerFrame, LenderFrame } from "../wire";

/** How much may be on its way at once. */
const WINDOW = 8 * 1024 * 1024;
const ANSWER_MS = 60_000;
const STALLED_MS = 120_000;
/** Unpacking a big project takes a while after the last byte. */
const UNPACK_MS = 30 * 60_000;

export class DirectLink implements ProjectLink {
  readonly #queue = serial();
  readonly #inbox = new PackInbox(() => fs.mkdtemp(join(tmpdir(), "tokenshare-pack-")));
  #receiving: Promise<unknown> = Promise.resolve();
  #problem: unknown = null;
  #id = 0;
  #waiting: { on: "have" | "ack" | "done"; resolve: (value: string[]) => void; reject: (error: Error) => void; clear: () => void } | null = null;
  #acked = 0;
  #finished: { error: string | null } | null = null;
  #closed = false;
  /** How far the pack being sent has got. */
  progress: { sent: number; total: number } | null = null;

  constructor(private readonly tell: (frame: BorrowerFrame) => Promise<void>) {}

  /** Takes the frames that are about sending projects. False for any other. */
  handle(frame: LenderFrame): boolean {
    if (frame.type === "projectHave") {
      if (frame.id === this.#id) this.#answer("have", frame.oids);
    } else if (frame.type === "packAck") {
      if (frame.id === this.#id) {
        this.#acked = Math.max(this.#acked, frame.got);
        this.#answer("ack");
      }
    } else if (frame.type === "packDone") {
      if (frame.id === this.#id) {
        this.#finished = { error: frame.error };
        this.#answer("ack");
        this.#answer("done");
      }
    } else if (frame.type === "pack") {
      if (this.#closed) return true;
      this.#receiving = this.#receiving.then(() =>
        this.#inbox.add(frame.total, Buffer.from(frame.data, "base64")).then(
          ({ file }) => (file ? this.#inbox.keep(file) : undefined),
          (error: unknown) => {
            this.#problem ??= error;
          },
        ),
      );
    } else return false;
    return true;
  }

  #answer(on: "have" | "ack" | "done", value: string[] = []): void {
    if (this.#waiting?.on !== on) return;
    const { resolve } = this.#waiting;
    this.#waiting = null;
    resolve(value);
  }

  #cancelWait(): void {
    const waiting = this.#waiting;
    if (!waiting) return;
    this.#waiting = null;
    waiting.clear();
  }

  #wait(on: "have" | "ack" | "done", ms: number): Promise<string[]> {
    this.#cancelWait();
    return new Promise<string[]>((resolve, reject) => {
      if (this.#closed) return reject(new SyncError("this session has ended"));
      const timer = setTimeout(() => {
        this.#waiting = null;
        reject(new SyncError("your friend's computer stopped answering while your project was being sent. Send your message again"));
      }, ms);
      timer.unref?.();
      const settle = <T>(done: (value: T) => void) => (value: T) => {
        clearTimeout(timer);
        done(value);
      };
      this.#waiting = { on, resolve: settle(resolve), reject: settle(reject), clear: () => clearTimeout(timer) };
    });
  }

  exchange<T>(task: () => Promise<T>): Promise<T> {
    return this.#queue(task);
  }

  async ask(project: string, sha256: boolean): Promise<string[]> {
    this.#id++;
    this.#acked = 0;
    this.#finished = null;
    const answer = this.#wait("have", ANSWER_MS);
    answer.catch(() => {});
    try {
      await this.tell({ type: "projectAsk", id: this.#id, project, sha256 });
    } catch (error) {
      this.#cancelWait();
      throw error;
    }
    return answer;
  }

  async send(file: string, total: number): Promise<void> {
    const id = this.#id;
    let sent = 0;
    this.progress = { sent, total };
    const check = () => {
      if (this.#closed) throw new SyncError("this session has ended");
      if (this.#finished?.error) throw new SyncError(redact(this.#finished.error));
    };
    try {
      for await (const chunk of chunksOf(file)) {
        while (!this.#finished && sent + chunk.length - this.#acked > WINDOW) await this.#wait("ack", STALLED_MS);
        check();
        await this.tell({ type: "pack", id, total, data: chunk.toString("base64") });
        sent += chunk.length;
        this.progress = { sent: this.#acked, total };
      }
      if (!this.#finished) await this.#wait("done", UNPACK_MS);
      check();
    } finally {
      this.progress = null;
    }
  }

  async arrived(): Promise<PackFile | null> {
    await this.#receiving;
    const file = await this.#inbox.collect();
    const problem = this.#problem;
    this.#problem = null;
    if (problem) {
      await file?.remove();
      throw problem instanceof SyncError ? problem : new SyncError(`the changes couldn't be saved on this computer (${redact(errorText(problem))})`, true, problem);
    }
    return file;
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#waiting?.reject(new SyncError("this session has ended"));
    this.#waiting = null;
    await this.#receiving;
    await this.#inbox.drop();
    await (await this.#inbox.collect())?.remove();
  }
}
