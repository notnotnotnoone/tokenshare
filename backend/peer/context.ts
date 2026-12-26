// What talking to other computers needs from the rest of the backend.
import type { Chats } from "../chats/store";
import type { Notice } from "../host";
import type { Log } from "../log";
import type { Network } from "../net/channel";
import type { Store } from "../store";

export interface PeerContext {
  store: Store;
  network: Network;
  log: Log;
  /** The clock in milliseconds, for tests. */
  now?: () => number;
  /** Keeps T3 Code's entries for people in groups up to date. Run whenever shares may have changed. */
  connectT3?: () => Promise<void>;
  /** Friends' chats kept here, which end when they stop sharing them. */
  chats?: Chats;
  /** Shows a desktop notification, unless they are turned off. */
  notify?: (notice: Notice) => void;
}

export const clock = (context: PeerContext) => context.now?.() ?? Date.now();

export async function trySave(context: PeerContext): Promise<void> {
  await context.store.save().catch((error) => context.log.warn("Couldn't save what a friend's computer sent", error));
}

export async function connectT3(context: PeerContext): Promise<void> {
  await context.connectT3?.().catch((error) => context.log.warn("Couldn't update T3 Code yet", error));
}
