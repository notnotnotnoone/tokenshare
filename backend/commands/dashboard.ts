// Everything the board shows, read from the running backend in one snapshot.
import type { DashboardSnapshot, ProviderQuota } from "../../src/types";
import { squadChoices } from "../app/choice";
import { dashboardParts } from "../app/dashboard";
import { isLive } from "../domain/grant";
import { KEEP_DAYS } from "../chats/store";
import { chatSharing } from "../peer/choices";
import { growsBy } from "../peer/more";
import { coversWholePlan, parseMs } from "../quota/readings";
import { defaultT3SettingsPath } from "../t3/config";
import type { QuotaReading } from "../types";
import type { Runtime } from "./context";

/** What is left on the tightest limit T3 Code or the CLI reported, like `ProviderQuota.remainingPct`. */
export function readingRemaining(reading: QuotaReading, now: number): number | null {
  let used = 0;
  let current = 0;
  for (const window of reading.windows) {
    if (!coversWholePlan(window.id)) continue;
    const reset = parseMs(window.resetsAt);
    if (reset !== null && reset <= now) continue;
    current++;
    used = Math.max(used, Number.isFinite(window.usedPercent) ? window.usedPercent : 100);
  }
  if (current === 0) return null;
  return Math.min(100, Math.max(0, 100 - used));
}

export function dashboardSnapshot(runtime: Runtime): DashboardSnapshot {
  const now = runtime.now();
  const { store } = runtime;
  const { state } = store;
  const providerQuotas: Record<string, ProviderQuota> = {};
  for (const [id, reading] of store.quotaReadings) {
    const remainingPct = readingRemaining(reading, now);
    if (remainingPct === null) continue;
    providerQuotas[id] = {
      source: reading.source,
      checkedAt: reading.checkedAt,
      windows: reading.windows.map((window) => ({ ...window })),
      remainingPct,
    };
  }
  const pace: DashboardSnapshot["pace"] = {};
  for (const id of store.quotaReadings.keys()) {
    pace[id] = { session: runtime.history.data.pace(id, "session", now), weekly: runtime.history.data.pace(id, "weekly", now) };
  }
  const quotaErrors: Record<string, string> = {};
  for (const provider of state.localProviders) {
    const health = runtime.quota.health(provider.id);
    if (health.lastError) quotaErrors[provider.id] = health.lastError;
  }
  const port = runtime.daemon.port;
  const parts = dashboardParts(runtime);
  return {
    nodeId: runtime.network.id,
    displayName: state.displayName,
    lendingEnabled: state.lendingEnabled,
    daemonPort: port,
    portProblem: runtime.daemon.portProblem(),
    stateLoadError: store.loadError,
    quotaErrors,
    lenderRemainingPct: state.lenderRemainingPct,
    providerQuotas,
    pace,
    quotasUrl: `http://127.0.0.1:${port}/quotas`,
    shimPath: runtime.connector,
    t3SettingsPath: defaultT3SettingsPath(runtime.env),
    localProviders: state.localProviders.map((provider) => ({
      ...provider,
      commandArgs: [...provider.commandArgs],
    })),
    issuedGrants: parts.issuedGrants,
    borrowedGrants: parts.borrowedGrants,
    activeSessions: store.activeSessions.map((session) => ({ ...session })),
    usingGrants: store.using(),
    leaderboard: parts.leaderboard,
    squads: parts.squads,
    squadChoices: squadChoices(runtime),
    offers: parts.offers,
    extras: structuredClone(state.extras),
    runningTurns: runtime.live.list(runtime.chats).map((turn) => ({ ...turn, warnings: runtime.watch.of(turn.id) })),
    chatSharing: chatSharing(state),
    keepChatsDays: KEEP_DAYS,
    asks: Object.fromEntries(Object.entries(state.asks).map(([grantId, { at, answer }]) => [grantId, { at, answer }])),
    askedForMore: Object.entries(state.askedForMore).flatMap(([key, { peerId, name, at, answer }]) => {
      const grant = state.issuedGrants.find((one) => key === `${one.id}:${peerId}`);
      const grows = grant && answer === "asked" && isLive(grant, now) ? growsBy(grant) : null;
      const tool = state.localProviders.find((one) => one.id === grant?.localProviderId)?.displayName ?? grant?.label ?? "";
      return grant && grows ? [{ grantId: grant.id, peerId, name, tool, at, ...grows }] : [];
    }),
    notify: state.notify,
  };
}
