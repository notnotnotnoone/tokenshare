// What every command may use: this computer's saved state, network, and running parts.
import type { OwnTurns } from "../history/own";
import type { Watch } from "../lender/watch";
import type { Chats } from "../chats/store";
import type { Daemon } from "../daemon/server";
import type { History } from "../history/store";
import type { Host } from "../host";
import type { LiveTurns } from "../lender/live";
import type { Log } from "../log";
import type { Network } from "../net/channel";
import type { PeerContext } from "../peer/context";
import type { QuotaReader } from "../quota/reader";
import type { Turns } from "../quota/turns";
import type { Store } from "../store";

export interface Runtime {
  readonly host: Host;
  readonly store: Store;
  readonly network: Network;
  readonly log: Log;
  readonly env: NodeJS.ProcessEnv;
  readonly dataDir: string;
  /** The launcher script T3 Code starts for a borrowed tool. */
  readonly connector: string;
  readonly cli: string;
  readonly turns: Turns;
  readonly quota: QuotaReader;
  readonly history: History;
  /** Friends' chats, from the ones who share them. */
  readonly chats: Chats;
  /** Friends' turns running here now. */
  readonly live: LiveTurns;
  /** Notices when one of them is unusual. */
  readonly watch: Watch;
  /** The turns you ran on friends' tools. */
  readonly own: OwnTurns;
  peer: PeerContext;
  readonly now: () => number;
  readonly daemon: Daemon;
  /** Tells squads (one, or all) what changed here. Never rejects; errors are logged. */
  syncSquads(squadId?: string): Promise<void>;
  /** Checks the lender's plan again shortly, after a turn ended. */
  refreshQuotasSoon(): void;
  /** Reads plan limits now, optionally only if older than `staleAfterMs`. */
  refreshQuotas(options?: { staleAfterMs?: number; mayProbe?: boolean }): Promise<void>;
}

/** Accepts number args that JSON may carry as null, and rejects malformed ones with a plain message. */
export function fail(message: string): never {
  throw new Error(message);
}

/** Joins an error's cause chain, like Rust's `{e:#}`. */
export function told(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current !== undefined && current !== null; depth++) {
    if (current instanceof Error) {
      if (current.message) parts.push(current.message);
      current = current.cause;
    } else {
      parts.push(String(current));
      break;
    }
  }
  return parts.length > 0 ? parts.join(": ") : "Something went wrong.";
}
