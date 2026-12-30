// Scores and usage records shared over gossip; records arrive untrusted and are checked on merge.
import { randomUUID } from "node:crypto";
import { usageRecord } from "../types";
import type { ScoreboardLedger, UsageRecord } from "../types";

/** Most records one ledger will hold, so a peer cannot grow state.json without bound. */
export const MAX_LEDGER_RECORDS = 10_000;
/** Most records one gossip message may carry, matching the wire schema. */
export const MAX_GOSSIP_RECORDS = 5_000;
/** A record stamped further ahead than this is hostile or badly wrong. */
export const MAX_FUTURE_SKEW_MS = 24 * 60 * 60 * 1000;

export interface MemberScore {
  peerId: string;
  displayName: string;
  donatedUsd: number;
  consumedUsd: number;
  netUsd: number;
  donatedTokens: number;
  consumedTokens: number;
  turnsDonated: number;
  turnsConsumed: number;
}

export type GossipRecipient =
  | { peerId: string; kind: "friend" | "squad" }
  | { peerId: string; squad: boolean };

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const isSafeKey = (id: string) => id.length > 0 && !UNSAFE_KEYS.has(id);

const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const toCount = (value: number) =>
  Number.isFinite(value) && value > 0 ? Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(value)) : 0;

const toUsd = (value: number) =>
  Number.isFinite(value) && value > 0 ? Math.min(1_000_000, value) : 0;

const addTokens = (a: number, b: number) => Math.min(Number.MAX_SAFE_INTEGER, a + b);

const addUsd = (a: number, b: number) => {
  const sum = a + b;
  return Number.isFinite(sum) ? sum : Number.MAX_VALUE;
};

export function totalTokens(record: UsageRecord): number {
  return addTokens(
    addTokens(toCount(record.inputTokens), toCount(record.outputTokens)),
    toCount(record.cachedTokens),
  );
}

export function newUsageRecord(
  grantId: string,
  lenderPeerId: string,
  borrowerPeerId: string,
  lenderName: string,
  borrowerName: string,
  providerLabel: string,
  inputTokens: number,
  outputTokens: number,
  cachedTokens: number,
  estimatedUsd: number,
  now = Date.now(),
): UsageRecord {
  const at = Number.isFinite(now) ? now : Date.now();
  return {
    recordId: randomUUID(),
    grantId,
    lenderPeerId,
    borrowerPeerId,
    lenderName,
    borrowerName,
    providerLabel,
    inputTokens: toCount(inputTokens),
    outputTokens: toCount(outputTokens),
    cachedTokens: toCount(cachedTokens),
    estimatedUsd: toUsd(estimatedUsd),
    timestamp: new Date(at).toISOString(),
  };
}

function insertUnchecked(ledger: ScoreboardLedger, record: UsageRecord): boolean {
  if (!isSafeKey(record.recordId)) return false;
  if (Object.hasOwn(ledger.records, record.recordId)) return false;
  ledger.records[record.recordId] = record;
  return true;
}

/**
 * Takes out what is over the limit: each time the oldest record of whoever lent the most of them, so
 * nobody can push the others out by sending a lot. Returns what went.
 */
function makeRoom(ledger: ScoreboardLedger): Set<string> {
  const gone = new Set<string>();
  const all = Object.values(ledger.records);
  if (all.length <= MAX_LEDGER_RECORDS) return gone;
  const byLender = new Map<string, { id: string; at: number }[]>();
  for (const { recordId: id, lenderPeerId, timestamp } of all) {
    const theirs = byLender.get(lenderPeerId) ?? [];
    const at = Date.parse(timestamp);
    theirs.push({ id, at: Number.isFinite(at) ? at : -Infinity });
    byLender.set(lenderPeerId, theirs);
  }
  // Oldest last, so it can be popped.
  for (const theirs of byLender.values()) theirs.sort((a, b) => b.at - a.at || compareText(a.id, b.id));
  while (all.length - gone.size > MAX_LEDGER_RECORDS) {
    const { id } = [...byLender.values()].reduce((most, one) => (one.length > most.length ? one : most)).pop()!;
    delete ledger.records[id];
    gone.add(id);
  }
  return gone;
}

export function insertRecord(ledger: ScoreboardLedger, record: UsageRecord): boolean {
  const parsed = usageRecord.safeParse(record);
  if (!parsed.success) return false;
  if (!insertUnchecked(ledger, parsed.data)) return false;
  const gone = makeRoom(ledger);
  return !gone.has(parsed.data.recordId);
}

/** Adds every new valid record from `incoming`, returning how many were added. */
export function mergeRecords(ledger: ScoreboardLedger, incoming: readonly unknown[]): number {
  if (!Array.isArray(incoming)) return 0;
  const added: string[] = [];
  const limit = Math.min(incoming.length, MAX_GOSSIP_RECORDS);
  for (let i = 0; i < limit; i++) {
    const parsed = usageRecord.safeParse(incoming[i]);
    if (!parsed.success) continue;
    if (!isSafeKey(parsed.data.recordId)) continue;
    if (insertUnchecked(ledger, parsed.data)) added.push(parsed.data.recordId);
  }
  const gone = makeRoom(ledger);
  return added.filter((id) => !gone.has(id)).length;
}

