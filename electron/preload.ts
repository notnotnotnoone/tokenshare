// Puts the narrow bridge the UI talks to on `window.tokenshare`.
import { contextBridge, ipcRenderer } from "electron";
import type { DesktopBridge } from "../src/lib/api";

const IPC_CHANNEL = "tokenshare:invoke";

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
};

contextBridge.exposeInMainWorld("tokenshare", bridge);
