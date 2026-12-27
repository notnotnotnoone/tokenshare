// Parts of what the `tokenshare` command asks for that don't need the network or the tools.
import { choices, isChoice } from "../domain/choice";
import { directEntries, entryNames, hasEnded } from "../domain/direct";
import type { Host } from "../host";
import type { Network } from "../net/channel";
import { PEER_TIMEOUT_MS, pingQuota } from "../peer/client";
import type { Store } from "../store";
import {
  inspectT3,
  repairT3 as repairT3Config,
  upsertT3AcpProvider,
  upsertT3UsageSource,
  type T3Entry,
} from "../t3/config";
import { checkTool } from "../tools/check";
import { installClaudeHelper } from "../tools/helper";
import type { ToolOptions } from "../tools/types";
import { redact } from "../redact";
import type { BorrowedQuota, GrantTicket, PersistedState, ToolCheck } from "../types";
import { errorText, sanitizeT3Id } from "../util";

/** Everything this computer borrows that belongs in T3 Code. */
export function t3Entries(state: PersistedState, now: number): T3Entry[] {
  const friends = state.borrowedGrants
    .filter((borrowed) => !borrowed.direct && !hasEnded(borrowed, now))
    .map(({ ticket }) => ({
      providerId: ticket.providerInstanceId,
      displayName: ticket.displayName,
      grantId: ticket.grantId,
    }));
  const names = entryNames(state, directEntries(state, now));
  const people = [...names].map(([id, displayName]) => ({ providerId: id, displayName, grantId: id }));
  const squad = [...choices(state, now).values()].map(({ id, name }) => ({ providerId: id, displayName: name, grantId: id }));
  return [...friends, ...people, ...squad];
}

/** Remembers which entries T3 Code has now, after they were put there. */
export function noteInT3(state: PersistedState, entries: readonly T3Entry[]): void {
  const here = new Map(entries.map((entry) => [entry.providerId, entry]));
  for (const { providerId, displayName } of entries) if (isChoice(providerId)) state.t3Direct[providerId] = displayName;
  for (const borrowed of state.borrowedGrants) {
    const entry = here.get(borrowed.ticket.providerInstanceId);
    if (!entry) continue;
    borrowed.t3Configured = true;
    if (borrowed.direct) state.t3Direct[entry.providerId] = entry.displayName;
  }
}

export async function setBackground(
  store: Store,
  autostart: Host["autostart"],
  keepRunning?: boolean,
  startWithComputer?: boolean,
): Promise<void> {
  // The system can refuse this one, so it goes first and nothing is half changed.
  if (startWithComputer !== undefined) {
    if (!autostart) throw new Error("Open TokenShare first to change this.");
    autostart.set(startWithComputer);
  }
  if (keepRunning !== undefined) await store.update((state) => void (state.keepRunning = keepRunning));
}

type LocalToolOptions = Omit<ToolOptions, "dataDir"> & { dataDir?: string };

/** Starts a tool the way a friend's session would, and remembers how it went. */
export async function testTool(
  store: Store,
  id: string,
  options: LocalToolOptions = {},
): Promise<ToolCheck> {
  const provider = store.state.localProviders.find((one) => one.id === id);
  if (!provider) throw new Error(`There's no tool called ${id}.`);
  const check = await checkTool(provider, { ...options, dataDir: options.dataDir ?? store.dataDir });
  await store.update((state) => void (state.toolChecks[provider.id] = check));
  return check;
}

/** Downloads the Claude helper into TokenShare's own folder. */
export async function installClaudeAddon(store: Store, options: LocalToolOptions = {}): Promise<void> {
  await installClaudeHelper({ ...options, dataDir: options.dataDir ?? store.dataDir });
}

/** What came back from the friend behind a borrowed tool. */
export interface FriendAnswer {
  quota: BorrowedQuota | null;
  error: string | null;
  /** Whether this computer has a relay, without which friends usually can't be found. */
  connectedHere: boolean;
}

/** Asks one found share's owner what is left, without picking or saving anything. */
export async function askFriend(
  network: Network,
  found: { ticket: GrantTicket } | { error: string } | null,
  timeoutMs = PEER_TIMEOUT_MS,
): Promise<FriendAnswer> {
  const connectedHere = network.addr().relayUrl !== null;
  if (!found) {
    return {
      quota: null,
      error: "This plan was removed from TokenShare. Ask your friend for a new code.",
      connectedHere,
    };
  }
  if ("error" in found) return { quota: null, error: redact(found.error), connectedHere };
  try {
    return { quota: await pingQuota(network, found.ticket, timeoutMs), error: null, connectedHere };
  } catch (error) {
    return { quota: null, error: redact(errorText(error)), connectedHere };
  }
}

export interface RepairOptions {
  settingsPath: string;
  shimPath: string;
  port: number;
  now: number;
  /** Only this code's tool, or this entry for someone in a squad. */
  grant?: string | null;
}

/** Adds or corrects TokenShare's entries in T3 Code. All of them when `grant` is absent. */
export async function repairT3(store: Store, options: RepairOptions): Promise<string[]> {
  const { state } = store;
  const entries = t3Entries(state, options.now);
  if (!options.grant) {
    const changed = await repairT3Config(options.settingsPath, entries, options.shimPath, options.port);
    await store.update((saved) => noteInT3(saved, entries));
    return changed;
  }
  const one = entries.find((entry) => entry.grantId === options.grant);
  if (!one) throw new Error(`There's no borrowed tool ${options.grant}, or its code has ended.`);
  const before = await inspectT3(options.settingsPath, [one], options.shimPath, options.port);
  const providerNeeded = before.missing.length > 0 || before.outdated.length > 0;
  const usageNeeded = !before.usageConnected || before.usageSwitchedOff;
  if (providerNeeded) {
    await upsertT3AcpProvider(
      options.settingsPath,
      one.providerId,
      one.displayName,
      options.shimPath,
      one.grantId,
      options.port,
    );
  }
  if (usageNeeded) {
    await upsertT3UsageSource(options.settingsPath, `http://127.0.0.1:${options.port}/quotas`);
  }
  await store.update((saved) => noteInT3(saved, [one]));
  const changed: string[] = [];
  if (providerNeeded) changed.push(sanitizeT3Id(one.providerId));
  if (usageNeeded) changed.push("usageLimitSources");
  return changed;
}
