// Puts the narrow bridge the UI talks to on `window.tokenshare`.
import { contextBridge, ipcRenderer } from "electron";
import type { DesktopBridge } from "../src/lib/api";
import type { NoticeAbout, UpdateProgress } from "../src/types";

const IPC_CHANNEL = "tokenshare:invoke";
const NOTICE_CHANNEL = "tokenshare:notice";
const UPDATE_PROGRESS_CHANNEL = "tokenshare:update-progress";
const LOG_CHANNEL = "tokenshare:client-log";

type Reply = Awaited<ReturnType<DesktopBridge["invoke"]>>;

function isReply(value: unknown): value is Reply {
  if (!value || typeof value !== "object" || !("ok" in value)) return false;
  const reply = value as { ok?: unknown; error?: unknown };
  return reply.ok === true || (reply.ok === false && typeof reply.error === "string");
}

const bridge: DesktopBridge = {
  async invoke(command, args) {
    try {
      const reply: unknown = await ipcRenderer.invoke(IPC_CHANNEL, command, args);
      if (isReply(reply)) return reply;
      return { ok: false, error: "TokenShare gave an unexpected answer." };
    } catch {
      return { ok: false, error: "TokenShare couldn't answer that request. Try again in a moment." };
    }
  },
  log(entries) {
    try {
      ipcRenderer.send(LOG_CHANNEL, entries);
    } catch {
      // Never break the UI because logging failed.
    }
  },
  onNotice(open) {
    // Only what it is about gets through, not Electron's event.
    const listener = (_event: unknown, about: NoticeAbout) => open(about);
    ipcRenderer.on(NOTICE_CHANNEL, listener);
    return () => ipcRenderer.removeListener(NOTICE_CHANNEL, listener);
  },
  onUpdateProgress(onProgress) {
    const listener = (_event: unknown, progress: UpdateProgress) => onProgress(progress);
    ipcRenderer.on(UPDATE_PROGRESS_CHANNEL, listener);
    return () => ipcRenderer.removeListener(UPDATE_PROGRESS_CHANNEL, listener);
  },
};

contextBridge.exposeInMainWorld("tokenshare", bridge);
