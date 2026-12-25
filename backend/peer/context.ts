// What talking to other computers needs from the rest of the backend.
import type { Log } from "../log";
import type { Network } from "../net/channel";
import type { Store } from "../store";
import { serial } from "../util";

export interface PeerContext {
  store: Store;
  network: Network;
  log: Log;
  /** The clock in milliseconds, for tests. */
  now?: () => number;
  /** Puts squad pools in T3 Code and saves what it changes. Run whenever squads may have changed. */
  connectPools?: () => Promise<void>;
}

export const clock = (context: PeerContext) => context.now?.() ?? Date.now();

export async function trySave(context: PeerContext): Promise<void> {
  await context.store.save().catch((error) => context.log.warn("Couldn't save what a friend's computer sent", error));
}

const poolQueues = new WeakMap<Store, ReturnType<typeof serial>>();

/** One at a time: two runs would rewrite T3 Code's settings over each other. */
export function connectPools(context: PeerContext): Promise<void> {
  let queue = poolQueues.get(context.store);
  if (!queue) poolQueues.set(context.store, (queue = serial()));
  return queue(async () => {
    await context.connectPools?.();
  }).catch((error) => context.log.warn("Couldn't add a squad pool to T3 Code yet", error));
}
