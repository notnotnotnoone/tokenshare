// Shares sent straight to people in a group: who may use them, when they start, and which one a
// T3 Code entry runs on. Every function is pure apart from the state it is given.
import { createHash } from "node:crypto";
import type { BorrowedGrant, Grant, MemberRecord, PersistedState, Recipient } from "../types";
import { sameCode } from "./grant";
import { isRemoved } from "./squad";

/** What every T3 Code entry for a person in a group starts with. */
export const ENTRY_PREFIX = "ts-from-";

/** One person's one tool, whatever they are called today and however many shares they send. */
export function entryId(peerId: string, tool: string): string {
  const hash = createHash("sha256").update(JSON.stringify([peerId, tool])).digest("hex");
  return `${ENTRY_PREFIX}${hash.slice(0, 24)}`;
}

/** Whether an id is an entry's. Those are made here, so nothing from another computer may use one. */
export const isEntryId = (id: string) => /^ts-from-[0-9a-f]{24}$/.test(id);

/** What a group says about someone who is in it with this computer. */
export function groupMember(state: PersistedState, peerId: string): MemberRecord | null {
  let found: MemberRecord | null = null;
  let foundAt = -Infinity;
  for (const squad of state.squads) {
    const member = Object.hasOwn(squad.members, peerId) ? squad.members[peerId] : undefined;
    if (!member || member.left || isRemoved(squad, peerId, member)) continue;
    const at = Date.parse(member.updatedAt);
    const memberAt = Number.isFinite(at) ? at : -Infinity;
    if (!found || memberAt > foundAt) {
      found = member;
      foundAt = memberAt;
    }
  }
  return found;
}

export const recipientOf = (grant: Grant, peerId: string): Recipient | undefined =>
  grant.direct?.to.find((one) => one.peerId === peerId);

/** Codes work for whoever has them. A share sent to someone only works for them, while you share a group. */
export function mayUseGrant(state: PersistedState, grant: Grant, peerId: string): boolean {
  // Pools ended with 0.4.2.
  if (grant.squadId !== null) return false;
  if (!grant.direct) return true;
  const to = recipientOf(grant, peerId);
  return !!to && to.answer !== "declined" && groupMember(state, peerId) !== null;
}

/** Notes someone's answer on everything sent together. The first yes starts the clock. True if it changed. */
export function noteAnswer(
  state: PersistedState,
  grant: Grant,
  peerId: string,
  answer: Recipient["answer"],
  now: number,
): boolean {
  let changed = false;
  for (const one of state.issuedGrants) {
    if (!sameCode(one, grant) || !one.direct) continue;
    const to = recipientOf(one, peerId);
    if (!to) continue;
    // Terminal answers stay final, and "asked" never downgrades to waiting/outdated.
    if (to.answer === "accepted" || to.answer === "declined") continue;
    if (to.answer === "asked" && (answer === "waiting" || answer === "outdated")) continue;
    if (to.answer !== answer) {
      to.answer = answer;
      changed = true;
    }
    if (answer === "accepted" && !one.revoked && one.direct.startSecs !== null) {
      one.policy.expiresAt = new Date(now + one.direct.startSecs * 1000).toISOString();
      one.usage.windowStartedAt = new Date(now).toISOString();
      one.direct.startSecs = null;
      changed = true;
    }
  }
  return changed;
}

export function hasEnded({ quota, ticket }: BorrowedGrant, now: number): boolean {
  const ends = quota.expiresAt ?? ticket.policy.expiresAt;
  return quota.revoked || (ends !== null && Date.parse(ends) <= now);
}

/** Everything from people in groups that still works, by T3 Code entry. */
export function directEntries(state: PersistedState, now: number): Map<string, BorrowedGrant[]> {
  const entries = new Map<string, BorrowedGrant[]>();
  for (const borrowed of state.borrowedGrants) {
    if (!borrowed.direct || hasEnded(borrowed, now)) continue;
    const id = borrowed.ticket.providerInstanceId;
    entries.set(id, [...(entries.get(id) ?? []), borrowed]);
  }
  return entries;
}

/** "Sam's Claude Code", or "Sam (2)'s Claude Code" when another Sam shares the same tool. */
export function entryNames(state: PersistedState, entries: Map<string, BorrowedGrant[]>): Map<string, string> {
  const names = new Map<string, string>();
  const taken = new Set<string>();
  // Whoever came first keeps the plain name.
  const inOrder = [...entries].sort(([, a], [, b]) => a[0].addedAt.localeCompare(b[0].addedAt));
  for (const [id, [first]] of inOrder) {
    const person = groupMember(state, first.ticket.lenderNodeId)?.name || first.ticket.lenderName;
    let name = `${person}'s ${first.direct!.tool}`;
    for (let n = 2; taken.has(name); n++) name = `${person} (${n})'s ${first.direct!.tool}`;
    taken.add(name);
    names.set(id, name);
  }
  return names;
}

/** How much of a share is left, to put the bigger one first. */
function left({ quota, ticket }: BorrowedGrant): number {
  const size = quota.planShare?.percent ?? ticket.policy.planShare?.percent ?? ticket.policy.maxCostUsd ?? 0;
  return (size * (100 - quota.usedPercent)) / 100;
}

/** The share an entry's next session runs on: the last one while it works, then the one with the most left. */
export function pickDirect(
  shares: readonly BorrowedGrant[],
  last: string | undefined,
  skip: ReadonlySet<string> = new Set(),
): BorrowedGrant | null {
  const rank = (one: BorrowedGrant) => [
    one.quota.online && !one.quota.paused && one.quota.usedPercent < 100 ? 1 : 0,
    one.quota.usedPercent < 100 ? 1 : 0,
    one.ticket.grantId === last ? 1 : 0,
    left(one),
  ];
  let best: BorrowedGrant | null = null;
  for (const one of shares) {
    if (skip.has(one.ticket.grantId)) continue;
    if (!best) best = one;
    else {
      const [a, b] = [rank(one), rank(best)];
      const at = a.findIndex((value, i) => value !== b[i]);
      if (at >= 0 && a[at] > b[at]) best = one;
    }
  }
  return best;
}
