// T3 Code's HTTP quota source payload (`version: 1`), built from borrowed grants and squad pools.
import { sanitizeT3Id } from "../util";
import type { BorrowedQuota } from "../types";

export type T3WindowKind = "session" | "weekly" | "monthly" | "other";

export interface T3QuotaWindow {
  id: string;
  kind: T3WindowKind;
  label: string;
  usedPercent: number;
  resetsAt?: string;
}

export interface T3QuotaAccount {
  id: string;
  label: string;
  providerInstanceId: string;
  windows: T3QuotaWindow[];
}

export interface T3QuotasPayload {
  version: number;
  accounts: T3QuotaAccount[];
}

/** One squad pool, shown to T3 Code as a single account. */
export interface PoolAccount {
  id: string;
  label: string;
  usedPercent: number;
  anyoneOnline: boolean;
  /** Whose share the next session runs on. */
  next: string | null;
  /** True when every online share in the pool is paused. */
  paused?: boolean;
  /** True when online members are present but nobody is sharing this pool. */
  empty?: boolean;
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 100;
  return Math.min(100, Math.max(0, value));
}

const round1 = (value: number) => Math.round(clampPercent(value) * 10) / 10;

function formatPercent(value: number): string {
  if (!Number.isFinite(value)) return "0";
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

function futureIso(value: string | null, now: number): string | undefined {
  if (value == null) return undefined;
  const at = Date.parse(value);
  return Number.isFinite(at) && at > now ? value : undefined;
}

function grantWindow(
  kind: T3WindowKind,
  label: string,
  usedPercent: number,
  resetsAt: string | undefined,
): T3QuotaWindow {
  const window: T3QuotaWindow = { id: "grant", kind, label, usedPercent };
  if (resetsAt !== undefined) window.resetsAt = resetsAt;
  return window;
}

export function buildT3QuotasPayload(
  grants: readonly BorrowedQuota[],
  pools: readonly PoolAccount[],
  now = Date.now(),
): T3QuotasPayload {
  const accounts: T3QuotaAccount[] = [];

  for (const grant of grants) {
    const expiresAt = grant.expiresAt == null ? null : Date.parse(grant.expiresAt);
    const expired = expiresAt !== null && Number.isFinite(expiresAt) && expiresAt <= now;
    const paused = grant.paused === true;
    const usable = !grant.revoked && !expired && !paused && grant.online;
    const effectivePct = usable ? clampPercent(grant.usedPercent) : 100;

    let label: string;
    if (grant.revoked) {
      label = "Grant revoked";
    } else if (expired) {
      label = "Code expired";
    } else if (paused) {
      label = "Sharing paused";
    } else if (!grant.online) {
      label = "Peer offline";
    } else if (grant.planShare) {
      const windowName = grant.planShare.window === "weekly" ? "weekly" : "5-hour";
      label = `Your ${formatPercent(grant.planShare.percent)}% of their ${windowName} limit`;
    } else {
      label = "Granted quota";
    }

    const windows: T3QuotaWindow[] = [
      grantWindow(
        grant.planShare?.window === "weekly" ? "weekly" : "session",
        label,
        round1(effectivePct),
        usable ? futureIso(grant.resetsAt, now) : undefined,
      ),
    ];

    const floorMode = grant.policyMode === "lenderSafetyFloor" || grant.policyMode === "combined";
    if (usable && floorMode && grant.lenderRemainingPct != null && grant.lenderFloorPct != null) {
      const floor = grant.lenderFloorPct;
      if (Number.isFinite(floor)) {
        const used = clampPercent(100 - grant.lenderRemainingPct);
        windows.push({
          id: "lender-floor",
          kind: "other",
          label: `Lender plan (floor ${Math.max(0, Math.round(floor))}%)`,
          usedPercent: round1(used),
        });
      }
    }

    accounts.push({
      id: sanitizeT3Id(grant.grantId),
      label: grant.displayName,
      providerInstanceId: sanitizeT3Id(grant.providerInstanceId),
      windows,
    });
  }

  for (const pool of pools) {
    let label: string;
    if (pool.next) {
      label = `Squad pool, now on ${pool.next}'s`;
    } else if (pool.paused) {
      label = "Squad pool, paused";
    } else if (pool.empty) {
      label = "No shares in pool";
    } else if (pool.anyoneOnline) {
      label = "Squad pool, used up";
    } else {
      label = "Nobody online";
    }
    accounts.push({
      id: sanitizeT3Id(pool.id),
      label: pool.label,
      providerInstanceId: sanitizeT3Id(pool.id),
      windows: [
        {
          id: "pool",
          kind: "other",
          label,
          usedPercent: round1(pool.usedPercent),
        },
      ],
    });
  }

  return { version: 1, accounts };
}
