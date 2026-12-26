// The Electron shell around the backend: one window, a tray icon, close-to-tray,
// single-instance and start-with-the-computer, matching the old Tauri app.
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  Notification,
  session,
  shell,
  Tray,
  type IpcMainInvokeEvent,
  type MenuItemConstructorOptions,
  type WebContents,
} from "electron";
import { autoUpdater } from "electron-updater";
import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startBackend } from "../backend/backend";
import type { Backend, Host, Launcher, Notice } from "../backend/host";
import { createLog } from "../backend/log";
import { defaultDataDir } from "../backend/store";
import { errorText } from "../backend/util";
import { createUpdates } from "./updates";

const APP_ID = "dev.tokenshare.app";
const HIDDEN = "--hidden";
const IPC_CHANNEL = "tokenshare:invoke";
const NOTICE_CHANNEL = "tokenshare:notice";

const dataDir = defaultDataDir(process.env);
const logPath = join(dataDir, "logs", "tokenshare.log");
const log = createLog(logPath, !app.isPackaged);

const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "connect-src 'none'",
  "object-src 'none'",
  "media-src 'none'",
  "worker-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let backend: Backend | null = null;
let appPageFile: string | null = null;
let quitting = false;
let stopped = false;
let showRequested = false;
let windowFailureReported = false;

process.on("uncaughtException", (error) => {
  log.error("Unexpected error", error);
  if (quitting || stopped) return;
  dialog.showErrorBox("TokenShare hit an unexpected error", `${errorText(error)}\n\nThe log is at ${logPath}`);
  app.exit(1);
});
process.on("unhandledRejection", (reason) => {
  log.error("Unhandled promise rejection", reason);
});

// TOKENSHARE_HOME moves Electron's own data too, so test copies can run side by side.
const tokenShareHome = process.env.TOKENSHARE_HOME;
if (tokenShareHome) {
  const userData = resolve(tokenShareHome, "electron");
  mkdirSync(userData, { recursive: true });
  app.setPath("userData", userData);
}
app.setAppUserModelId(APP_ID);

function isAppPage(rawUrl: string): boolean {
  if (!appPageFile) return false;
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  if (url.protocol !== "file:" || url.host) return false;
  let path: string;
  try {
    path = fileURLToPath(url);
  } catch {
    return false;
  }
  const actual = resolve(path);
  const expected = resolve(appPageFile);
  return process.platform === "win32" ? actual.toLowerCase() === expected.toLowerCase() : actual === expected;
}

function openExternalHttps(rawUrl: string): void {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return;
  }
  if (url.protocol !== "https:") return;
  void shell.openExternal(url.href).catch((error) => log.warn("Couldn't open a link in the browser", error));
}

function appIconPath(): string {
  return app.isPackaged ? join(process.resourcesPath, "icon.png") : join(app.getAppPath(), "build", "icon.png");
}

function showWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    showRequested = true;
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

/** Held on to until they are gone, or a click on one could be lost. */
const notifications = new Set<Notification>();
const MOST_NOTIFICATIONS = 20;

function notify({ title, body, about }: Notice): void {
  if (quitting || stopped || !Notification.isSupported()) return;
  const notification = new Notification({ title, body, ...(process.platform === "darwin" ? {} : { icon: appIconPath() }) });
  notifications.add(notification);
  for (const old of notifications) {
    if (notifications.size <= MOST_NOTIFICATIONS) break;
    notifications.delete(old);
  }
  notification.on("click", () => {
    notifications.delete(notification);
    showWindow();
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(NOTICE_CHANNEL, about);
  });
  notification.on("failed", (_event, error) => {
    notifications.delete(notification);
    log.warn(`Couldn't show a notification: ${error}`);
  });
  notification.show();
}

