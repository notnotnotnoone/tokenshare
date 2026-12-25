// Slows down anyone trying ids and secrets until one fits. Only different wrong pairs count, so a
// friend whose computer keeps asking about one deleted code is never locked out.
const WINDOW_MS = 10 * 60_000;
export const MAX_WRONG_GUESSES = 10;
const MAX_PEERS = 1_000;

export const LOCKED_OUT = "Too many wrong codes from your computer. Try again in a few minutes.";

interface Guesses {
  since: number;
  wrong: Set<string>;
}

const tables = new WeakMap<object, Map<string, Guesses>>();

/** `owner` is what the count belongs to: this computer's store. */
export function isLockedOut(owner: object, peerId: string, now: number): boolean {
  const entry = tables.get(owner)?.get(peerId);
  return !!entry && now - entry.since < WINDOW_MS && entry.wrong.size >= MAX_WRONG_GUESSES;
}

export function countWrongGuess(owner: object, peerId: string, tried: string, now: number): void {
  let table = tables.get(owner);
  if (!table) tables.set(owner, (table = new Map()));
  let entry = table.get(peerId);
  if (!entry || now - entry.since >= WINDOW_MS) {
    table.delete(peerId);
    if (table.size >= MAX_PEERS) table.delete(table.keys().next().value!);
    table.set(peerId, (entry = { since: now, wrong: new Set() }));
  }
  if (entry.wrong.size < MAX_WRONG_GUESSES) entry.wrong.add(tried);
}