/** All records in record-id order, like the Rust BTreeMap. */
export function allRecords(ledger: ScoreboardLedger): UsageRecord[] {
  return Object.entries(ledger.records)
    .sort(([a], [b]) => compareText(a, b))
    .map(([, record]) => record);
}

/** What to send a peer: a friend sees records involving them; a squad sees only records I lent. */
export function recordsToSend(
  ledger: ScoreboardLedger,
  me: string,
  recipient: GossipRecipient | string,
  filter?: (record: UsageRecord) => boolean,
): UsageRecord[] {
  const friend = typeof recipient === "string";
  const peerId = friend ? recipient : recipient.peerId;
  const squad = friend ? false : "kind" in recipient ? recipient.kind === "squad" : recipient.squad;
  if (!me || !peerId) return [];

  const matches: UsageRecord[] = [];
  for (const record of allRecords(ledger)) {
    if (!usageRecord.safeParse(record).success) continue;
    const keep = squad
      ? record.lenderPeerId === me
      : record.lenderPeerId === peerId || record.borrowerPeerId === peerId;
    if (keep && (!filter || filter(record))) matches.push(record);
  }
  matches.sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp) || compareText(a.recordId, b.recordId));
  return matches.slice(0, MAX_GOSSIP_RECORDS);
}

/**
 * Merges records a peer sent me. Only records that peer lent are trusted, bad timestamps and
 * malformed records are dropped, existing ids are never overwritten, and growth is capped.
 */
export function acceptRecords(
  ledger: ScoreboardLedger,
  records: unknown,
  senderPeerId: string,
  now: number,
): number {
  if (!senderPeerId || !Array.isArray(records)) return 0;
  const nowMs = Number.isFinite(now) ? now : Date.now();
  const added: string[] = [];
  const limit = Math.min(records.length, MAX_GOSSIP_RECORDS);
  for (let i = 0; i < limit; i++) {
    const parsed = usageRecord.safeParse(records[i]);
    if (!parsed.success) continue;
    const record = parsed.data;
    if (record.lenderPeerId !== senderPeerId) continue;
    if (record.lenderPeerId === record.borrowerPeerId) continue;
    const timestamp = Date.parse(record.timestamp);
    if (!Number.isFinite(timestamp) || timestamp > nowMs + MAX_FUTURE_SKEW_MS) continue;
    if (!isSafeKey(record.recordId)) continue;
    if (insertUnchecked(ledger, record)) added.push(record.recordId);
  }
  const gone = makeRoom(ledger);
  return added.filter((id) => !gone.has(id)).length;
}

/** Donor vs. freeloader totals, sorted by highest net contribution first. */
export function leaderboard(ledger: ScoreboardLedger): MemberScore[] {
  const byPeer = new Map<string, MemberScore>();
  const scored: { record: UsageRecord; timestamp: number }[] = [];
  for (const record of allRecords(ledger)) {
    const parsed = usageRecord.safeParse(record);
    if (!parsed.success) continue;
    const clean = parsed.data;
    if (clean.lenderPeerId === clean.borrowerPeerId) continue;
    const timestamp = Date.parse(clean.timestamp);
    if (!Number.isFinite(timestamp)) continue;
    scored.push({ record: clean, timestamp });
  }
  scored.sort(
    (a, b) =>
      a.timestamp - b.timestamp ||
      compareText(a.record.recordId, b.record.recordId),
  );

  for (const { record } of scored) {
    const tokens = totalTokens(record);
    let lender = byPeer.get(record.lenderPeerId);
    if (!lender) {
      lender = {
        peerId: record.lenderPeerId,
        displayName: record.lenderName,
        donatedUsd: 0,
        consumedUsd: 0,
        netUsd: 0,
        donatedTokens: 0,
        consumedTokens: 0,
        turnsDonated: 0,
        turnsConsumed: 0,
      };
      byPeer.set(record.lenderPeerId, lender);
    }
    lender.displayName = record.lenderName;
    lender.donatedUsd = addUsd(lender.donatedUsd, record.estimatedUsd);
    lender.donatedTokens = addTokens(lender.donatedTokens, tokens);
    lender.turnsDonated += 1;

    let borrower = byPeer.get(record.borrowerPeerId);
    if (!borrower) {
      borrower = {
        peerId: record.borrowerPeerId,
        displayName: record.borrowerName,
        donatedUsd: 0,
        consumedUsd: 0,
        netUsd: 0,
        donatedTokens: 0,
        consumedTokens: 0,
        turnsDonated: 0,
        turnsConsumed: 0,
      };
      byPeer.set(record.borrowerPeerId, borrower);
    }
    borrower.displayName = record.borrowerName;
    borrower.consumedUsd = addUsd(borrower.consumedUsd, record.estimatedUsd);
    borrower.consumedTokens = addTokens(borrower.consumedTokens, tokens);
    borrower.turnsConsumed += 1;
  }

  const list = [...byPeer.values()];
  for (const member of list) {
    const net = member.donatedUsd - member.consumedUsd;
    member.netUsd = Number.isFinite(net)
      ? net
      : member.donatedUsd > member.consumedUsd
        ? Number.MAX_VALUE
        : -Number.MAX_VALUE;
  }
  list.sort((a, b) => {
    if (a.netUsd !== b.netUsd) return a.netUsd < b.netUsd ? 1 : -1;
    return compareText(a.displayName, b.displayName) || compareText(a.peerId, b.peerId);
  });
  return list;
}
