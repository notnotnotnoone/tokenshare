import { describe, expect, it } from "vitest";
import { silentLog } from "../backend/log";
import { createUpdates, type UpdateDeps, type Updater } from "./updates";

function fakeUpdater(over: { version?: string | null; checkError?: Error; downloadError?: Error; installError?: "now" | "later"; percents?: number[]; events?: string[] } = {}) {
  const events = over.events ?? [];
  let onError: ((error: Error) => void) | null = null;
  let onProgress: ((info: { percent?: number }) => void) | null = null;
  const updater: Updater = {
    autoDownload: true,
    autoInstallOnAppQuit: true,
    logger: null,
    async checkForUpdates() {
      events.push("check");
      if (over.checkError) throw over.checkError;
      const version = over.version === undefined ? "0.4.2" : over.version;
      return version ? { isUpdateAvailable: true, updateInfo: { version } } : { isUpdateAvailable: false, updateInfo: { version: "0.4.1" } };
    },
    async downloadUpdate() {
      events.push("download");
      for (const percent of over.percents ?? []) onProgress?.({ percent });
      if (over.downloadError) throw over.downloadError;
    },
    quitAndInstall(isSilent, isForceRunAfter) {
      events.push(`install ${isSilent} ${isForceRunAfter}`);
      const fail = () => onError?.(new Error("no installer"));
      if (over.installError === "now") fail();
      if (over.installError === "later") process.nextTick(fail);
    },
    on(event: "error" | "download-progress", listener: ((error: Error) => void) | ((info: { percent?: number }) => void)) {
      if (event === "error") onError = listener as (error: Error) => void;
      if (event === "download-progress") onProgress = listener as (info: { percent?: number }) => void;
    },
    once(_event, listener) {
      onError = listener;
    },
  };
  return { updater, events };
}

function make(platform: NodeJS.Platform, over: Partial<Omit<UpdateDeps, "updater">> & { updater?: Updater } = {}, events: string[] = []) {
  const { updater, ...rest } = over;
  return createUpdates({
    platform,
    currentVersion: "0.4.1",
    log: silentLog,
    updater: () => updater ?? fakeUpdater({ events }).updater,
    fetch: async () => {
      throw new Error("offline");
    },
    openExternal: async (url) => void events.push(`open ${url}`),
    stopApp: async () => void events.push("stop"),
    relaunch: () => void events.push("relaunch"),
    ...rest,
  });
}

const coded = (code: string) => Object.assign(new Error(code), { code });