function createAutostart(): { get(): boolean; set(on: boolean): void } {
  const read = () =>
    process.platform === "win32"
      ? app.getLoginItemSettings({ path: process.execPath, args: [HIDDEN] }).openAtLogin
      : app.getLoginItemSettings().openAtLogin;
  return {
    get() {
      try {
        return read();
      } catch (error) {
        log.warn("Couldn't check whether TokenShare starts with the computer", error);
        return false;
      }
    },
    set(on) {
      const message = on
        ? "TokenShare couldn't turn on starting with the computer."
        : "TokenShare couldn't turn off starting with the computer.";
      try {
        // Write the entry even when it looks enabled, so a moved or upgraded app repairs a stale path.
        if (process.platform === "win32") app.setLoginItemSettings({ openAtLogin: on, path: process.execPath, args: [HIDDEN] });
        else app.setLoginItemSettings({ openAtLogin: on });
        if (read() !== on) throw new Error(message);
      } catch (error) {
        log.warn("Couldn't change whether TokenShare starts with the computer", error);
        throw new Error(message);
      }
    },
  };
}

function configureSession(): void {
  const ses = session.defaultSession;
  ses.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        "Content-Security-Policy": [CSP],
      },
    });
  });
  ses.webRequest.onBeforeRequest((details, callback) => {
    const url = details.url;
    const allowed =
      url.startsWith("file://") ||
      url.startsWith("data:") ||
      url.startsWith("blob:") ||
      url.startsWith("devtools://") ||
      url.startsWith("chrome://") ||
      url.startsWith("chrome-extension://");
    callback({ cancel: !allowed });
  });
  const allowedPermissions = new Set(["clipboard-read", "clipboard-sanitized-write"]);
  const isOurContents = (contents: WebContents | null) =>
    !!mainWindow && !mainWindow.isDestroyed() && contents === mainWindow.webContents;
  ses.setPermissionRequestHandler((contents, permission, callback) => {
    callback(isOurContents(contents) && allowedPermissions.has(permission));
  });
  ses.setPermissionCheckHandler((contents, permission) => isOurContents(contents) && allowedPermissions.has(permission));
  ses.on("will-download", (event) => event.preventDefault());
}

function isTrustedSender(event: IpcMainInvokeEvent): boolean {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  const contents = mainWindow.webContents;
  if (event.sender !== contents || contents.isDestroyed()) return false;
  const frame = event.senderFrame;
  if (!frame || frame.frameTreeNodeId !== contents.mainFrame.frameTreeNodeId) return false;
  return isAppPage(frame.url);
}

type InvokeReply = { ok: true; result: unknown } | { ok: false; error: string };

async function handleInvoke(event: IpcMainInvokeEvent, command: unknown, args: unknown): Promise<InvokeReply> {
  if (!isTrustedSender(event)) return { ok: false, error: "This page only works inside the TokenShare desktop app." };
  if (typeof command !== "string" || command.length > 64 || !/^[a-z][a-z0-9_]*$/.test(command)) {
    return { ok: false, error: "That request isn't valid." };
  }
  if (args !== undefined && args !== null && (typeof args !== "object" || Array.isArray(args))) {
    return { ok: false, error: "That request isn't valid." };
  }
  // The window's frame is Electron's, so the backend has no part in it.
  if (command === "set_theme") {
    const theme = (args as { theme?: unknown } | null | undefined)?.theme;
    if (theme !== "system" && theme !== "light" && theme !== "dark") return { ok: false, error: "That request isn't valid." };
    nativeTheme.themeSource = theme;
    return { ok: true, result: null };
  }
  if (!backend) return { ok: false, error: "TokenShare is still starting. Try again in a moment." };
  try {
    const result = await backend.invoke(command, args == null ? undefined : (args as Record<string, unknown>));
    return { ok: true, result: result === undefined ? null : result };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, error: message || "TokenShare couldn't finish that request." };
  }
}

