// Several TokenShare computers in one process for the app action tests.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { silentLog, type Log } from "../log";
import { memoryHub } from "../net/memory";
import { answerControl } from "../peer/serve";
import { Store } from "../store";
import type { QuotaReading } from "../types";
import { ALPN_CONTROL } from "../wire";
import type { AppContext } from "./context";

export const NOW = 1_800_000_000_000;

export interface WindowInput {
  id: string;
  label?: string;
  usedPercent: number;
  resetsAt?: number | string | null;
}

export interface Computer extends AppContext {
  time: number;
  readonly t3: { settingsPath: string; shimPath: string; dir: string } | null;
  advance(ms: number): void;
  setReading(providerId: string, windows: WindowInput[], at?: number): QuotaReading;
}

export function world() {
  const hub = memoryHub();
  const dirs: string[] = [];
  const peers: Array<{ close(): Promise<void> }> = [];
  return {
    async computer(
      name: string,
      options: { t3?: boolean; log?: Log } = {},
    ): Promise<Computer> {
      const dir = await mkdtemp(join(tmpdir(), "ts-app-"));
      dirs.push(dir);
      const store = await Store.open(dir);
      store.state.displayName = name;
      const network = hub.peer();
      peers.push(network);
      let t3: Computer["t3"] = null;
      if (options.t3) {
        const t3dir = join(dir, "t3");
        await mkdir(join(t3dir, "userdata"), { recursive: true });
        const shimPath = join(t3dir, "tokenshare-shim.cmd");
        await writeFile(shimPath, "#!/bin/sh\n");
        t3 = {
          settingsPath: join(t3dir, "userdata", "settings.json"),
          shimPath,
          dir: t3dir,
        };
      }
      const computer: Computer = {
        store,
        network,
        log: options.log ?? silentLog,
        now: () => computer.time,
        time: NOW,
        t3,
        ...(t3 ? { t3SettingsPath: t3.settingsPath, shimPath: t3.shimPath } : {}),
        advance(ms: number) {
          computer.time += ms;
        },
        setReading(providerId, windows, at = computer.time) {
          const reading: QuotaReading = {
            source: "cli",
            checkedAt: new Date(at).toISOString(),
            windows: windows.map((window) => ({
              id: window.id,
              label: window.label ?? window.id,
              usedPercent: window.usedPercent,
              resetsAt:
                window.resetsAt == null
                  ? null
                  : typeof window.resetsAt === "number"
                    ? new Date(window.resetsAt).toISOString()
                    : window.resetsAt,
            })),
          };
          store.quotaReadings.set(providerId, reading);
          return reading;
        },
      };
      network.listen({ [ALPN_CONTROL]: (channel) => answerControl(channel, computer) });
      return computer;
    },
    async cleanUp() {
      await Promise.all(peers.splice(0).map((network) => network.close().catch(() => {})));
      await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
    },
  };
}

/** A standard Claude Code reading: 5-hour session and weekly windows with future resets. */
export function claudeReading(
  computer: Computer,
  now = computer.time,
  overrides: { sessionUsed?: number; weeklyUsed?: number; sessionResetIn?: number; weeklyResetIn?: number } = {},
) {
  const hour = 3600_000;
  const day = 24 * hour;
  return computer.setReading(
    "claude-code",
    [
      {
        id: "five_hour",
        label: "Session",
        usedPercent: overrides.sessionUsed ?? 10,
        resetsAt: now + (overrides.sessionResetIn ?? 3 * hour),
      },
      {
        id: "seven_day",
        label: "Weekly",
        usedPercent: overrides.weeklyUsed ?? 20,
        resetsAt: now + (overrides.weeklyResetIn ?? 7 * day),
      },
    ],
    now,
  );
}
