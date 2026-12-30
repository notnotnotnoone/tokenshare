// Asking another computer one question and waiting for its answer.
import { isIP } from "node:net";
import type { z } from "zod";
import { receiveAs, type Channel, type Network, type PeerAddr } from "../net/channel";
import type { BorrowedQuota, GrantTicket, MemberRecord, MemberRemoval, Offer, PlanLeft, Squad, UsageRecord } from "../types";
import { withTimeout } from "../util";
import {
  ALPN_CONTROL,
  controlResponse,
  MAX_CONTROL_LINE,
  type ChatChoice,
  type controlError,
  type ControlRequest,
  type ControlResponse,
  type GossipAuth,
} from "../wire";

/** How long to wait for another computer before treating it as off. */
export const PEER_TIMEOUT_MS = 8_000;
/** Most member records one squad message may carry: 64 people, and 64 who left. */
export const MAX_SYNC_MEMBERS = 128;
const MAX_RECORDS = 5_000;
const UNREACHED = "Couldn't reach the other computer in time";

/** The other computer answered, and said no. Anything else thrown here means it wasn't reached. */
export class PeerError extends Error {
  constructor(
    message: string,
    readonly code: z.infer<typeof controlError>,
  ) {
    super(message);
  }
}

function isSocketAddr(text: string): boolean {
  const parts = /^(?:\[([^\]]+)\]|([^:]+)):(\d{1,5})$/.exec(text);
  if (!parts) return false;
  const port = Number(parts[3]);
  const validHost = parts[1] !== undefined ? isIP(parts[1]) === 6 : isIP(parts[2]) === 4;
  return validHost && port > 0 && port <= 65535;
}

function isRelayUrl(text: string): boolean {
  if (!text || text.length > 512) return false;
  try {
    const protocol = new URL(text).protocol;
    return protocol === "https:" || protocol === "http:";
  } catch {
    return false;
  }
}

/** Where to find a peer. Addresses that can't be read are left out rather than failing the call. */
export function peerAddr(id: string, relayUrl: string | null, directAddrs: string[]): PeerAddr {
  return {
    id,
    relayUrl: relayUrl && isRelayUrl(relayUrl) ? relayUrl : null,
    directAddrs: directAddrs.filter(isSocketAddr),
  };
}

export const ticketAddr = (ticket: GrantTicket) =>
  peerAddr(ticket.lenderNodeId, ticket.lenderRelayUrl, ticket.lenderDirectAddrs);

export const memberAddr = (peerId: string, member: MemberRecord) =>
  peerAddr(peerId, member.relayUrl, member.directAddrs);

async function ask<T extends ControlResponse["type"]>(
  network: Network,
  addr: PeerAddr,
  request: ControlRequest,
  expected: T,
  timeoutMs: number,
): Promise<Extract<ControlResponse, { type: T }>> {
  let channel: Channel | undefined;
  let over = false;
  const talk = async () => {
    channel = await network.connect(addr, ALPN_CONTROL, timeoutMs);
    if (over) {
      void channel.close().catch(() => {});
      throw new Error(UNREACHED);
    }
    await channel.send(request);
    return receiveAs(channel, controlResponse, MAX_CONTROL_LINE);
  };
  try {
    const answer = await withTimeout(talk(), timeoutMs, UNREACHED);
    if (answer?.type === "error") {
      throw new PeerError(`the other computer said: ${answer.message.slice(0, 300)}`, answer.code);
    }
    if (answer?.type !== expected) throw new Error("The other computer sent an answer TokenShare didn't expect.");
    return answer as Extract<ControlResponse, { type: T }>;
  } finally {
    over = true;
    // Not awaited: a peer that stopped reading must not hold this up.
    void channel?.close().catch(() => {});
  }
}

