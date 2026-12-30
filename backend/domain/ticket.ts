// TS- and SQ- codes: base64url JSON that people paste around chat apps.
import { z } from "zod";
import { grantPolicy, grantTicket, isoTime, squadInvite, MAX_ADDRS, type GrantTicket, type SquadInvite } from "../types";
import { isPlainId, shortName } from "../util";
import { posesAsEntry } from "./choice";
import { isEntryId } from "./direct";

export const TICKET_PREFIX = "TS-";
export const SQUAD_PREFIX = "SQ-";

const MAX_TOOLS = 16;
const MAX_TEXT = 256 * 1024;
const MAX_CANDIDATE = 64 * 1024;
const MAX_ATTEMPTS = 32;

const rawTool = z.object({
  grantId: z.string(),
  providerInstanceId: z.string(),
  displayName: z.string(),
  secret: z.string(),
  expiresAt: isoTime.nullable().optional(),
});

const rawBundle = z.object({
  version: z.number().int(),
  lenderName: z.string(),
  lenderNodeId: z.string(),
  lenderRelayUrl: z.string().nullable().default(null),
  lenderDirectAddrs: z.array(z.string()).default([]),
  policy: grantPolicy,
  tools: z.array(rawTool),
});

const rawInvite = z.object({
  version: z.number().int(),
  squadId: z.string(),
  name: z.string(),
  secret: z.string(),
  members: z.number().int().nonnegative(),
  inviterId: z.string(),
  inviterName: z.string(),
  relayUrl: z.string().nullable().default(null),
  directAddrs: z.array(z.string()).default([]),
});

function encodePayload(prefix: string, value: unknown): string {
  return `${prefix}${Buffer.from(JSON.stringify(value), "utf8").toString("base64url")}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonBytes(bytes: Buffer): unknown {
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}

/** Reads the first JSON value in a buffer, ignoring bytes after it like serde_json does. */
function firstJson(bytes: Buffer): unknown {
  const whitespace = (b: number) => b === 32 || b === 9 || b === 10 || b === 13;
  let at = 0;
  while (at < bytes.length && whitespace(bytes[at])) at++;
  if (at >= bytes.length) throw new Error("no JSON");
  const start = at;
  const open = bytes[at];
  if (open === 123 || open === 91) {
    let depth = 0;
    let quoted = false;
    let escaped = false;
    for (let i = at; i < bytes.length; i++) {
      const b = bytes[i];
      if (quoted) {
        if (escaped) escaped = false;
        else if (b === 92) escaped = true;
        else if (b === 34) quoted = false;
        continue;
      }
      if (b === 34) quoted = true;
      else if (b === 123 || b === 91) depth++;
      else if (b === 125 || b === 93) {
        depth--;
        if (depth === 0) return parseJsonBytes(bytes.subarray(start, i + 1));
      }
    }
    throw new Error("unterminated JSON");
  }
  if (open === 34) {
    let escaped = false;
    for (let i = at + 1; i < bytes.length; i++) {
      const b = bytes[i];
      if (escaped) escaped = false;
      else if (b === 92) escaped = true;
      else if (b === 34) return parseJsonBytes(bytes.subarray(start, i + 1));
    }
    throw new Error("unterminated JSON");
  }
  while (at < bytes.length && !whitespace(bytes[at]) && bytes[at] !== 44 && bytes[at] !== 93 && bytes[at] !== 125) at++;
  if (at === start) throw new Error("no JSON");
  return parseJsonBytes(bytes.subarray(start, at));
}

function decodePayload(prefix: string, rawText: string): unknown {
  if (Buffer.byteLength(rawText, "utf8") > MAX_TEXT) throw new Error("invalid ticket JSON");
  // Mirrors the UI's code detector: drop invisible characters, chat markers, and blockquote lines.
  const text = rawText
    .replace(/[\u200B-\u200D\uFEFF\u00AD`*~]/g, "")
    .replace(/^[ \t]*>+[ \t]?/gm, "");
  let problem = `ticket must start with '${prefix}'`;
  let attempts = 0;
  let from = 0;
  while (attempts < MAX_ATTEMPTS) {
    const at = text.indexOf(prefix, from);
    if (at < 0) break;
    from = at + prefix.length;
    const prev = at > 0 ? text[at - 1] : "";
    if (prev && /[A-Za-z0-9-]/.test(prev)) continue;
    attempts++;

    const letters: string[] = [];
    let tooLong = false;
    for (let i = at + prefix.length; i < text.length; i++) {
      const ch = text[i];
      const c = text.charCodeAt(i);
      if ((c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 45 || c === 95) {
        if (letters.length >= MAX_CANDIDATE) {
          tooLong = true;
          break;
        }
        letters.push(ch);
      } else if (c === 32 || c === 9 || c === 10 || c === 13 || c === 11 || c === 12 || (c > 127 && /\s/.test(ch))) {
        continue;
      } else {
        break;
      }
    }
    if (tooLong) {
      problem = "invalid base64url ticket payload";
      continue;
    }
    let payload = letters.join("");
    if (payload.length % 4 === 1) payload = payload.slice(0, -1);
    let bytes: Buffer;
    try {
      bytes = Buffer.from(payload, "base64url");
    } catch {
      problem = "invalid base64url ticket payload";
      continue;
    }
    try {
      return firstJson(bytes);
    } catch {
      problem = "invalid ticket JSON";
    }
  }
  throw new Error(problem);
}

