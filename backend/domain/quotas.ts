// T3 Code's HTTP quota source payload (`version: 1`), built from borrowed grants.
import { sanitizeT3Id } from "../util";
import type { BorrowedQuota, PersistedState } from "../types";
import { canTake, choices, personOf, rank } from "./choice";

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
  now = Date.now(),
): T3QuotasPayload {
  const accounts = new Map<string, T3QuotaAccount>();

  const works = (g: BorrowedQuota) =>
    g.online && !g.revoked && !g.paused && g.usedPercent < 100 && !(g.expiresAt && Date.parse(g.expiresAt) <= now);
  // One person's tool can have several shares behind it. Finished ones would make it look used up.
  const shown = grants.filter(
    (g) => works(g) || !grants.some((other) => sanitizeT3Id(other.providerInstanceId) === sanitizeT3Id(g.providerInstanceId) && works(other)),
  );
  for (const grant of shown) {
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

    // Several shares of one person's tool are one entry in T3 Code, with a line for each.
    const providerInstanceId = sanitizeT3Id(grant.providerInstanceId);
    const known = accounts.get(providerInstanceId);
    if (!known) {
      accounts.set(providerInstanceId, {
        id: sanitizeT3Id(grant.grantId),
        label: grant.displayName,
        providerInstanceId,
        windows,
      });
    } else {
      known.windows.push(...windows.map((window) => ({ ...window, id: `${window.id}-${sanitizeT3Id(grant.grantId)}` })));
    }
  }

  return { version: 1, accounts: [...accounts.values()] };
}

/** One account per "Squad" entry, with a line for each share a new chat could go to. */
export function choiceAccounts(state: PersistedState, now: number): T3QuotaAccount[] {
  return [...choices(state, now).values()].map(({ id, name, shares }) => {
    const working = rank(shares, { now, plans: () => null, busy: () => false }).filter(canTake);
    const windows = working.map(({ share }) => {
      const { quota } = share;
      const plan = quota.planShare;
      const of = plan ? `your ${formatPercent(plan.percent)}% of their ${plan.window === "weekly" ? "weekly" : "5-hour"} limit` : "what they share with you";
      const kind = plan?.window === "weekly" ? "weekly" : "session";
      return { ...grantWindow(kind, `${personOf(state, share)}: ${of}`, round1(quota.usedPercent), futureIso(quota.resetsAt, now)), id: `grant-${sanitizeT3Id(quota.grantId)}` };
    });
    if (!windows.length) windows.push(grantWindow("session", "Nobody can take a chat right now", 100, undefined));
    return { id, label: name, providerInstanceId: id, windows };
  });
}