export async function pingQuota(
  network: Network,
  ticket: GrantTicket,
  timeoutMs = PEER_TIMEOUT_MS,
): Promise<BorrowedQuota> {
  const request = { type: "pingQuota", grantId: ticket.grantId, secret: ticket.secret } as const;
  const { quota } = await ask(network, ticketAddr(ticket), request, "quota", timeoutMs);
  // The lender doesn't get to say which of this computer's providers these numbers belong to.
  return { ...quota, grantId: ticket.grantId, providerInstanceId: ticket.providerInstanceId };
}

/** Sends records and returns theirs, unmerged: pass them through `takeRecords` before keeping any. */
export async function gossipSync(
  network: Network,
  addr: PeerAddr,
  auth: GossipAuth,
  records: UsageRecord[],
  timeoutMs = PEER_TIMEOUT_MS,
): Promise<UsageRecord[]> {
  const request = { type: "gossipSync", auth, records: records.slice(0, MAX_RECORDS) } as const;
  return (await ask(network, addr, request, "gossipAck", timeoutMs)).records;
}

/** Sends shares to someone in a group and returns what they have said to them so far. */
export async function offerShare(
  network: Network,
  addr: PeerAddr,
  squad: Squad,
  offer: Pick<Offer, "id" | "startSecs" | "items">,
): Promise<"asked" | "accepted" | "declined"> {
  const { id: offerId, startSecs, items } = offer;
  const request = { type: "offerShare", squadId: squad.id, secret: squad.secret, offerId, startSecs, items } as const;
  return (await ask(network, addr, request, "offerAnswer", PEER_TIMEOUT_MS)).answer;
}

/** Tells the person who offered shares yes or no. */
export async function answerShare(network: Network, addr: PeerAddr, offerId: string, accept: boolean): Promise<void> {
  await ask(network, addr, { type: "answerShare", offerId, accept }, "offerAnswer", PEER_TIMEOUT_MS);
}

/** Tells a lender whether they may see your chats with their tools. */
export async function sendChatChoice(network: Network, ticket: GrantTicket, choice: ChatChoice): Promise<void> {
  const request = { type: "chatChoice", grantId: ticket.grantId, secret: ticket.secret, choice } as const;
  await ask(network, ticketAddr(ticket), request, "noted", PEER_TIMEOUT_MS);
}

/** Asks for a bigger share, and returns what they have said to that so far. */
export async function askMore(network: Network, ticket: GrantTicket, askId: string): Promise<"asked" | "given" | "declined"> {
  const request = { type: "askMore", grantId: ticket.grantId, secret: ticket.secret, askId } as const;
  return (await ask(network, ticketAddr(ticket), request, "moreAnswer", PEER_TIMEOUT_MS)).answer;
}

/**
 * Returns the peer's member records, unmerged: pass them through `mergeSquad`, which checks who
 * signed each. `squad` must hold this computer's own signed record (see `refreshOwn`).
 */
export async function squadSync(
  network: Network,
  addr: PeerAddr,
  squad: Squad,
  timeoutMs = PEER_TIMEOUT_MS,
): Promise<Record<string, MemberRecord>> {
  return (await squadSwap(network, addr, squad, [], timeoutMs)).members;
}

/** The same, and each side also says what it has left on its own plans. */
export async function squadSwap(
  network: Network,
  addr: PeerAddr,
  squad: Squad,
  plans: PlanLeft[],
  timeoutMs = PEER_TIMEOUT_MS,
): Promise<{ members: Record<string, MemberRecord>; removed?: Record<string, MemberRemoval>; plans: PlanLeft[] }> {
  const request = {
    type: "squadSync",
    squadId: squad.id,
    secret: squad.secret,
    members: squad.members,
    ...(squad.removed && Object.keys(squad.removed).length > 0 ? { removed: squad.removed } : {}),
    plans,
  } as const;
  const answer = await ask(network, addr, request, "squad", timeoutMs);
  if (Object.keys(answer.members).length > MAX_SYNC_MEMBERS) throw new Error("That squad is too big.");
  return { members: answer.members, removed: answer.removed, plans: answer.plans };
}
