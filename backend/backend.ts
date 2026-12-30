// The whole backend behind the window: saved state, the peer network, the local daemon and the
// checks and limits that run in the background.
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Chats } from "./chats/store";
import { whoAnswers } from "./daemon/client";
import { createLog, details, type Log } from "./log";
import { runCommand, runLocalCommand } from "./commands";
import { dashboardSnapshot } from "./commands/dashboard";
import type { Runtime } from "./commands/context";
import { gossipWithTicket } from "./commands/pools";
import { refreshT3 } from "./commands/local";
import { toolOptions } from "./commands/setup";
import { pickDirectShare } from "./app/direct";
import { peerContextFor } from "./app/squads";
import { startDaemon, type Daemon } from "./daemon/server";
import { VERSION } from "./doctor";
import { OwnTurns } from "./history/own";
import { History } from "./history/store";
import type { Backend, BackendOptions, Notice } from "./host";
import { clearBoxes, listOldBoxes } from "./lender/box";
import { stopProcessesIn } from "./git/run";
import { LiveTurns } from "./lender/live";
import { PromiseWatch } from "./lender/promises";
import { closeSessions } from "./lender/session";
import { CHECK_EVERY_MS, Watch } from "./lender/watch";
import { prunePictures } from "./shim/pictures";
import { startIroh } from "./net/iroh";
import type { Network } from "./net/channel";
import type { PeerContext } from "./peer/context";
import { startPeer } from "./peer/node";
import { startSyncLoop, syncSquad, syncSquads, SYNC_EVERY_MS } from "./peer/sync";
import { OwnCost } from "./quota/mine";
import { QuotaReader, defaultRun, REFRESH_EVERY_MS, REFRESH_SOON_STALE_MS, STALE_AFTER_MS } from "./quota/reader";
import { t3ProviderCacheDir } from "./quota/readings";
import { chargedSoFar, describeReading } from "./quota/trace";
import { Turns } from "./quota/turns";
import { defaultDataDir, holdFolder, Store } from "./store";
import { defaultT3SettingsPath, isT3SetUp } from "./t3/config";
import { adoptShellPath, findProgram } from "./tools/find";
import { spawnHelperUpdates } from "./tools/helper";
import type { QuotaReading } from "./types";
import { writeLaunchers } from "./launcher";
import { shortName, withTimeout } from "./util";
import { ALPN_ACP, ALPN_CONTROL } from "./wire";

/** Extra controls for tests and unusual launches. None of these change how the app behaves. */
export interface BackendStartOptions extends BackendOptions {
  /** Use a shared in-memory network instead of iroh, receiving this computer's saved key. */
  network?: (secretKey: Uint8Array) => Network | Promise<Network>;
  log?: Log;
  now?: () => number;
  /** Overrides the saved daemon port. Tests pass 0 for a free port. */
  port?: number;
  /** Tests turn off work that would touch real tools on this computer. */
  adoptPath?: boolean;
  background?: boolean;
  /** Tests only: lets a test look at the live store and daemon right after startup. */
  onStart?: (runtime: Runtime) => void;
}

const LOCK_RETRY_MS = [100, 250, 500, 1000];

async function holdWithRetry(dataDir: string): Promise<() => Promise<void>> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= LOCK_RETRY_MS.length; attempt++) {
    try {
      return await holdFolder(dataDir);
    } catch (error) {
      lastError = error;
      // A command may be finishing a save; wait a moment before giving up.
      if (attempt === LOCK_RETRY_MS.length) break;
      await new Promise<void>((resolve) => setTimeout(resolve, LOCK_RETRY_MS[attempt]));
    }
  }
  throw lastError instanceof Error ? lastError : new Error("Another TokenShare is using this folder");
}

// 0.3.0 doesn't know about our folder lock, so running beside it would overwrite state.json.
async function refuseBesideOldApp(dataDir: string): Promise<void> {
  let saved: { daemonPort?: unknown };
  try {
    saved = JSON.parse(await readFile(join(dataDir, "state.json"), "utf8"));
  } catch {
    return;
  }
  const port = typeof saved?.daemonPort === "number" ? saved.daemonPort : 4242;
  const answers = await whoAnswers(port, 1500);
  if (answers.kind === "tokenshare" && /^0\.[0-3]\./.test(answers.version ?? "")) {
    throw new Error(
      `TokenShare ${answers.version} is still running. Quit it from its tray or menu bar icon, uninstall it, then open TokenShare again.`,
    );
  }
}