function hardenWebContents(contents: WebContents): void {
  contents.setWindowOpenHandler(({ url }) => {
    openExternalHttps(url);
    return { action: "deny" };
  });
  const guard = (event: { url: string; preventDefault(): void }) => {
    if (isAppPage(event.url)) return;
    event.preventDefault();
    openExternalHttps(event.url);
  };
  contents.on("will-navigate", guard);
  contents.on("will-redirect", guard);
  contents.on("will-frame-navigate", guard);
  contents.on("will-attach-webview", (event) => event.preventDefault());
}

function createApplicationMenu(): void {
  if (process.platform !== "darwin") {
    Menu.setApplicationMenu(null);
    return;
  }
  const template: MenuItemConstructorOptions[] = [
    {
      label: "TokenShare",
      submenu: [
        { role: "about" },
        { type: "separator" },
        { role: "hide" },
        { role: "hideOthers" },
        { role: "unhide" },
        { type: "separator" },
        { role: "quit" },
      ],
    },
    {
      label: "Edit",
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "selectAll" },
      ],
    },
    {
      label: "Window",
      submenu: [{ role: "minimize" }, { role: "zoom" }, { role: "front" }],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createTray(): void {
  const iconPath = appIconPath();
  const size = process.platform === "darwin" ? 18 : 16;
  const image = nativeImage.createFromPath(iconPath).resize({ width: size, height: size });
  if (image.isEmpty()) throw new Error(`The app icon is missing at ${iconPath}.`);
  const created = new Tray(image);
  tray = created;
  created.setToolTip("TokenShare");
  const menu = Menu.buildFromTemplate([
    { label: "Open TokenShare", click: () => showWindow() },
    { label: "Quit", click: () => app.quit() },
  ]);
  created.setContextMenu(menu);
  if (process.platform !== "darwin") created.on("click", () => showWindow());
}

function windowLoadFailed(message: string): void {
  if (windowFailureReported || quitting || stopped) return;
  windowFailureReported = true;
  log.error(message);
  dialog.showErrorBox("TokenShare couldn't open its window", `${message}\n\nThe log is at ${logPath}`);
  app.quit();
}

function createWindow(preloadPath: string, indexHtml: string, startHidden: boolean): void {
  const win = new BrowserWindow({
    width: 980,
    height: 680,
    minWidth: 780,
    minHeight: 540,
    title: "TokenShare",
    show: false,
    resizable: true,
    autoHideMenuBar: true,
    ...(process.platform !== "darwin" ? { icon: appIconPath() } : {}),
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      devTools: !app.isPackaged,
    },
  });
  mainWindow = win;
  const contents = win.webContents;
  hardenWebContents(contents);

  win.on("close", (event) => {
    if (quitting || stopped) return;
    let keepRunning = false;
    try {
      keepRunning = backend?.keepRunning() ?? false;
    } catch (error) {
      log.warn("Couldn't tell whether TokenShare should keep running", error);
    }
    if (keepRunning) {
      event.preventDefault();
      win.hide();
    }
  });
  win.on("closed", () => {
    if (mainWindow === win) mainWindow = null;
  });
  win.once("ready-to-show", () => {
    if (!startHidden || showRequested) {
      showRequested = false;
      showWindow();
    }
  });
  contents.on("did-fail-load", (_event, errorCode, errorDescription, _validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) return;
    windowLoadFailed(`TokenShare couldn't open its window (${errorDescription || `error ${errorCode}`}).`);
  });
  contents.on("render-process-gone", (_event, details) => {
    if (details.reason === "clean-exit") return;
    windowLoadFailed(`TokenShare's window stopped working (${details.reason}). Reopen TokenShare to try again.`);
  });
  contents.on("preload-error", (_event, failedPath, error) => {
    log.error(`Couldn't load the preload script at ${failedPath}`, error);
    windowLoadFailed("TokenShare couldn't connect its window to its backend.");
  });
  void win.loadFile(indexHtml).catch((error) => {
    windowLoadFailed(`TokenShare couldn't open its window: ${errorText(error)}`);
  });
}

