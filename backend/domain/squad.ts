// A squad: people who can send each other parts of their plans. Two of them are a duo.
// There is no server: each member keeps a copy of the squad and swaps it with the others.
import { isIP } from "node:net";
import { verifySignature } from "../net/iroh";
import { MAX_ADDRS, type MemberRecord, type ShareStop, type SharedSlice, type Squad } from "../types";
import { isPlainId, newSecret, randomHex, sanitizeT3Id, shortName } from "../util";

const MAX_MEMBERS = 64;
const MAX_SHARES = 32;
const MAX_USERS = 16;
const MAX_RELAY_URL = 256;
const MAX_ADDR = 64;
const DAY_MS = 24 * 60 * 60 * 1000;
// A percentage that drifted just above 100 through float addition is still sound.
const PERCENT_SLACK = 1e-9;

export type SignFn = (data: Uint8Array) => string;
export type VerifyFn = (peerId: string, data: Uint8Array, signatureHex: string) => boolean;

/** A signed member record is only valid for its own squad and peer. */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(obj[key])}`).join(",")}}`;
}

const encoder = new TextEncoder();

function recordBytes(squadId: string, peerId: string, record: MemberRecord): Uint8Array {
  const payload = {
    squadId,
    peerId,
    record: {
      name: record.name ?? "",
      relayUrl: record.relayUrl ?? null,
      directAddrs: Array.isArray(record.directAddrs) ? [...record.directAddrs] : [],
      shares: (Array.isArray(record.shares) ? record.shares : []).map((share) => ({
        grantId: share.grantId ?? "",
        secret: share.secret ?? "",
        tool: share.tool ?? "",
        planShare: share.planShare
          ? { window: share.planShare.window ?? null, percent: share.planShare.percent ?? null }
          : null,
        maxCostUsd: share.maxCostUsd ?? null,
        expiresAt: share.expiresAt ?? null,
        usedPercent: share.usedPercent ?? null,
        ownerUsedPercent: share.ownerUsedPercent ?? 0,
        stopped: share.stopped ?? null,
        users: (Array.isArray(share.users) ? share.users : []).map((user) => ({
          peerId: user.peerId ?? "",
          name: user.name ?? "",
          since: user.since ?? "",
        })),
        resetsAt: share.resetsAt ?? null,
      })),
      left: record.left ?? false,
      updatedAt: record.updatedAt ?? "",
    },
  };
  return encoder.encode(canonicalJson(payload));
}

/** Signs a member's own record. The signature covers its fixed fields without the sig. */
export function signRecord(
  squadId: string,
  peerId: string,
  record: MemberRecord,
  sign: SignFn,
): MemberRecord {
  return { ...record, sig: sign(recordBytes(squadId, peerId, record)) };
}

/** Whether `record` was signed by `peerId` for this squad. False for malformed or unsigned records. */
export function isSignedBy(
  squadId: string,
  peerId: string,
  record: MemberRecord,
  verify: VerifyFn = verifySignature,
): boolean {
  if (!record || typeof record !== "object" || typeof record.sig !== "string" || !record.sig) return false;
  try {
    return verify(peerId, recordBytes(squadId, peerId, record), record.sig);
  } catch {
    return false;
  }
}

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, value));
}

function cleanTime(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 64) return null;
  return Number.isFinite(Date.parse(raw)) ? raw : null;
}

function cleanStop(raw: unknown): ShareStop | null {
  if (raw == null) return null;
  return raw === "paused" || raw === "used" || raw === "planEmpty" || raw === "unreadable" || raw === "other"
    ? raw
    : "other";
}

function validPort(text: string): boolean {
  if (!/^\d{1,5}$/.test(text)) return false;
  const port = Number(text);
  return port > 0 && port <= 65535;
}

function cleanRelayUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (!value || value.length > MAX_RELAY_URL) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? value : null;
  } catch {
    return null;
  }
}

