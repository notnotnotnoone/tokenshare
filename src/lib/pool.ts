import { countdown, friendColor, joinNames, usdShort, YOUR_COLOR } from "./model";
import type { DashboardSnapshot, PlanWindow, PoolShare, Squad, SquadMember } from "../types";

export const memberColor = (member: SquadMember, nodeId: string) => (member.peerId === nodeId ? YOUR_COLOR : friendColor(member.name));
export const isLive = (share: PoolShare, now: number) => !share.expiresAt || Date.parse(share.expiresAt) > now;
export const tidy = (value: number) => (value > 0 && value < 0.1 ? "<0.1" : value < 10 && !Number.isInteger(value) ? value.toFixed(1).replace(/\.0$/, "") : String(Math.round(value)));

/** "40% of weekly" or "$15". */
export const poolAmount = (share: PoolShare) =>
  share.planShare ? `${tidy(share.planShare.percent)}% of ${share.planShare.window === "session" ? "5-hour" : "weekly"}` : usdShort(share.maxCostUsd ?? 0);

/** "ends in 2h 10m", or how it refills. */
export const poolEnd = (share: PoolShare, now: number) =>
  share.expiresAt ? `ends in ${countdown(Date.parse(share.expiresAt) - now)}` : share.planShare ? "refills every reset" : "refills every week";

/** What you already have in the pool for one tool. A null window means dollars. */
export function ownShares(squad: Squad | undefined, nodeId: string, tool: string, window: PlanWindow | null, now: number): PoolShare[] {
  const me = squad?.members.find((m) => m.peerId === nodeId);
  return me?.shares.filter((s) => s.tool === tool && isLive(s, now) && (window ? s.planShare?.window === window : !s.planShare)) ?? [];
}

/** One subscription in the pool. */
export interface PoolRow {
  share: PoolShare;
  owner: SquadMember;
  yours: boolean;
  /** "Maya's Claude Code". */
  name: string;
  /** Percent of the share that can still be used, or null when we can't tell. */
  left: number | null;
  /** The same in words, like "27% left". */
  leftText: string;
  usable: boolean;
  /** Everyone running on it, you first. */
  users: string[];
  /** Whether you are one of them. */
  youOn: boolean;
  next: boolean;
  status: string;
}

function whyStopped(share: PoolShare, owner: SquadMember, yours: boolean, now: number): string | null {
  if (!owner.online) return "Offline";
  switch (share.stopped) {
    case "paused":
      return yours ? "You paused sharing" : "Paused";
    case "unreadable":
      return `Can't read ${yours ? "your" : "their"} plan`;
    case "planEmpty": {
      const back = share.resetsAt ? Date.parse(share.resetsAt) - now : 0;
      return `${yours ? "Your" : "Their"} plan ran out${back > 0 ? `, back in ${countdown(back)}` : ""}`;
    }
    case "used":
      return "The squad used it all";
    default:
      return share.stopped || share.usedPercent >= 100 ? "Used up" : null;
  }
}

/** Every subscription in the pool: the ones in use first, then yours, then whoever has something left. */
export function poolRows(data: DashboardSnapshot, squad: Squad, now: number): PoolRow[] {
  const next = new Set(squad.tools.map((t) => t.nextGrantId).filter(Boolean));
  const rows = squad.members.flatMap((owner) =>
    owner.shares
      .filter((share) => isLive(share, now))
      .map((share): PoolRow => {
        const yours = owner.peerId === data.nodeId;
        // Whoever left without saying goodbye would otherwise stay "on it" for good.
        const others = owner.online ? share.users.filter((u) => u.peerId !== data.nodeId) : [];
        const youOn = data.usingGrants.includes(share.grantId) || (owner.online && share.users.some((u) => u.peerId === data.nodeId));
        const names = others.map((u) => squad.members.find((m) => m.peerId === u.peerId)?.name ?? u.name);
        const users = [...(youOn ? ["You"] : []), ...new Set(names)];
        const stopped = whyStopped(share, owner, yours, now);
        const unknown = share.stopped === "paused" || share.stopped === "unreadable";
        const left = unknown ? null : Math.max(0, 100 - share.usedPercent);
        const size = share.planShare?.percent ?? share.maxCostUsd ?? 0;
        const amount = (size * (left ?? 0)) / 100;

        let status = "Nobody's on it";
        const drainedPct = Math.round(share.ownerUsedPercent);
        if (stopped) status = stopped;
        else if (share.ownerUsedPercent >= 1) {
          status = yours ? `You used ${drainedPct}% of this yourself` : `${owner.name} is eating into this (${drainedPct}%)`;
        } else if (next.has(share.grantId)) {
          status = "Your next thread runs here";
        }
        if (users.length) {
          const on = `${joinNames(users)} ${users.length > 1 || youOn ? "are" : "is"} on it now`;
          status = stopped || share.ownerUsedPercent >= 1 ? `${on}. ${status}` : on;
        }
        const suffix = owner.online ? "left" : "last seen";
        return {
          share,
          owner,
          yours,
          name: `${yours ? "Your" : `${owner.name}'s`} ${share.tool}`,
          left,
          leftText: left === null ? "?" : share.planShare ? `${tidy(amount)}% ${suffix}` : `${usdShort(Math.round(amount * 100) / 100)} ${suffix}`,
          usable: !stopped,
          users,
          youOn,
          next: next.has(share.grantId),
          status,
        };
      }),
  );
  const rank = (r: PoolRow) => (r.youOn ? 0 : r.users.length ? 1 : r.yours ? 2 : r.usable ? 3 : 4);
  return rows.sort((a, b) => rank(a) - rank(b) || Number(b.next) - Number(a.next) || (b.left ?? 0) - (a.left ?? 0));
}

/** Who is on whose plan now, in one sentence. */
export function poolHeadline(rows: PoolRow[]): string {
  if (!rows.length) return "Nothing in the pool yet. Go first.";
  const youOnRows = rows.filter((r) => r.youOn);
  const onYours = rows.find((r) => r.yours && r.users.some((u) => u !== "You") && !youOnRows.includes(r));
  const lower = (name: string) => name.replace(/^Your /, "your ");
  const visitors = (r: PoolRow) => r.users.filter((u) => u !== "You");
  const say = (r: PoolRow) => `${joinNames(visitors(r))} ${visitors(r).length > 1 ? "are" : "is"} on ${lower(r.name)}`;
  if (youOnRows.length) {
    const names = joinNames(youOnRows.map((r) => lower(r.name)));
    return `You're on ${names}${onYours ? `, and ${say(onYours)}` : ""}`;
  }
  const busy = rows.find((r) => r.yours && r.users.some((u) => u !== "You")) ?? rows.find((r) => r.users.length);
  if (busy) return say(busy);
  return rows.some((r) => r.usable) ? "Nobody's using the pool right now" : "Nothing in the pool can be used right now";
}