/** Makes one code from the tickets of one lender. */
export function encodeTickets(tickets: GrantTicket[]): string {
  if (tickets.length === 0) throw new Error("Grant not found");
  if (tickets.length > MAX_TOOLS) throw new Error(`A code can carry at most ${MAX_TOOLS} tools.`);
  const [first] = tickets;
  if (tickets.length === 1) return encodePayload(TICKET_PREFIX, first);

  const policyKey = (ticket: GrantTicket) => {
    const p = ticket.policy;
    return JSON.stringify([
      p.mode,
      p.maxCostUsd,
      p.maxTokens,
      p.lenderMinRemainingPct,
      p.windowSecs,
      p.planShare?.window ?? null,
      p.planShare?.percent ?? null,
    ]);
  };
  const policy = policyKey(first);
  for (const ticket of tickets.slice(1)) {
    if (
      ticket.lenderNodeId !== first.lenderNodeId ||
      ticket.lenderName !== first.lenderName ||
      policyKey(ticket) !== policy
    ) {
      throw new Error("A code can only carry tools from one friend with the same sharing rules.");
    }
  }

  const bundle = {
    version: 2,
    lenderName: first.lenderName,
    lenderNodeId: first.lenderNodeId,
    lenderRelayUrl: first.lenderRelayUrl,
    lenderDirectAddrs: first.lenderDirectAddrs,
    policy: { ...first.policy, expiresAt: null },
    tools: tickets.map((ticket) => ({
      grantId: ticket.grantId,
      providerInstanceId: ticket.providerInstanceId,
      displayName: ticket.displayName,
      secret: ticket.secret,
      expiresAt: ticket.policy.expiresAt,
    })),
  };
  return encodePayload(TICKET_PREFIX, bundle);
}

function ticketVersion(value: unknown): number {
  if (!isRecord(value)) return 0;
  const version = value.version;
  return typeof version === "number" && Number.isInteger(version) && version >= 0 ? version : 0;
}

/** Reads a friend's code into one ticket per tool. */
export function decodeTickets(text: string): GrantTicket[] {
  const value = decodePayload(TICKET_PREFIX, text);
  const version = ticketVersion(value);
  let tickets: GrantTicket[] = [];

  if (version === 1) {
    const raw = { ...(value as Record<string, unknown>) };
    if (typeof raw.displayName === "string") raw.displayName = shortName(raw.displayName);
    if (typeof raw.lenderName === "string") raw.lenderName = shortName(raw.lenderName);
    if (Array.isArray(raw.lenderDirectAddrs)) raw.lenderDirectAddrs = raw.lenderDirectAddrs.slice(0, MAX_ADDRS);
    const parsed = grantTicket.safeParse(raw);
    if (!parsed.success) throw new Error("invalid ticket JSON");
    tickets = [parsed.data];
  } else if (version === 2) {
    const parsed = rawBundle.safeParse(value);
    if (!parsed.success) throw new Error("invalid ticket JSON");
    const bundle = parsed.data;
    if (bundle.tools.length > MAX_TOOLS) throw new Error("invalid ticket JSON");
    const lenderName = shortName(bundle.lenderName);
    const lenderDirectAddrs = bundle.lenderDirectAddrs.slice(0, MAX_ADDRS);
    const seen = new Set<string>();
    const seenProviders = new Set<string>();
    for (const tool of bundle.tools) {
      const ticket = grantTicket.safeParse({
        version: 1,
        grantId: tool.grantId,
        providerInstanceId: tool.providerInstanceId,
        displayName: shortName(tool.displayName),
        lenderName,
        lenderNodeId: bundle.lenderNodeId,
        lenderRelayUrl: bundle.lenderRelayUrl,
        lenderDirectAddrs: [...lenderDirectAddrs],
        secret: tool.secret,
        policy: {
          ...bundle.policy,
          expiresAt: tool.expiresAt !== undefined ? tool.expiresAt : bundle.policy.expiresAt,
        },
      });
      if (!ticket.success) throw new Error("invalid ticket JSON");
      if (seen.has(ticket.data.grantId) || seenProviders.has(ticket.data.providerInstanceId)) {
        throw new Error("invalid ticket JSON");
      }
      seen.add(ticket.data.grantId);
      seenProviders.add(ticket.data.providerInstanceId);
      tickets.push(ticket.data);
    }
  } else {
    throw new Error(`unsupported ticket version ${version}`);
  }

  const sound = (ticket: GrantTicket) =>
    isPlainId(ticket.grantId) &&
    isPlainId(ticket.providerInstanceId) &&
    ticket.providerInstanceId.startsWith("ts-") &&
    !isEntryId(ticket.providerInstanceId) &&
    !posesAsEntry(ticket.grantId) &&
    isPlainId(ticket.secret) &&
    isPlainId(ticket.lenderNodeId);
  if (tickets.length === 0 || !tickets.every(sound)) throw new Error("ticket is missing required fields");
  return tickets;
}

export function encodeSquadInvite(invite: SquadInvite): string {
  return encodePayload(SQUAD_PREFIX, invite);
}

export function decodeSquadInvite(text: string): SquadInvite {
  const value = decodePayload(SQUAD_PREFIX, text);
  const raw = rawInvite.safeParse(value);
  if (!raw.success) throw new Error("invalid ticket JSON");
  if (raw.data.version !== 1) throw new Error(`unsupported ticket version ${raw.data.version}`);
  const parsed = squadInvite.safeParse({
    ...raw.data,
    name: shortName(raw.data.name),
    inviterName: shortName(raw.data.inviterName),
    directAddrs: raw.data.directAddrs.slice(0, MAX_ADDRS),
  });
  if (!parsed.success) throw new Error("ticket is missing required fields");
  return parsed.data;
}
