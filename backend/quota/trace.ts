// Says in the log how your plan moved between two readings, and whose turns it was charged to.
import { details } from "../log";
import type { Grant, QuotaReading } from "../types";

/** What each share has been charged so far, to compare against after a reading. */
export const chargedSoFar = (grants: readonly Grant[]) => new Map(grants.map((grant) => [grant.id, grant.usage.planUsedPct]));

/** One line for the log, or null when nothing moved and nobody was borrowing. */
export function describeReading(
  providerId: string,
  before: QuotaReading | undefined,
  reading: QuotaReading,
  /** Each share's part of the work since the last reading. */
  parts: ReadonlyMap<string, number>,
  chargedBefore: ReadonlyMap<string, number>,
  grants: readonly Grant[],
): string | null {
  let moved = false;
  const windows = reading.windows.map((window) => {
    const was = before?.windows.find((one) => one.id === window.id)?.usedPercent;
    if (was !== window.usedPercent) moved = true;
    return `${window.id}:${was ?? "?"}%->${window.usedPercent}%`;
  });
  if (!moved && parts.size === 0) return null;
  const charged = grants.flatMap((grant) => {
    const rise = grant.usage.planUsedPct - (chargedBefore.get(grant.id) ?? 0);
    return rise > 0 ? [`${grant.id}(${grant.borrowerName}):+${rise.toFixed(2)}`] : [];
  });
  return (
    "Plan reading" +
    details({
      provider: providerId,
      source: reading.source,
      used: windows.join(","),
      friendsWorking: [...parts.keys()].join(",") || "none",
      chargedToFriends: charged.join(",") || "nothing",
    })
  );
}
