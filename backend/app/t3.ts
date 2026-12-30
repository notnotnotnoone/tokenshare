// Keeping TokenShare's entries in T3 Code's settings.json in step with what friends share.
import { existsSync } from "node:fs";
import { choices } from "../domain/choice";
import { directEntries, entryNames, hasEnded } from "../domain/direct";
import { poolId } from "../domain/squad";
import {
  isT3SetUp,
  removeT3AcpProvider,
  repairT3,
  upsertT3AcpProvider,
  upsertT3UsageSource,
} from "../t3/config";
import type { BorrowedGrant, Squad } from "../types";
import type { Store } from "../store";
import { errorText, serial } from "../util";
import {
  clock,
  daemonPort,
  quotasUrl,
  shimPathFor,
  t3SettingsPathFor,
  warnOnce,
  type AppContext,
} from "./context";

export interface T3Target {
  settingsPath: string;
  shimPath: string | null;
}

/** Where T3 Code's settings are, or null when this computer has no T3 Code setup to touch. */
export function t3Target(context: AppContext): T3Target | null {
  const settingsPath = t3SettingsPathFor(context);
  if (!settingsPath) return null;
  return { settingsPath, shimPath: shimPathFor(context) };
}

export function shimExists(path: string | null): path is string {
  if (!path) return false;
  try {
    return existsSync(path);
  } catch {
    return false;
  }
}

/** Whether T3 Code should still have TokenShare's usage source. */
export function hasT3Entries(context: AppContext, now: number): boolean {
  const { borrowedGrants, squads } = context.store.state;
  return borrowedGrants.some(
    (borrowed) =>
      !hasEnded(borrowed, now) &&
      (!borrowed.direct || !squads.find((squad) => squad.id === borrowed.direct!.squadId)?.t3OptOut),
  );
}

/** Removes the usage source once there is nothing left to show there. */
export function cleanupUsageSourceIfIdle(context: AppContext, _now?: number): Promise<void> {
  return withT3Queue(context.store, async () => {
    if (hasT3Entries(context, clock(context))) return;
    const target = t3Target(context);
    if (!target) return;
    try {
      if (!(await isT3SetUp(target.settingsPath))) return;
      await repairT3(target.settingsPath, [], target.shimPath ?? "", daemonPort(context));
    } catch (error) {
      context.log.warn("Couldn't take TokenShare's leftover tools out of T3 Code", error);
    }
  });
}

/** One at a time: two runs would rewrite T3 Code's settings over each other. */
const queues = new WeakMap<Store, ReturnType<typeof serial>>();

function withT3Queue(store: Store, work: () => Promise<void>): Promise<void> {
  let queue = queues.get(store);
  if (!queue) queues.set(store, (queue = serial()));
  return queue(work);
}

/**
 * Gives each person's shared tool one entry in T3 Code while any of their shares of it works, and
 * takes it out after that. Each tool also gets one "Squad" entry for all of them. Also takes out squad pools from before 0.4.2. `gone` are squads that
 * were just left, whose pools this computer would otherwise forget about.
 */
export function connectDirectT3(context: AppContext, gone: readonly Squad[] = []): Promise<void> {
  return withT3Queue(context.store, () => connectNow(context, gone));
}

async function connectNow(context: AppContext, gone: readonly Squad[]): Promise<void> {
  const { store, log } = context;
  const { state } = store;
  const now = clock(context);
  const entries = directEntries(state, now);
  const names = entryNames(state, entries);
  const squad = choices(state, now);
  const before = JSON.stringify([state.borrowedGrants, state.t3Direct, state.squads]);
  for (const [id, shares] of entries) {
    for (const { ticket, quota } of shares) ticket.displayName = quota.displayName = names.get(id)!;
  }
  const allowed = (shares: BorrowedGrant[]) =>
    shares.some(({ direct }) => !state.squads.find((squad) => squad.id === direct!.squadId)?.t3OptOut);
  const allowedEntries = new Map([...entries].filter(([, shares]) => allowed(shares)));
  const pools = [...state.squads, ...gone].flatMap((squad) => squad.t3Tools.map((tool) => ({ squad, tool })));
  const extra = Object.keys(state.t3Direct).filter((id) => !allowedEntries.has(id) && !squad.has(id));
  const wanted = [...allowedEntries]
    .map(([id]) => ({ id, name: names.get(id)! }))
    .concat([...squad.values()])
    .filter(({ id, name }) => state.t3Direct[id] !== name);
  const target = t3Target(context);
  if (target && (pools.length > 0 || extra.length > 0 || wanted.length > 0)) {
    const ready = await isT3SetUp(target.settingsPath).catch(() => false);
    if (ready) {
      const failed = (what: string, error: unknown) => warnOnce(context, `${what}:${errorText(error)}`, what, error);
      for (const { squad, tool } of pools) {
        try {
          await removeT3AcpProvider(target.settingsPath, poolId(squad, tool));
          squad.t3Tools = squad.t3Tools.filter((one) => one !== tool);
        } catch (error) {
          failed(`Couldn't take ${tool} (${squad.name}) out of T3 Code`, error);
        }
      }
      for (const id of extra) {
        try {
          await removeT3AcpProvider(target.settingsPath, id);
          delete state.t3Direct[id];
        } catch (error) {
          failed(`Couldn't take ${state.t3Direct[id]} out of T3 Code`, error);
        }
      }
      if (wanted.length > 0 && !shimExists(target.shimPath)) {
        failed("TokenShare's connector is missing, so tools can't be added to T3 Code", new Error(String(target.shimPath)));
      } else {
        const added: Array<{ id: string; name: string }> = [];
        for (const { id, name } of wanted) {
          try {
            await upsertT3AcpProvider(target.settingsPath, id, name, target.shimPath!, id, daemonPort(context));
            added.push({ id, name });
          } catch (error) {
            failed(`Couldn't finish adding ${name} to T3 Code`, error);
          }
        }
        if (added.length > 0) {
          try {
            await upsertT3UsageSource(target.settingsPath, quotasUrl(context));
            for (const { id, name } of added) state.t3Direct[id] = name;
          } catch (error) {
            failed("Couldn't register TokenShare's usage source in T3 Code", error);
          }
        }
      }
    }
  }
  for (const borrowed of state.borrowedGrants) {
    if (borrowed.direct) borrowed.t3Configured = Object.hasOwn(state.t3Direct, borrowed.ticket.providerInstanceId);
  }
  if (JSON.stringify([state.borrowedGrants, state.t3Direct, state.squads]) === before) return;
  await store.save().catch((error) => log.warn("Couldn't save what is in T3 Code", error));
}
