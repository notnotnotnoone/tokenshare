// What the `tokenshare` command asks the running app to do through `POST /local`, and
// checking that a friend's computer answers for a borrowed tool.
import { existsSync } from "node:fs";
import { repairT3 as repairLocally, t3Entries } from "../daemon/local";
import { setSquadPoolsAllowed } from "../app/squads";
import { pingQuota, PEER_TIMEOUT_MS } from "../peer/client";
import { syncAll } from "../peer/sync";
import { defaultT3SettingsPath, repairT3 as repairT3Config } from "../t3/config";
import type { BorrowedQuota } from "../types";
import { told, type Runtime } from "./context";
import { pickPoolForCheck } from "./pools";
import { localArgsFor } from "./schemas";
import { applyBackground, installClaudeHelper, runToolTest } from "./setup";

export interface FriendAnswer {
  quota: BorrowedQuota | null;
  error: string | null;
  connectedHere: boolean;
}

/**
 * At startup only entries already in T3 Code are corrected: adding would undo "don't add it" and
 * entries removed by hand, and an unreadable state must not take anything out.
 */
export async function refreshT3(runtime: Runtime): Promise<void> {
  const { store, network } = runtime;
  if (store.loadError || !existsSync(runtime.connector)) return;
  await repairT3Config(
    defaultT3SettingsPath(runtime.env),
    t3Entries(store.state, network.id, runtime.now()),
    runtime.connector,
    runtime.daemon.port,
    { existingOnly: true },
  );
}

/** Adds or corrects TokenShare's entries in T3 Code. */
export async function repairT3Now(runtime: Runtime, grant: string | null): Promise<string[]> {
  const { store, network } = runtime;
  if (!existsSync(runtime.connector)) {
    throw new Error("TokenShare's connector is missing. Reinstall TokenShare.");
  }
  const changed = await repairLocally(store, {
    settingsPath: defaultT3SettingsPath(runtime.env),
    shimPath: runtime.connector,
    port: runtime.daemon.port,
    me: network.id,
    now: runtime.now(),
    grant,
  });
  // An explicit repair is the user asking for pool providers T3 Code couldn't get before.
  for (const squad of store.state.squads) setSquadPoolsAllowed(store, squad.id, true);
  return changed;
}

/** Checks that the friend behind a borrowed tool or squad pool answers, with their quota. */
export async function askFriend(runtime: Runtime, id: string): Promise<FriendAnswer> {
  const { store, network } = runtime;
  const connectedHere = network.addr().relayUrl !== null;
  const direct = store.state.borrowedGrants.find((borrowed) => borrowed.ticket.grantId === id)?.ticket;
  if (direct) {
    try {
      const quota = await pingQuota(network, direct, PEER_TIMEOUT_MS);
      return { quota, error: null, connectedHere };
    } catch (error) {
      return { quota: null, error: told(error), connectedHere };
    }
  }
  // A squad pool: pick someone without remembering the choice, and keep the answer we asked for.
  const picked = await pickPoolForCheck(runtime, id);
  if (picked === null) {
    return {
      quota: null,
      error: "This plan was removed from TokenShare. Ask your friend for a new code.",
      connectedHere,
    };
  }
  if ("error" in picked) return { quota: null, error: picked.error, connectedHere };
  return { quota: picked.quota, error: null, connectedHere };
}

export async function syncAllPeers(runtime: Runtime): Promise<void> {
  await runtime.refreshQuotas({ staleAfterMs: 30_000, mayProbe: true });
  await syncAll(runtime.peer);
  await runtime.store.save();
}

/** Runs one of the `tokenshare` command's requests. */
export async function runLocalCommand(
  runtime: Runtime,
  command: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  switch (command) {
    case "testTool": {
      const { id } = localArgsFor("testTool", args);
      return runToolTest(runtime, id);
    }
    case "installClaudeAddon": {
      localArgsFor("installClaudeAddon", args);
      await installClaudeHelper(runtime);
      return null;
    }
    case "repairT3": {
      const { grant } = localArgsFor("repairT3", args);
      return repairT3Now(runtime, grant ?? null);
    }
    case "background": {
      const { keepRunning, startWithComputer } = localArgsFor("background", args);
      await applyBackground(runtime, keepRunning, startWithComputer);
      return null;
    }
    case "askFriend": {
      const { id } = localArgsFor("askFriend", args);
      return askFriend(runtime, id);
    }
    default:
      throw new Error("TokenShare didn't understand that request.");
  }
}