/** Does what quitting does, ahead of the installer closing the app. */
async function stopForUpdate(): Promise<void> {
  quitting = true;
  try {
    await backend?.shutdown();
  } catch (error) {
    log.warn("TokenShare didn't shut down cleanly", error);
  }
  backend = null;
  stopped = true;
  tray?.destroy();
  tray = null;
}

async function startApp(): Promise<void> {
  const appPath = app.getAppPath();
  const launcher: Launcher = {
    nodeExec: process.execPath,
    env: {
      ELECTRON_RUN_AS_NODE: "1",
      ...(process.env.TOKENSHARE_HOME ? { TOKENSHARE_HOME: resolve(dataDir) } : {}),
    },
    shimScript: join(appPath, "dist-app", "shim.cjs"),
    guardScript: join(appPath, "dist-app", "guard.cjs"),
    cliScript: join(appPath, "dist-app", "cli.cjs"),
  };
  const updates = app.isPackaged
    ? createUpdates({
        platform: process.platform,
        currentVersion: app.getVersion(),
        log,
        updater: () => autoUpdater,
        fetch,
        openExternal: (url) => shell.openExternal(url),
        stopApp: stopForUpdate,
        relaunch: () => {
          app.relaunch();
          app.quit();
        },
      })
    : null;
  const host: Host = { launcher, notify, autostart: app.isPackaged ? createAutostart() : null, updates };
  const indexHtml = join(appPath, "dist", "index.html");
  const preloadPath = join(appPath, "dist-app", "preload.cjs");
  if (!existsSync(indexHtml)) throw new Error(`TokenShare's window files are missing at ${indexHtml}. Run "npm run build" first.`);
  if (!existsSync(preloadPath)) throw new Error(`TokenShare's preload script is missing at ${preloadPath}. Run "npm run build" first.`);
  appPageFile = indexHtml;

  let startHidden = process.argv.includes(HIDDEN);
  if (!startHidden && process.platform === "darwin") {
    try {
      startHidden = app.getLoginItemSettings().wasOpenedAtLogin;
    } catch (error) {
      log.warn("Couldn't tell whether TokenShare opened at login", error);
    }
  }

  backend = await startBackend({ host, dataDir: resolve(dataDir) });
  configureSession();
  ipcMain.handle(IPC_CHANNEL, handleInvoke);
  createApplicationMenu();
  createTray();
  createWindow(preloadPath, indexHtml, startHidden);
}

async function runStartup(): Promise<void> {
  try {
    await startApp();
  } catch (error) {
    log.error("TokenShare couldn't start", error);
    const detail = errorText(error) || "Something went wrong while starting TokenShare.";
    if (backend) {
      try {
        await backend.shutdown();
      } catch (shutdownError) {
        log.warn("TokenShare didn't shut down cleanly", shutdownError);
      }
      backend = null;
    }
    tray?.destroy();
    tray = null;
    dialog.showErrorBox("TokenShare couldn't start", `${detail}\n\nThe log is at ${logPath}`);
    app.exit(1);
  }
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", (_event, argv) => {
    // Starting again with --hidden (for example from a shortcut or login item) must not pop the window up.
    if (!argv.includes(HIDDEN)) showWindow();
  });
  app.on("activate", () => showWindow());
  app.on("window-all-closed", () => {
    if (!quitting) app.quit();
  });
  app.on("before-quit", (event) => {
    if (stopped) return;
    event.preventDefault();
    if (quitting) return;
    quitting = true;
    void (async () => {
      const current = backend;
      backend = null;
      try {
        await current?.shutdown();
      } catch (error) {
        log.warn("TokenShare didn't shut down cleanly", error);
      }
      stopped = true;
      tray?.destroy();
      tray = null;
      app.quit();
    })();
  });
  void app.whenReady().then(runStartup);
}
