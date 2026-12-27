// The "Squad" entries in T3 Code: one per tool, and each new chat goes to whoever has the most left.
// Every function is pure apart from the state it is given.
import { createHash } from "node:crypto";
import type { BorrowedGrant, PersistedState, PlanLeft } from "../types";
import { directEntries, groupMember, hasEnded, isEntryId } from "./direct";

/** Codes can only bring ids that start with "ts-", so nobody's share can pose as one of these. */
export const CHOICE_PREFIX = "squad-tool-";

export const isChoice = (id: string) => id.startsWith(CHOICE_PREFIX);

/** A share named like someone's entry would be opened instead of theirs, and get their chats. */
export const posesAsEntry = (grantId: string) => isEntryId(grantId) || isChoice(grantId);

/** The same tool from different people is one entry, however they write its name. */
export function choiceId(tool: string): string {
  return CHOICE_PREFIX + createHash("sha256").update(tool.trim().toLowerCase()).digest("hex").slice(0, 24);
}

export interface Choice {
  id: string;
  tool: string;
  /** What T3 Code calls it. */
  name: string;
  /** Everything people in your squads share of this tool that hasn't ended. */
  shares: BorrowedGrant[];
}

/** The entries there should be now. Squads kept out of T3 Code don't count towards them. */
export function choices(state: PersistedState, now: number): Map<string, Choice> {
  const keptOut = new Set(state.squads.filter((squad) => squad.t3OptOut).map((squad) => squad.id));
  const found = new Map<string, Choice>();
  for (const share of [...directEntries(state, now).values()].flat()) {
    if (keptOut.has(share.direct!.squadId)) continue;
    const { tool } = share.direct!;
    const id = choiceId(tool);
    const choice = found.get(id);
    if (choice) choice.shares.push(share);
    else found.set(id, { id, tool, name: `Squad's ${tool}`, shares: [share] });
  }
  return found;
}

/*
 * Shares are measured in different things, so all of them are turned into percent of one 5-hour limit.
 * The rates are rough. They only have to put people in a sensible order.
 */
const FIVE_HOURS_PER_WEEK = 10;
const PERCENT_PER_DOLLAR = 5;
const TOKENS_PER_DOLLAR = 1_000_000;
/** What someone said about their own plan is too old to go by after this. */
const PLANS_FRESH_MS = 5 * 60_000;

/** What someone last said about their own plans. */
export type PlansKnown = { plans: PlanLeft[]; at: number } | null;

/** What is left of the share itself, whatever their own plan has left. */
function shareLeft({ quota, ticket: { policy } }: BorrowedGrant): number {
  const unused = Math.max(0, 100 - quota.usedPercent) / 100;
  const limits = [100 * FIVE_HOURS_PER_WEEK];
  const share = quota.planShare ?? policy.planShare;
  if (share) limits.push(share.percent * unused * (share.window === "weekly" ? FIVE_HOURS_PER_WEEK : 1));
  if (policy.maxCostUsd !== null) limits.push(policy.maxCostUsd * unused * PERCENT_PER_DOLLAR);
  if (policy.maxTokens !== null) limits.push((policy.maxTokens / TOKENS_PER_DOLLAR) * unused * PERCENT_PER_DOLLAR);
  return Math.min(...limits);
}

/** How much you could still use of a share, as percent of a 5-hour limit: what is left of the share, or of their plan if that is less. */
export function roomLeft(share: BorrowedGrant, plans: PlansKnown, now: number): number {
  const { quota, direct } = share;
  const limits = [shareLeft(share)];
  // They keep this much for themselves.
  const floor = quota.lenderFloorPct ?? 0;
  const tool = direct?.tool.trim().toLowerCase();
  const said = plans && now - plans.at <= PLANS_FRESH_MS ? plans.plans.find((plan) => plan.tool.trim().toLowerCase() === tool)?.windows : undefined;
  if (said?.length) for (const { window, left } of said) limits.push(Math.max(0, left - floor) * (window === "weekly" ? FIVE_HOURS_PER_WEEK : 1));
  else if (quota.lenderRemainingPct !== null) limits.push(Math.max(0, quota.lenderRemainingPct - floor));
  return Math.min(...limits);
}

/** "busy" can still be picked, when nobody else can. */
export type Standing = "ready" | "busy" | "offline" | "paused" | "empty";

export interface Candidate {
  share: BorrowedGrant;
  standing: Standing;
  room: number;
}

export const canTake = ({ standing }: Candidate) => standing === "ready" || standing === "busy";

/** Everyone behind an entry, whoever the next chat goes to first. */
export function rank(
  shares: readonly BorrowedGrant[],
  about: { now: number; plans(peerId: string): PlansKnown; busy(grantId: string): boolean },
): Candidate[] {
  const standing = ({ quota, ticket }: BorrowedGrant): Standing => {
    if (quota.paused) return "paused";
    if (!quota.online) return "offline";
    if (quota.usedPercent >= 100) return "empty";
    return about.busy(ticket.grantId) ? "busy" : "ready";
  };
  const order: Standing[] = ["ready", "busy", "empty", "paused", "offline"];
  return shares
    .filter((share) => !hasEnded(share, about.now))
    .map((share) => ({ share, standing: standing(share), room: roomLeft(share, about.plans(share.ticket.lenderNodeId), about.now) }))
    .sort(
      (a, b) =>
        order.indexOf(a.standing) - order.indexOf(b.standing) ||
        b.room - a.room ||
        // Two fresh 5-hour limits are level, even when one of them shares far more of the week.
        shareLeft(b.share) - shareLeft(a.share) ||
        // The same answer every time when two people are level.
        a.share.ticket.grantId.localeCompare(b.share.ticket.grantId),
    );
}

export const personOf = (state: PersistedState, { ticket }: BorrowedGrant): string =>
  groupMember(state, ticket.lenderNodeId)?.name || ticket.lenderName;

/** Why someone can't take a chat, to go after their name. */
export function whyNot({ share, standing }: Candidate, now: number): string {
  if (standing === "offline") return "is offline";
  if (standing === "paused") return "has paused sharing";
  const back = share.quota.resetsAt ? Date.parse(share.quota.resetsAt) - now : 0;
  return back > 0 ? `has nothing left for you until it refills in ${inWords(back)}` : "has nothing left for you";
}

function inWords(ms: number): string {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h` : `${Math.round(hours / 24)} days`;
}

/** Chats kept so that opening one again finds whoever had it. */
const MAX_CHATS = 2_000;

/** Drops the oldest once there are too many. */
export function trimChats(chats: PersistedState["squadChats"]): void {
  const ids = Object.keys(chats);
  if (ids.length <= MAX_CHATS) return;
  ids.sort((a, b) => chats[a].at.localeCompare(chats[b].at));
  for (const id of ids.slice(0, ids.length - MAX_CHATS)) delete chats[id];
}
