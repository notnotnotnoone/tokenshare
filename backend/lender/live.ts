// The turns friends are running on this computer right now, and the way to stop one.
import type { RunningTurn } from "../../src/types";
import type { Chats } from "../chats/store";

export interface LiveTurn extends Pick<RunningTurn, "id" | "at" | "who" | "name" | "grantId" | "tool" | "project"> {
  providerId: string;
  /** False when it had already ended. */
  stop(): boolean;
}

interface Entry extends LiveTurn {
  usd: number;
  stopping: boolean;
  /** How its last steps went. Only filled in for friends who share their chats. */
  failedInARow: number;
}

export class LiveTurns {
  readonly #turns = new Map<string, Entry>();

  /** Returns what takes it off the list again. */
  add(turn: LiveTurn): () => void {
    this.#turns.set(turn.id, { ...turn, usd: 0, stopping: false, failedInARow: 0 });
    return () => this.#turns.delete(turn.id);
  }

  progress(id: string, usd: number): void {
    const turn = this.#turns.get(id);
    if (turn) turn.usd = Math.max(turn.usd, usd);
  }

  step(id: string, failed: boolean): void {
    const turn = this.#turns.get(id);
    if (turn) turn.failedInARow = failed ? turn.failedInARow + 1 : 0;
  }

  /** False when it isn't running any more. */
  stop(id: string): boolean {
    const turn = this.#turns.get(id);
    if (!turn) return false;
    turn.stopping = turn.stopping || turn.stop();
    return turn.stopping;
  }

  entries(): Readonly<Entry>[] {
    return [...this.#turns.values()];
  }

  list(chats?: Chats): Omit<RunningTurn, "warnings">[] {
    return this.entries().map(({ id, at, who, name, grantId, tool, project, usd, stopping }) => {
      const chat = chats?.withTurn(id) ?? null;
      return { id, at, who, name, grantId, tool, project, usd, stopping, chatId: chat?.id ?? null, now: chat?.running?.now ?? null };
    });
  }
}
