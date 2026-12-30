// Changes the user makes to their own settings, tools and profile.
import { createHash } from "node:crypto";
import { sanitizeT3Id, shortName } from "../util";
import { fail, type Runtime } from "./context";
import type { argsFor } from "./schemas";
import type { LocalProvider } from "../types";

type Args<K extends Parameters<typeof argsFor>[0]> = ReturnType<typeof argsFor<K>>;

export async function setProfile(runtime: Runtime, args: Args<"set_profile">): Promise<void> {
  const name = shortName(args.displayName);
  const pct =
    args.lenderRemainingPct === null
      ? null
      : Math.min(100, Math.max(0, args.lenderRemainingPct));
  let renamed = false;
  await runtime.store.update((state) => {
    if (name && state.displayName !== name) {
      state.displayName = name;
      renamed = true;
    }
    state.lenderRemainingPct = pct;
  });
  // Squads carry this computer's name and floor, so they hear about it right away.
  if (renamed) void runtime.syncSquads();
}

export async function setLendingEnabled(
  runtime: Runtime,
  args: Args<"set_lending_enabled">,
): Promise<void> {
  await runtime.store.update((state) => {
    state.lendingEnabled = args.enabled;
  });
  // Friends' copies show whether this computer has paused sharing.
  void runtime.syncSquads();
}

function providerIdFor(displayName: string): string {
  const base = sanitizeT3Id(displayName);
  // sanitizeT3Id falls back to "ts-grant" for names with no Latin letters or digits.
  if (base !== "ts-grant") return base;
  const digest = createHash("sha1").update(displayName).digest("hex").slice(0, 12);
  return `tool-${digest}`;
}

export async function addLocalProvider(
  runtime: Runtime,
  args: Args<"add_local_provider">,
): Promise<LocalProvider> {
  const { input } = args;
  const displayName = shortName(input.displayName);
  if (!displayName) fail("Give the tool a name.");
  const commandPath = input.commandPath.trim();
  if (!commandPath) fail("Add the command that starts it.");
  const id = providerIdFor(displayName);
  const provider: LocalProvider = {
    id,
    displayName,
    kind: input.kind,
    commandPath,
    commandArgs: [...input.commandArgs],
    enabled: true,
  };
  await runtime.store.update((state) => {
    const at = state.localProviders.findIndex((p) => p.id === id);
    delete state.toolChecks[id];
    if (at >= 0) {
      // Editing keeps the tool in its place in the list and its enabled switch.
      provider.enabled = state.localProviders[at].enabled;
      state.localProviders[at] = provider;
    } else {
      state.localProviders.push(provider);
    }
  });
  return provider;
}

export async function removeLocalProvider(
  runtime: Runtime,
  args: Args<"remove_local_provider">,
): Promise<void> {
  const provider = runtime.store.state.localProviders.find((p) => p.id === args.providerId);
  if (!provider) fail(`Local provider ${args.providerId} not found`);
  if (provider.kind !== "customAcp") fail("Built-in tools cannot be removed.");
  await runtime.store.update((state) => {
    state.localProviders = state.localProviders.filter((p) => p.id !== args.providerId);
    delete state.toolChecks[args.providerId];
  });
}

export async function acknowledgeStateRecovery(runtime: Runtime): Promise<void> {
  if (runtime.store.loadError === null) return;
  // Save first so a failed write keeps the warning visible while the unreadable file is still on disk.
  await runtime.store.save();
  runtime.store.loadError = null;
}

/** Chooses what a friend's or group's Claude may use. Null goes back to not having chosen. */
export async function setExtras(runtime: Runtime, { key, ids }: Args<"set_extras">): Promise<void> {
  await runtime.store.update((state) => {
    if (ids) state.extras[key] = [...new Set(ids)];
    else delete state.extras[key];
  });
}