describe("updates on Windows", () => {
  it("offers a newer release without downloading it", async () => {
    const { updater, events } = fakeUpdater();
    const updates = make("win32", { updater })!;
    expect(await updates.check()).toEqual({ version: "0.4.2", install: "app" });
    expect(events).toEqual(["check"]);
    expect(updater.autoDownload).toBe(false);
    expect(updater.autoInstallOnAppQuit).toBe(false);
  });

  it("says nothing when this is the newest, or the release has no feed yet", async () => {
    expect(await make("win32", { updater: fakeUpdater({ version: null }).updater })!.check()).toBeNull();
    for (const code of ["ERR_UPDATER_CHANNEL_FILE_NOT_FOUND", "ERR_UPDATER_NO_PUBLISHED_VERSIONS"]) {
      expect(await make("win32", { updater: fakeUpdater({ checkError: coded(code) }).updater })!.check()).toBeNull();
    }
  });

  it("reports a failed check in words a person can act on", async () => {
    const updater = fakeUpdater({ checkError: coded("ERR_UPDATER_LATEST_VERSION_NOT_FOUND") }).updater;
    await expect(make("win32", { updater })!.check()).rejects.toThrow("Couldn't check for updates. Check your connection and try again.");
  });

  it("downloads, stops TokenShare, then installs and reopens", async () => {
    const events: string[] = [];
    const seen: Array<{ stage: string; percent: number | null }> = [];
    await make(
      "win32",
      {
        updater: fakeUpdater({ events, percents: [12.4, 88.7, 100] }).updater,
        onProgress: (p) => seen.push(p),
      },
      events,
    )!.install();
    expect(events).toEqual(["check", "download", "stop", "install true true"]);
    expect(seen).toEqual([
      { stage: "checking", percent: null },
      { stage: "downloading", percent: 0 },
      { stage: "downloading", percent: 12 },
      { stage: "downloading", percent: 89 },
      { stage: "downloading", percent: 100 },
      { stage: "installing", percent: null },
    ]);
  });

  it("installs once however often it is asked", async () => {
    const events: string[] = [];
    const updates = make("win32", { updater: fakeUpdater({ events }).updater }, events)!;
    await Promise.all([updates.install(), updates.install()]);
    expect(events.filter((e) => e === "download")).toHaveLength(1);
  });

  it("leaves TokenShare running when the download fails", async () => {
    const events: string[] = [];
    const updates = make("win32", { updater: fakeUpdater({ events, downloadError: new Error("sha512 mismatch") }).updater }, events)!;
    await expect(updates.install()).rejects.toThrow("The update didn't install, so you still have the old version.");
    expect(events).toEqual(["check", "download"]);
  });

  it("can try again after a failed download", async () => {
    const events: string[] = [];
    const updates = make("win32", { updater: fakeUpdater({ events, downloadError: new Error("reset") }).updater }, events)!;
    await expect(updates.install()).rejects.toThrow();
    await expect(updates.install()).rejects.toThrow();
    expect(events.filter((e) => e === "download")).toHaveLength(2);
  });

  it("doesn't stop TokenShare when there is nothing newer", async () => {
    const events: string[] = [];
    const updates = make("win32", { updater: fakeUpdater({ events, version: null }).updater }, events)!;
    await expect(updates.install()).rejects.toThrow("You already have the newest version.");
    expect(events).toEqual(["check"]);
  });

  it("reopens TokenShare if the installer can't be started", async () => {
    const events: string[] = [];
    await make("win32", { updater: fakeUpdater({ events, installError: "now" }).updater }, events)!.install();
    expect(events).toEqual(["check", "download", "stop", "install true true", "relaunch"]);
  });

  it("reopens TokenShare if Windows only refuses the installer a moment later", async () => {
    const events: string[] = [];
    await make("win32", { updater: fakeUpdater({ events, installError: "later" }).updater }, events)!.install();
    await new Promise((resolve) => setImmediate(resolve));
    expect(events).toEqual(["check", "download", "stop", "install true true", "relaunch"]);
  });

  it("still reopens TokenShare if check() runs while quitAndInstall is in progress", async () => {
    const events: string[] = [];
    let releaseInstall!: () => void;
    const waitInstall = new Promise<void>((resolve) => (releaseInstall = resolve));
    let onError: ((error: Error) => void) | null = null;
    const updater: Updater = {
      autoDownload: true,
      autoInstallOnAppQuit: true,
      logger: null,
      async checkForUpdates() {
        events.push("check");
        return { isUpdateAvailable: true, updateInfo: { version: "0.4.2" } };
      },
      async downloadUpdate() {
        events.push("download");
      },
      quitAndInstall() {
        events.push("install");
        void waitInstall.then(() => onError?.(new Error("no installer")));
      },
      on(event, listener) {
        if (event === "error") onError = listener as (error: Error) => void;
      },
      once(_event, listener) {
        onError = listener;
      },
    };
    const updates = make("win32", { updater }, events)!;
    await updates.install();
    await updates.check();
    releaseInstall();
    await new Promise((resolve) => setImmediate(resolve));
    expect(events).toContain("relaunch");
  });
});

describe("updates on a Mac", () => {
  const release = (tag: string, files = [`TokenShare-${tag.slice(1)}-arm64.dmg`]) => async () =>
    new Response(JSON.stringify({ tag_name: tag, html_url: "https://evil.example/", assets: files.map((name) => ({ name })) }));

  it("offers the release page and installs nothing", async () => {
    const events: string[] = [];
    const updates = make("darwin", { fetch: release("v0.4.2") }, events)!;
    expect(await updates.check()).toEqual({ version: "0.4.2", install: "page" });
    await updates.install();
    expect(events).toEqual(["open https://github.com/notnotnotnoone/tokenshare/releases/tag/v0.4.2"]);
  });

  it("says nothing about the same or an older version, or one whose .dmg isn't up yet", async () => {
    for (const fetch of [release("v0.4.1"), release("v0.3.0"), release("v0.4.2", []), async () => new Response("", { status: 404 })]) {
      expect(await make("darwin", { fetch })!.check()).toBeNull();
    }
  });

  it("compares versions by number", async () => {
    expect(await make("darwin", { fetch: release("v0.10.0") })!.check()).toEqual({ version: "0.10.0", install: "page" });
  });

  it("ignores a tag that isn't a version", async () => {
    expect(await make("darwin", { fetch: release("v9.9.9/../../../evil") })!.check()).toBeNull();
  });

  it("reports a failed check in words a person can act on", async () => {
    await expect(make("darwin")!.check()).rejects.toThrow("Couldn't check for updates.");
    await expect(make("darwin", { fetch: async () => new Response("", { status: 403 }) })!.check()).rejects.toThrow("Couldn't check for updates.");
  });
});

it("has no updates anywhere else", () => {
  expect(make("linux")).toBeNull();
});