function cleanDirectAddr(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > MAX_ADDR) return null;
  const value = raw.trim();
  if (value !== raw || !value) return null;
  if (value.startsWith("[")) {
    const end = value.indexOf("]:");
    if (end < 0) return null;
    const host = value.slice(1, end);
    const port = value.slice(end + 2);
    return isIP(host) === 6 && validPort(port) ? value : null;
  }
  const at = value.lastIndexOf(":");
  if (at <= 0) return null;
  const host = value.slice(0, at);
  const port = value.slice(at + 1);
  return isIP(host) === 4 && validPort(port) ? value : null;
}

function isSoundShare(share: SharedSlice): boolean {
  if (!share || typeof share !== "object") return false;
  if (typeof share.grantId !== "string" || !isPlainId(share.grantId)) return false;
  if (typeof share.secret !== "string" || !isPlainId(share.secret)) return false;
  if (typeof share.tool !== "string" || shortName(share.tool) === "") return false;
  if (typeof share.usedPercent !== "number" || !Number.isFinite(share.usedPercent)) return false;
  const ownerUsed = share.ownerUsedPercent ?? 0;
  if (typeof ownerUsed !== "number" || !Number.isFinite(ownerUsed)) return false;
  if (share.planShare != null) {
    const { window, percent } = share.planShare;
    if (window !== "session" && window !== "weekly") return false;
    if (typeof percent !== "number" || !Number.isFinite(percent) || percent <= 0 || percent > 100 + PERCENT_SLACK) {
      return false;
    }
  }
  if (share.maxCostUsd != null) {
    if (typeof share.maxCostUsd !== "number" || !Number.isFinite(share.maxCostUsd) || share.maxCostUsd <= 0) {
      return false;
    }
  }
  return share.planShare != null || share.maxCostUsd != null;
}

function cleanShare(share: SharedSlice): SharedSlice {
  const usedPercent = clampPercent(share.usedPercent);
  const ownerUsedPercent = clampPercent(share.ownerUsedPercent ?? 0);
  const users = (Array.isArray(share.users) ? share.users : [])
    .filter((user) => user && typeof user.peerId === "string" && isPlainId(user.peerId))
    .slice(0, MAX_USERS)
    .map((user) => ({
      peerId: user.peerId,
      name: shortName(String(user.name ?? "")),
      since: cleanTime(user.since) ?? new Date(0).toISOString(),
    }));
  return {
    grantId: share.grantId,
    secret: share.secret,
    tool: shortName(share.tool),
    planShare: share.planShare
      ? { window: share.planShare.window, percent: clampPercent(share.planShare.percent) }
      : null,
    maxCostUsd: share.maxCostUsd ?? null,
    expiresAt: cleanTime(share.expiresAt),
    usedPercent,
    ownerUsedPercent: Math.min(ownerUsedPercent, usedPercent),
    stopped: cleanStop(share.stopped),
    users,
    resetsAt: cleanTime(share.resetsAt),
  };
}

/** Trims what another computer sent to something safe to store and show. */
export function cleanRecord(record: MemberRecord): MemberRecord {
  const addrs = (Array.isArray(record.directAddrs) ? record.directAddrs : [])
    .map(cleanDirectAddr)
    .filter((addr): addr is string => addr !== null)
    .slice(0, MAX_ADDRS);
  const shares = (Array.isArray(record.shares) ? record.shares : [])
    .filter(isSoundShare)
    .slice(0, MAX_SHARES)
    .map(cleanShare);
  return {
    name: shortName(String(record.name ?? "")),
    relayUrl: cleanRelayUrl(record.relayUrl),
    directAddrs: addrs,
    shares,
    left: record.left === true,
    updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : "",
    sig: typeof record.sig === "string" ? record.sig : "",
  };
}

/** Without a name it is shown as the people in it. */
export function newSquad(name: string): Squad {
  return {
    id: `squad-${randomHex(6)}`,
    name: shortName(name),
    secret: newSecret(),
    members: {},
    t3Tools: [],
    lastUsed: {},
  };
}

function ownMember(squad: Squad, peerId: string): MemberRecord | undefined {
  return Object.prototype.hasOwnProperty.call(squad.members, peerId) ? squad.members[peerId] : undefined;
}

