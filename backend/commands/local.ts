// What the `tokenshare` command and the connector ask the running app to do through `POST /local`, and
// checking that a friend's computer answers for a borrowed tool.
import { existsSync } from "node:fs";
import { repairT3 as repairLocally, t3Entries } from "../daemon/local";
import { pickDirectShare } from "../app/direct";
import { findSquadChat, noteSquadChat, pickSquad } from "../app/choice";
import { setT3Allowed } from "../app/squads";
import { choices } from "../domain/choice";
import { isEntryId } from "../domain/direct";
import { pingQuota, PEER_TIMEOUT_MS } from "../peer/client";
import { syncAll } from "../peer/sync";
import { defaultT3SettingsPath, repairT3 as repairT3Config } from "../t3/config";
import type { BorrowedQuota } from "../types";
import { told, type Runtime } from "./context";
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
  const { store } = runtime;
  if (store.loadError || !existsSync(runtime.connector)) return;
  await repairT3Config(
    defaultT3SettingsPath(runtime.env),
    t3Entries(store.state, runtime.now()),
    runtime.connector,
    runtime.daemon.port,
    { existingOnly: true },
  );
}

/** Adds or corrects TokenShare's entries in T3 Code. */
export async function repairT3Now(runtime: Runtime, grant: string | null): Promise<string[]> {
  const { store } = runtime;
  if (!existsSync(runtime.connector)) {
    throw new Error("TokenShare's connector is missing. Reinstall TokenShare.");
  }
  const changed = await repairLocally(store, {
    settingsPath: defaultT3SettingsPath(runtime.env),
    shimPath: runtime.connector,
    port: runtime.daemon.port,
    now: runtime.now(),
    grant,
  });
  // An explicit full repair is the user asking for tools that were kept out of T3 Code before.
  if (!grant && store.state.squads.some((squad) => squad.t3OptOut)) {
    await store.update((state) => {
      for (const squad of state.squads) setT3Allowed(store, squad.id, true);
    });
  }
  return changed;
}

/** Checks that the friend behind a borrowed tool answers, with their quota. */
export async function askFriend(runtime: Runtime, id: string): Promise<FriendAnswer> {
  const { store, network } = runtime;
  const connectedHere = network.addr().relayUrl !== null;
  const code = isEntryId(id) ? undefined : store.state.borrowedGrants.find((borrowed) => borrowed.ticket.grantId === id);
  const choice = choices(store.state, runtime.now()).get(id);
  if (choice) {
    // Whoever would get the next chat says whether the entry works.
    const { pick, others } = await pickSquad(runtime, id, [], false);
    const best = choice.shares.find((share) => share.ticket.grantId === pick?.grantId);
    if (best) return { quota: best.quota, error: null, connectedHere };
    return { quota: null, error: `Nobody in your squad can take a chat right now. ${others.map(({ name, why }) => `${name} ${why}.`).join(" ")}`, connectedHere };
  }
  const found = code ?? (await pickDirectShare(runtime, id, new Set(), false)) ?? {
    error: "This plan was removed from TokenShare. Ask your friend for a new code.",
  };
  if ("error" in found) return { quota: null, error: found.error, connectedHere };
  try {
    return { quota: await pingQuota(network, found.ticket, PEER_TIMEOUT_MS), error: null, connectedHere };
  } catch (error) {
    return { quota: null, error: told(error), connectedHere };
  }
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
    case "squadPick": {
      const { entry, skip } = localArgsFor("squadPick", args);
      return pickSquad(runtime, entry, skip);
    }
    case "squadNote":
      return noteSquadChat(runtime, localArgsFor("squadNote", args));
    case "squadFind":
      return findSquadChat(runtime, localArgsFor("squadFind", args).thread);
    default:
      throw new Error("TokenShare didn't understand that request.");
  }
}
