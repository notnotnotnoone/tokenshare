// What the window's actions need: saved state, this computer's network, and where T3 Code lives.
import type { Log } from "../log";
import type { Network } from "../net/channel";
import type { Store } from "../store";
import { defaultT3SettingsPath } from "../t3/config";

export interface AppContext {
  readonly store: Store;
  readonly network: Network;
  readonly log: Log;
  /** Clock in milliseconds, for tests. */
  readonly now?: () => number;
  /** T3 Code's settings.json. An explicit null skips touching T3 Code. */
  readonly t3SettingsPath?: string | null;
  /** The connector script T3 Code starts for a borrowed tool. */
  readonly shimPath?: string | null;
  /** The runtime's name for the connector script. */
  readonly connector?: string | null;
  /** Used to find T3 Code's default settings when no path was given. */
  readonly env?: NodeJS.ProcessEnv;
  /** The daemon's live port, when it differs from the saved one. */
  readonly daemon?: { readonly port?: number };
  readonly port?: number;
}

export const clock = (context: AppContext): number => context.now?.() ?? Date.now();

export function daemonPort(context: AppContext): number {
  return context.daemon?.port ?? context.port ?? context.store.state.daemonPort;
}

export const quotasUrl = (context: AppContext): string => `http://127.0.0.1:${daemonPort(context)}/quotas`;

/** Null when neither a path nor an environment to find T3 Code from is given. */
export function t3SettingsPathFor(context: AppContext): string | null {
  if (context.t3SettingsPath !== undefined) return context.t3SettingsPath;
  if (context.env !== undefined) return defaultT3SettingsPath(context.env);
  return null;
}

export function shimPathFor(context: AppContext): string | null {
  if (context.shimPath !== undefined) return context.shimPath;
  return context.connector ?? null;
}

const warned = new WeakMap<Store, Set<string>>();

/** Logs once per store so a background sync doesn't repeat the same warning every 20 seconds. */
export function warnOnce(context: AppContext, key: string, message: string, error?: unknown): void {
  let seen = warned.get(context.store);
  if (!seen) warned.set(context.store, (seen = new Set()));
  if (seen.has(key)) return;
  seen.add(key);
  context.log.warn(message, error);
}
