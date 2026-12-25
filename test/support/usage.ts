// Writes the plan-limit snapshot T3 Code keeps for a provider, in the temp T3CODE_HOME.
import { promises as fs } from "node:fs";
import { join } from "node:path";

export interface UsageSnapshot {
  usedPercent: number;
  window?: "session" | "weekly";
  checkedAt?: number;
  resetsAt?: number;
}

export async function writeT3Usage(
  t3Home: string,
  driver: "opencode" | "claudeAgent",
  snapshot: UsageSnapshot,
): Promise<string> {
  const now = snapshot.checkedAt ?? Date.now();
  const window = snapshot.window ?? "session";
  const resetsAt = snapshot.resetsAt ?? now + (window === "session" ? 5 * 3600_000 : 7 * 24 * 3600_000);
  const windows = [
    {
      id: window === "session" ? "five_hour" : "seven_day",
      label: window === "session" ? "Session" : "Weekly",
      usedPercent: snapshot.usedPercent,
      resetsAt: new Date(resetsAt).toISOString(),
    },
  ];
  const body = {
    driver,
    instanceId: driver,
    usageLimits: {
      checkedAt: new Date(now).toISOString(),
      windows,
    },
  };
  const dir = join(t3Home, "caches");
  await fs.mkdir(dir, { recursive: true });
  const path = join(dir, `${driver}.json`);
  await fs.writeFile(path, JSON.stringify(body, null, 2));
  return path;
}
