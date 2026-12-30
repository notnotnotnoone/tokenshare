// Finds and installs new releases. Where they come from is fixed here: the window can't choose.
import type { Updates } from "../backend/host";
import type { Log } from "../backend/log";
import type { UpdateProgress } from "../src/types";

const REPOSITORY = "notnotnotnoone/tokenshare";
const LATEST = `https://api.github.com/repos/${REPOSITORY}/releases/latest`;
const VERSION_TAG = /^v?(\d+)\.(\d+)\.(\d+)$/;
/** A release has no feed until CI has uploaded it, and older ones never had one. */
const NOTHING_YET = new Set(["ERR_UPDATER_CHANNEL_FILE_NOT_FOUND", "ERR_UPDATER_NO_PUBLISHED_VERSIONS"]);
const CHECK_FAILED = "Couldn't check for updates. Check your connection and try again.";
const NOT_INSTALLED = "The update didn't install, so you still have the old version. Try again in a moment.";

/** The part of electron-updater's `autoUpdater` used here. */
export interface Updater {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  logger: unknown;
  checkForUpdates(): Promise<{ isUpdateAvailable: boolean; updateInfo: { version: string } } | null>;
  downloadUpdate(): Promise<unknown>;
  quitAndInstall(isSilent: boolean, isForceRunAfter: boolean): void;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "download-progress", listener: (info: { percent?: number }) => void): unknown;
  once(event: "error", listener: (error: Error) => void): unknown;
}

export interface UpdateDeps {
  platform: NodeJS.Platform;
  currentVersion: string;
  log: Log;
  updater: () => Updater;
  fetch: typeof fetch;
  openExternal: (url: string) => Promise<unknown>;
  /** Shuts everything down so the installer can replace it. */
  stopApp: () => Promise<void>;
  /** Starts TokenShare again if the installer couldn't take over. */
  relaunch: () => void;
  /** Reports download and install progress to the window. */
  onProgress?: (progress: UpdateProgress) => void;
}

export function createUpdates(deps: UpdateDeps): Updates | null {
  if (deps.platform === "win32") return installer(deps);
  // The Mac app is only ad-hoc signed, so it can't replace itself.
  if (deps.platform === "darwin") return releasePage(deps);
  return null;
}

function installer({ log, updater: load, stopApp, relaunch, onProgress }: UpdateDeps): Updates {
  const updater = load();
  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = false;
  updater.logger = {
    info: (message: unknown) => log.info(String(message)),
    warn: (message: unknown) => log.warn(String(message)),
    error: (message: unknown) => log.warn(String(message)),
  };
  let activeReopen: ((error: unknown) => void) | null = null;
  let installing = false;
  // Keep a persistent listener so failed checks/downloads don't trigger uncaughtException.
  updater.on("error", (error) => {
    if (activeReopen) activeReopen(error);
    else log.warn("Updater error", error);
  });
  updater.on("download-progress", (info) => {
    const raw = typeof info?.percent === "number" && Number.isFinite(info.percent) ? info.percent : 0;
    onProgress?.({ stage: "downloading", percent: Math.max(0, Math.min(100, Math.round(raw))) });
  });

  async function newer(): Promise<string | null> {
    try {
      const found = await updater.checkForUpdates();
      return found?.isUpdateAvailable ? found.updateInfo.version : null;
    } catch (error) {
      if (NOTHING_YET.has((error as { code?: string }).code ?? "")) return null;
      throw error;
    }
  }

  async function run(): Promise<void> {
    let version: string | null;
    try {
      onProgress?.({ stage: "checking", percent: null });
      version = await newer();
      if (version) {
        onProgress?.({ stage: "downloading", percent: 0 });
        await updater.downloadUpdate();
      }
    } catch (error) {
      log.warn("Couldn't download the update", error);
      throw new Error(NOT_INSTALLED);
    }
    if (!version) throw new Error("You already have the newest version.");
    onProgress?.({ stage: "installing", percent: null });
    installing = true;
    await stopApp();
    let reopening = false;
    const reopen = (error: unknown) => {
      if (reopening) return;
      reopening = true;
      installing = false;
      activeReopen = null;
      log.warn("Couldn't start the installer", error);
      relaunch();
    };
    activeReopen = reopen;
    try {
      updater.quitAndInstall(true, true);
    } catch (error) {
      reopen(error);
    }
  }

  let running: Promise<void> | null = null;
  return {
    async check() {
      if (!installing) activeReopen = null;
      try {
        const version = await newer();
        return version ? { version, install: "app" } : null;
      } catch (error) {
        log.warn("Couldn't check for updates", error);
        throw new Error(CHECK_FAILED);
      }
    },
    install() {
      running ??= run().finally(() => {
        running = null;
      });
      return running;
    },
  };
}

function releasePage({ log, currentVersion, fetch, openExternal }: UpdateDeps): Updates {
  async function newer(): Promise<string | null> {
    try {
      const response = await fetch(LATEST, { headers: { Accept: "application/vnd.github+json" }, signal: AbortSignal.timeout(15_000) });
      if (response.status === 404) return null;
      if (!response.ok) throw new Error(`GitHub answered ${response.status}`);
      const release = (await response.json()) as { tag_name?: unknown; assets?: { name?: unknown }[] };
      const tag = typeof release.tag_name === "string" ? release.tag_name : "";
      // Not offered until CI has uploaded the Mac download.
      const built = !!release.assets?.some((asset) => String(asset.name).endsWith(".dmg"));
      return built && isNewer(tag, currentVersion) ? tag.replace(/^v/, "") : null;
    } catch (error) {
      log.warn("Couldn't check for updates", error);
      throw new Error(CHECK_FAILED);
    }
  }

  return {
    async check() {
      const version = await newer();
      return version ? { version, install: "page" } : null;
    },
    async install() {
      const version = await newer();
      if (!version) throw new Error("You already have the newest version.");
      await openExternal(`https://github.com/${REPOSITORY}/releases/tag/v${version}`);
    },
  };
}

function isNewer(tag: string, than: string): boolean {
  const a = VERSION_TAG.exec(tag);
  const b = VERSION_TAG.exec(than);
  if (!a || !b) return false;
  for (let i = 1; i <= 3; i++) {
    if (Number(a[i]) !== Number(b[i])) return Number(a[i]) > Number(b[i]);
  }
  return false;
}