function setMember(squad: Squad, peerId: string, record: MemberRecord): void {
  // defineProperty keeps ids like "__proto__" as ordinary keys instead of touching the prototype.
  Object.defineProperty(squad.members, peerId, { value: record, enumerable: true, writable: true, configurable: true });
}

function contentJson(record: MemberRecord): string {
  const clean = cleanRecord(record);
  return canonicalJson({
    name: clean.name,
    relayUrl: clean.relayUrl,
    directAddrs: clean.directAddrs,
    shares: clean.shares,
    left: clean.left,
  });
}

function canAddMember(squad: Squad, record: MemberRecord): boolean {
  let active = 0;
  let gone = 0;
  for (const member of Object.values(squad.members)) {
    if (member.left) gone += 1;
    else active += 1;
  }
  return record.left ? gone < MAX_MEMBERS : active < MAX_MEMBERS;
}

/**
 * Takes in what another member knows. The newest validly signed word on each member wins; an
 * unsigned record left from v0.3.0 gives way to a validly signed one. Nobody else decides `me`.
 */
export function mergeSquad(
  squad: Squad,
  me: string,
  incoming: Record<string, MemberRecord>,
  now: number,
  verify: VerifyFn = verifySignature,
): boolean {
  let changed = false;
  const entries = Object.entries(incoming).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [peer, record] of entries) {
    if (!isPlainId(peer) || !record || typeof record !== "object") continue;
    const at = typeof record.updatedAt === "string" ? Date.parse(record.updatedAt) : NaN;
    if (!Number.isFinite(at) || at > now + DAY_MS) continue;
    // Reject unverified records before touching them or the squad.
    if (!isSignedBy(squad.id, peer, record, verify)) continue;
    if (peer === me) continue;
    const known = ownMember(squad, peer);
    let newer: boolean;
    if (known) {
      const knownAt = typeof known.updatedAt === "string" ? Date.parse(known.updatedAt) : NaN;
      newer = !known.sig || at > (Number.isFinite(knownAt) ? knownAt : -Infinity);
    } else {
      newer = canAddMember(squad, record);
    }
    if (newer) {
      setMember(squad, peer, cleanRecord(record));
      changed = true;
    }
  }
  return changed;
}

/** Replaces our own record, signs it, and bumps its time if the content changed. */
export function updateOwn(
  squad: Squad,
  me: string,
  record: MemberRecord,
  now: number,
  sign: SignFn,
): boolean {
  const own = ownMember(squad, me);
  const candidate = cleanRecord({ ...record, sig: "" });
  let updatedAt: number;
  if (own) {
    if (own.sig && contentJson(own) === contentJson(candidate)) return false;
    const ownAt = typeof own.updatedAt === "string" ? Date.parse(own.updatedAt) : NaN;
    updatedAt = Math.max(now, Number.isFinite(ownAt) ? ownAt + 1 : now);
  } else {
    updatedAt = now;
  }
  const next = signRecord(squad.id, me, { ...candidate, updatedAt: new Date(updatedAt).toISOString() }, sign);
  setMember(squad, me, next);
  return true;
}

/** Everyone still in the squad, ordered by peer id like the Rust BTreeMap. */
export function presentMembers(squad: Squad): Array<[string, MemberRecord]> {
  return Object.entries(squad.members)
    .filter(([, member]) => !member.left)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/** The provider id a pool had in T3 Code before 0.5.0, to take it out again. */
export function poolId(squad: Squad, tool: string): string {
  return sanitizeT3Id(`${squad.id}-${tool}`);
}

/** Leaves the squad locally: our tombstone stays so old copies cannot bring us back. */
export function leaveSquad(squad: Squad, me: string, now: number, sign: SignFn): boolean {
  const own = ownMember(squad, me);
  const gone: MemberRecord = own
    ? { ...own, left: true, shares: [] }
    : {
        name: "",
        relayUrl: null,
        directAddrs: [],
        shares: [],
        left: true,
        updatedAt: new Date(0).toISOString(),
        sig: "",
      };
  return updateOwn(squad, me, gone, now, sign);
}