export async function startBackend(options: BackendStartOptions): Promise<Backend> {
  const env = options.env ?? process.env;
  const dataDir = options.dataDir ?? defaultDataDir(env);
  const log = options.log ?? createLog(join(dataDir, "logs", "tokenshare.log"), false);
  const now = options.now ?? (() => Date.now());
  const background = options.background ?? true;

  let releaseLock: (() => Promise<void>) | null = null;
  let store: Store | null = null;
  let network: Network | null = null;
  let daemon: Daemon | null = null;
  let history: History | null = null;
  let chats: Chats | null = null;
  let own: OwnTurns | null = null;
  const stops: Array<() => void | Promise<void>> = [];

  try {
    log.info("TokenShare is starting" + details({ version: VERSION, platform: process.platform, arch: process.arch, pid: process.pid }));
    releaseLock = await holdWithRetry(dataDir);
    await refuseBesideOldApp(dataDir);
    store = await Store.open(dataDir, log);
    const identity = await store.identity();
    const toolHome = env.HOME ?? env.USERPROFILE;
    if (options.adoptPath ?? true) {
      await adoptShellPath({ env, home: toolHome, platform: process.platform, log }).catch((error) =>
        log.warn("Couldn't read the shell's PATH", error),
      );
    }
    network =
      (options.network ? await options.network(identity) : null) ??
      (await startIroh({
        secretKey: identity,
        protocols: [ALPN_ACP, ALPN_CONTROL],
        log,
      }));
    const oldBoxes = await listOldBoxes(dataDir);
    if (background) {
      if (oldBoxes.length) {
        log.info("Clearing old session boxes in background" + details({ count: oldBoxes.length }));
        void clearBoxes(dataDir, oldBoxes, stopProcessesIn).catch((error) =>
          log.warn("Couldn't clear old sessions' temporary files", error),
        );
      }
    } else {
      await clearBoxes(dataDir, oldBoxes).catch((error) => log.warn("Couldn't clear old sessions' temporary files", error));
    }
    await prunePictures(dataDir, now()).catch(() => log.warn("Couldn't clear old pictures"));
    history = await History.open(dataDir, { log, now, background });
    chats = await Chats.open(dataDir, { log, now, background });
    const live = new LiveTurns();
    own = await OwnTurns.open(dataDir, { log, now });
    const mine = own;
    let stopping = false;
    const notify = (notice: Notice) => {
      if (stopping || !store!.state.notify) return;
      try {
        options.host.notify?.(notice);
      } catch (error) {
        log.warn("Couldn't show a notification", error);
      }
    };
    const watch = new Watch({ live, history, now, notify });
    const past = history;
    past.fillIn(Object.values(store.state.ledger.records), network.id, (record) => {
      const grant = store!.state.issuedGrants.find((one) => one.id === record.grantId);
      const provider = store!.state.localProviders.find((one) => one.id === grant?.localProviderId || one.displayName === record.providerLabel);
      return { providerId: grant?.localProviderId ?? provider?.id ?? "gone", name: (grant && !grant.direct && grant.borrowerName) || shortName(record.borrowerName) || "Someone" };
    });
    if (background) void past.thinOut();
    const launchers = await writeLaunchers(dataDir, options.host.launcher);
    const connector = launchers.connector;
    const cli = launchers.cli;
    const ownCost = new OwnCost({ dataDir, env, home: toolHome, log, now });
    // Only Claude Code writes down what you spent.
    const ownUses = (providerId: string, from: number, to: number) =>
      store!.state.localProviders.find((one) => one.id === providerId)?.kind === "claudeCode" ? ownCost.between(from, to) : null;
    const turns = new Turns({
      readings: store.quotaReadings,
      ownCost: (providerId, from, to) => ownUses(providerId, from, to)?.reduce((sum, one) => sum + one.usd, 0) ?? null,
      log,
    });
    const quota = new QuotaReader({
      run: defaultRun,
      locations: { cacheDir: t3ProviderCacheDir(env), tempDir: tmpdir() },
      env,
      log,
      findProgram: (name) => findProgram(name, { env, home: toolHome, platform: process.platform }),
      now,
    });
    const sink = {
      readings: store.quotaReadings,
      take: async (providerId: string, reading: QuotaReading): Promise<boolean> => {
        const isClaude = store!.state.localProviders.find((one) => one.id === providerId)?.kind === "claudeCode";
        if (isClaude) await ownCost.refresh();
        if (stopping) return false;
        const { issuedGrants } = store!.state;
        const before = turns.reading(providerId);
        const readAt = Date.parse(reading.checkedAt);
        const parts = turns.countTurns(providerId, readAt);
        const charged = chargedSoFar(issuedGrants);
        const changed = turns.takeReading(providerId, reading, store!.state.issuedGrants, now());
        past.takeReading(providerId, reading, (from, to) => ownUses(providerId, from, to));
        const line = describeReading(providerId, before, reading, parts, charged, issuedGrants);
        if (line) log.info(line);
        if (changed && !stopping) {
          await store!.save().catch((error) => log.warn("Couldn't save what friends used", error));
        }
        return changed;
      },
    };
    let soonTimer: NodeJS.Timeout | undefined;
    const quotasInFlight = new Set<Promise<void>>();
    const refreshQuotasNow = (
      opts: { staleAfterMs?: number; mayProbe?: boolean } = {},
    ): Promise<void> => {
      const work = quota
        .refresh(store!.state.localProviders, sink, {
          staleAfterMs: opts.staleAfterMs ?? STALE_AFTER_MS,
          mayProbe: opts.mayProbe ?? true,
          now: now(),
        })
        .then(() => undefined)
        .finally(() => quotasInFlight.delete(work));
      quotasInFlight.add(work);
      return work;
    };
    const refreshQuotasSoon = () => {
      if (stopping) return;
      const at = quota.refreshSoon(now());
      if (at === null) return;
      if (soonTimer) clearTimeout(soonTimer);
      soonTimer = setTimeout(() => {
        soonTimer = undefined;
        if (stopping) return;
        void refreshQuotasNow({ staleAfterMs: REFRESH_SOON_STALE_MS, mayProbe: true }).catch((error) =>
          log.warn("Checking plan limits failed", error),
        );
      }, Math.max(0, at - now()));
      soonTimer.unref?.();
    };

    let runtime!: Runtime;
    runtime = {
      host: options.host,
      store,
      network,
      log,
      env,
      dataDir,
      connector,
      cli,
      turns,
      quota,
      history: past,
      chats,
      live,
      watch,
      own: mine,
      peer: null as unknown as PeerContext,
      now,
      get daemon(): Daemon {
        if (!daemon) throw new Error("TokenShare is still starting. Try again in a moment.");
        return daemon;
      },
      syncSquads: async (squadId?: string) => {
        try {
          if (squadId) await syncSquad(runtime.peer, squadId);
          else await syncSquads(runtime.peer);
        } catch (error) {
          log.warn("Couldn't tell squads what changed", error);
        }
      },
      refreshQuotasSoon,
      refreshQuotas: refreshQuotasNow,
    };
    const basePeer = peerContextFor(runtime);
    runtime.peer = {
      ...basePeer,
      env,
      turns,
      guardScript: options.host.launcher.guardScript,
      allowLocalRemotes: env.TOKENSHARE_ALLOW_LOCAL_REMOTES === "1",
      history: past,
      chats,
      live,
      notify,
      refreshSoon: () => runtime.refreshQuotasSoon(),
    } as PeerContext;

    startPeer(runtime.peer);
    daemon = await startDaemon({
      store,
      network,
      version: VERSION,
      log,
      own: mine,
      port: options.port,
      now,
      localCommand: (command, args) => runLocalCommand(runtime, command, args),
      pickShare: (entry, skip) => pickDirectShare(runtime, entry, skip),
      afterSession: async (ticket) => {
        await gossipWithTicket(runtime, ticket).catch((error) =>
          log.info(`Couldn't swap usage records after a session: ${error instanceof Error ? error.message : String(error)}`),
        );
      },
    });

    // Point T3 Code's existing entries at where our launchers and port are now.
    if (await isT3SetUp(defaultT3SettingsPath(env))) {
      await refreshT3(runtime).catch((error) => log.warn("Couldn't update T3 Code's settings at startup", error));
    }

    if (background) {
      stops.push(startSyncLoop(runtime.peer, SYNC_EVERY_MS));
      stops.push(spawnHelperUpdates(toolOptions(runtime)));
      const every = (ms: number, work: () => void) => {
        const timer = setInterval(() => {
          try {
            work();
          } catch (error) {
            log.warn("Couldn't check on how your plans are used", error);
          }
        }, ms);
        timer.unref?.();
        stops.push(() => clearInterval(timer));
      };
      every(CHECK_EVERY_MS, () => watch.check());
      const promises = new PromiseWatch(notify);
      every(60_000, () => promises.check(dashboardSnapshot(runtime), now()));
      let quotaStopped = false;
      let quotaTimer: NodeJS.Timeout | undefined;
      const firstQuotaCheck = setTimeout(() => {
        const tick = async () => {
          if (quotaStopped) return;
          await refreshQuotasNow({ mayProbe: true }).catch((error) =>
            log.warn("Checking plan limits failed", error),
          );
          if (!quotaStopped) {
            quotaTimer = setTimeout(() => void tick(), REFRESH_EVERY_MS);
            quotaTimer.unref?.();
          }
        };
        void tick();
      }, 0);
      firstQuotaCheck.unref?.();
      stops.push(() => {
        quotaStopped = true;
        clearTimeout(firstQuotaCheck);
        if (quotaTimer) clearTimeout(quotaTimer);
        if (soonTimer) clearTimeout(soonTimer);
      });
    }

    let shutdownPromise: Promise<void> | null = null;
    const backend: Backend = {
      invoke: async (command, args) => {
        if (stopping) throw new Error("TokenShare is closing.");
        try {
          return await runCommand(runtime, command, args ?? {});
        } catch (error) {
          throw error instanceof Error ? error : new Error(String(error));
        }
      },
      keepRunning: () => store!.state.keepRunning,
      shutdown: () => {
        if (shutdownPromise) return shutdownPromise;
        stopping = true;
        history?.startClosing();
        const open = store?.activeSessions ?? [];
        const closing = "TokenShare is closing" + details({ friendsSessions: open.length, cutOff: open.map((one) => one.sessionId).join(",") || undefined });
        if (open.length) log.warn(closing);
        else log.info(closing);
        shutdownPromise = (async () => {
          for (const stop of stops.splice(0).reverse()) {
            try {
              await stop();
            } catch (error) {
              log.warn("Couldn't stop a background task", error);
            }
          }
          if (daemon) {
            await daemon.close().catch((error) => log.warn("Couldn't close the local daemon", error));
            daemon = null;
          }
          if (store) await closeSessions(store).catch((error) => log.warn("Couldn't end friends' sessions cleanly", error));
          if (network) {
            await network.close().catch((error) => log.warn("Couldn't close the network", error));
            network = null;
          }
          if (quotasInFlight.size > 0) {
            await withTimeout(Promise.allSettled([...quotasInFlight]), 3000, "Quota refresh took too long").catch(() => {});
          }
          await chats?.close().catch(() => log.warn("Couldn't save friends' chats on the way out"));
          await own?.close();
          await history?.close().catch((error) => log.warn("Couldn't save the history on the way out", error));
          if (store) {
            await store.save().catch((error) => log.warn("Couldn't save settings on the way out", error));
          }
          if (releaseLock) {
            await releaseLock().catch((error) => log.warn("Couldn't release the folder", error));
            releaseLock = null;
          }
        })();
        return shutdownPromise;
      },
    };
    options.onStart?.(runtime);
    return backend;
  } catch (error) {
    log.error("TokenShare couldn't start", error);
    for (const stop of stops.splice(0).reverse()) {
      try {
        await stop();
      } catch {
        // Best-effort cleanup after startup failure.
      }
    }
    await daemon?.close().catch(() => {});
    await network?.close().catch(() => {});
    await chats?.close().catch(() => {});
    await own?.close().catch(() => {});
    await history?.close().catch(() => {});
    if (releaseLock) await releaseLock().catch(() => {});
    throw error;
  }
}
