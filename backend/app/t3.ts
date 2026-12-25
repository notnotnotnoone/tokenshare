// Keeping TokenShare's entries in T3 Code's settings.json in step with squads and borrowed tools.
import { existsSync } from "node:fs";
import { offeredTools, poolId } from "../domain/squad";
import { isT3SetUp, repairT3, removeT3AcpProvider } from "../t3/config";
import type { Squad } from "../types";
import {
  daemonPort,
  shimPathFor,
  t3SettingsPathFor,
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

function liveBorrowed(context: AppContext, now: number): boolean {
  return context.store.state.borrowedGrants.some((borrowed) => {
    if (borrowed.quota.revoked) return false;
    const ends = borrowed.quota.expiresAt ?? borrowed.ticket.policy.expiresAt;
    return ends === null || Date.parse(ends) > now;
  });
}

/** Whether T3 Code should still have TokenShare's usage source and any pool providers. */
export function hasT3Entries(context: AppContext, now: number): boolean {
  if (liveBorrowed(context, now)) return true;
  const me = context.network.id;
  return context.store.state.squads.some(
    (squad) => squad.t3Tools.length > 0 || offeredTools(squad, me, now).length > 0,
  );
}

/** Removes the usage source once there is nothing left to show there. */
export async function cleanupUsageSourceIfIdle(context: AppContext, now: number): Promise<void> {
  if (hasT3Entries(context, now)) return;
  const target = t3Target(context);
  if (!target) return;
  try {
    if (!(await isT3SetUp(target.settingsPath))) return;
    await repairT3(target.settingsPath, [], target.shimPath ?? "", daemonPort(context));
  } catch (error) {
    context.log.warn("Couldn't take TokenShare's leftover tools out of T3 Code", error);
  }
}

/** Takes a squad's pools out of T3 Code, logging each failure without stopping the rest. */
export async function removeSquadProviders(context: AppContext, squad: Squad): Promise<void> {
  const target = t3Target(context);
  if (!target) return;
  for (const tool of squad.t3Tools) {
    try {
      await removeT3AcpProvider(target.settingsPath, poolId(squad, tool));
    } catch (error) {
      context.log.warn(`Couldn't take ${tool} (${squad.name}) out of T3 Code`, error);
    }
  }
}
