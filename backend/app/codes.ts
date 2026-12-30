// Making friend codes, reading them, and redeeming the ones friends send.
import { chosen } from "../peer/choices";
import type { CodePreview, Ends, Redeemed } from "../../src/types";
import type { CreateGrantInput } from "../../src/lib/api";
import { createGrant as makeGrant, isExpired, sameCode } from "../domain/grant";
import {
  decodeSquadInvite,
  decodeTickets,
  encodeTickets,
  SQUAD_PREFIX,
  TICKET_PREFIX,
} from "../domain/ticket";
import { gossipSync, PeerError, pingQuota, ticketAddr } from "../peer/client";
import { recordsFor, takeRecords } from "../peer/ledger";
import { isT3SetUp, upsertT3AcpProvider, upsertT3UsageSource } from "../t3/config";
import type {
  BorrowedGrant,
  BorrowedQuota,
  Grant,
  GrantPolicy,
  GrantTicket,
  PlanShare,
  SquadInvite,
} from "../types";
import { MAX_ADDRS } from "../types";
import { randomHex, serial, shortName } from "../util";
import type { Store } from "../store";
import {
  clock,
  daemonPort,
  quotasUrl,
  warnOnce,
  type AppContext,
} from "./context";
import { checkedWindow, endsAt, TEN_YEARS_SECS } from "./sharing";
import { joinSquad } from "./squads";
import { shimExists, t3Target } from "./t3";
import { borrowedView, grantView } from "./views";

export interface CreatedCode {
  grants: ReturnType<typeof grantView>[];
  ticketCode: string;
}

type ReadCode =
  | { kind: "friend"; tickets: GrantTicket[] }
  | { kind: "squad"; invite: SquadInvite };

function readCode(text: string): ReadCode {
  let friendError: unknown;
  try {
    return { kind: "friend", tickets: decodeTickets(text) };
  } catch (error) {
    friendError = error;
  }
  let squadError: unknown;
  try {
    return { kind: "squad", invite: decodeSquadInvite(text) };
  } catch (error) {
    squadError = error;
  }
  if (text.includes(SQUAD_PREFIX) && !text.includes(TICKET_PREFIX)) {
    throw squadError instanceof Error ? squadError : new Error(String(squadError));
  }
  throw friendError instanceof Error ? friendError : new Error(String(friendError));
}

function toolName(ticket: GrantTicket): string {
  const owner = `${ticket.lenderName}'s `;
  return ticket.displayName.startsWith(owner)
    ? ticket.displayName.slice(owner.length)
    : ticket.displayName;
}

function codeExpiry(tickets: GrantTicket[]): string | null {
  if (tickets.some((ticket) => ticket.policy.expiresAt === null)) return null;
  let latest: string | null = null;
  let latestMs = -Infinity;
  for (const ticket of tickets) {
    const at = ticket.policy.expiresAt!;
    const ms = Date.parse(at);
    if (!Number.isFinite(ms)) return null;
    if (ms > latestMs) {
      latestMs = ms;
      latest = at;
    }
  }
  return latest;
}

/** Reads a code without contacting anyone. */
export async function previewCode({ store }: AppContext, code: string): Promise<CodePreview> {
  const read = readCode(typeof code === "string" ? code : String(code ?? ""));
  if (read.kind === "squad") {
    return {
      kind: "squad",
      squadName: read.invite.name,
      invitedBy: read.invite.inviterName,
      members: read.invite.members,
    };
  }
  const { tickets } = read;
  return {
    kind: "friend",
    lenderName: tickets[0].lenderName,
    tools: tickets.map(toolName),
    policy: {
      ...tickets[0].policy,
      planShare: tickets[0].policy.planShare ? { ...tickets[0].policy.planShare } : null,
      expiresAt: codeExpiry(tickets),
    },
    shareChats: chosen(store.state, tickets[0].lenderNodeId),
  };
}

type PeerAddress = ReturnType<AppContext["network"]["addr"]>;

function ticketFor(context: AppContext, grant: Grant, addr: PeerAddress): GrantTicket {
  return {
    version: 1,
    grantId: grant.id,
    providerInstanceId: grant.providerInstanceId,
    displayName: grant.label,
    lenderName: grant.lenderName,
    lenderNodeId: context.network.id,
    lenderRelayUrl: addr.relayUrl,
    lenderDirectAddrs: addr.directAddrs.slice(0, MAX_ADDRS),
    secret: grant.secret,
    policy: {
      ...grant.policy,
      planShare: grant.policy.planShare ? { ...grant.policy.planShare } : null,
    },
  };
}

function encodeGrants(context: AppContext, grants: Grant[]): string {
  const addr = context.network.addr();
  if (!addr.relayUrl) {
    warnOnce(
      context,
      "no-relay-code",
      "TokenShare doesn't have a relay address yet, so this code may only work on this network.",
    );
  }
  const tickets = grants.map((grant) => ticketFor(context, grant, addr));
  return encodeTickets(tickets);
}

function planShareOf(raw: unknown): PlanShare | null {
  if (raw == null) return null;
  if (typeof raw !== "object") throw new Error("Pick a percentage between 1 and 100.");
  const share = raw as { window?: unknown; percent?: unknown };
  if (share.window !== "session" && share.window !== "weekly") {
    throw new Error("Pick a limit to share.");
  }
  if (typeof share.percent !== "number") throw new Error("Pick a percentage between 1 and 100.");
  return { window: share.window, percent: share.percent };
}

/** Checks what was asked for and makes one grant per tool, without keeping them yet. */
export function buildGrants(context: AppContext, input: CreateGrantInput): Grant[] {
  if (!input || typeof input !== "object") throw new Error("That request isn't valid.");
  const state = context.store.state;
  const now = clock(context);
  const borrower = shortName(typeof input.borrowerName === "string" ? input.borrowerName : "");
  if (!borrower) throw new Error("Add a name so you know whose code this is.");
  const rawIds = Array.isArray(input.localProviderIds) ? input.localProviderIds : [];
  const providerIds: string[] = [];
  for (const id of rawIds) {
    if (typeof id === "string" && !providerIds.includes(id)) providerIds.push(id);
  }
  if (providerIds.length === 0) throw new Error("Pick at least one tool to share.");

  const mode = input.mode;
  if (mode !== "perFriendBudget" && mode !== "lenderSafetyFloor" && mode !== "combined") {
    throw new Error("Pick how to limit this code.");
  }
  const maxCostRaw = input.maxCostUsd ?? null;
  if (
    maxCostRaw !== null &&
    (typeof maxCostRaw !== "number" || !Number.isFinite(maxCostRaw) || maxCostRaw <= 0)
  ) {
    throw new Error("Enter a dollar amount above zero.");
  }
  const maxTokensRaw = input.maxTokens ?? null;
  if (maxTokensRaw !== null) {
    if (
      typeof maxTokensRaw !== "number" ||
      !Number.isFinite(maxTokensRaw) ||
      !Number.isInteger(maxTokensRaw) ||
      maxTokensRaw <= 0 ||
      !Number.isSafeInteger(maxTokensRaw)
    ) {
      throw new Error("Limits have to be above zero.");
    }
  }
  const windowRaw = input.windowSecs ?? null;
  if (windowRaw !== null) {
    if (
      typeof windowRaw !== "number" ||
      !Number.isFinite(windowRaw) ||
      !Number.isInteger(windowRaw) ||
      windowRaw <= 0
    ) {
      throw new Error("Limits have to be above zero.");
    }
  }
  const windowSecs = windowRaw === null ? null : Math.min(windowRaw, TEN_YEARS_SECS);
  const floorRaw = input.lenderMinRemainingPct ?? null;
  if (
    floorRaw !== null &&
    (typeof floorRaw !== "number" || !Number.isFinite(floorRaw) || floorRaw < 1 || floorRaw >= 100)
  ) {
    throw new Error("Pick a percentage between 1 and 100.");
  }
  const planShare = planShareOf(input.planShare);
  if (planShare !== null) {
    if (!Number.isFinite(planShare.percent) || planShare.percent <= 0 || planShare.percent > 100) {
      throw new Error("Pick a percentage between 1 and 100.");
    }
  }
  const hasLimit =
    planShare !== null ||
    ((mode === "perFriendBudget" || mode === "combined") &&
      (maxCostRaw !== null || maxTokensRaw !== null)) ||
    ((mode === "lenderSafetyFloor" || mode === "combined") && floorRaw !== null);
  if (!hasLimit) throw new Error("Add a limit so friends can't use your whole plan.");
  if (!input.ends || typeof input.ends !== "object") throw new Error("invalid time value");

  const codeId = `code-${randomHex(16)}`;
  const grants: Grant[] = [];
  for (const id of providerIds) {
    const provider = state.localProviders.find((p) => p.id === id && p.enabled);
    if (!provider) throw new Error(`Local provider '${id}' not found`);
    if (planShare) checkedWindow(context, provider, planShare);
    const expiresAt = endsAt(context, provider, input.ends as Ends, now);
    const policy: GrantPolicy = {
      mode,
      maxCostUsd: maxCostRaw,
      maxTokens: maxTokensRaw,
      lenderMinRemainingPct: floorRaw,
      windowSecs,
      planShare: planShare ? { ...planShare } : null,
      expiresAt,
    };
    const grant = makeGrant(
      state.displayName,
      borrower,
      provider.displayName,
      provider.id,
      policy,
      now,
    );
    grant.codeId = codeId;
    grants.push(grant);
  }

  return grants;
}

/** Makes one grant per tool and one code for all of them. */
export async function createGrant(context: AppContext, input: CreateGrantInput): Promise<CreatedCode> {
  const grants = buildGrants(context, input);
  // Encode before saving, so a failed encode never leaves an orphan grant behind.
  const ticketCode = encodeGrants(context, grants);
  const added = new Set(grants.map((g) => g.id));
  context.store.state.issuedGrants.push(...grants);
  try {
    await context.store.save();
  } catch (error) {
    context.store.state.issuedGrants = context.store.state.issuedGrants.filter((g) => !added.has(g.id));
    throw error;
  }
  return { grants: grants.map(grantView), ticketCode };
}

/** The whole code a grant belongs to. */
export async function getGrantTicket(context: AppContext, grantId: string): Promise<string> {
  const state = context.store.state;
  const grant = state.issuedGrants.find((candidate) => candidate.id === grantId);
  if (!grant) throw new Error("Grant not found");
  if (grant.revoked) throw new Error("This code has been revoked. Ask your friend for a new one.");
  if (isExpired(grant, clock(context))) {
    throw new Error("This code has expired. Ask your friend for a new one.");
  }
  const grants = state.issuedGrants.filter((candidate) => sameCode(candidate, grant));
  return encodeGrants(context, grants);
}

const revokeQueues = new WeakMap<Store, ReturnType<typeof serial>>();

function withRevokeQueue(store: Store, work: () => Promise<void>): Promise<void> {
  let queue = revokeQueues.get(store);
  if (!queue) revokeQueues.set(store, (queue = serial()));
  return queue(work);
}

/** Ends a code or a share sent to people, with every tool on it. */
export function revokeGrant(context: AppContext, grantId: string): Promise<void> {
  return withRevokeQueue(context.store, async () => {
    const state = context.store.state;
    const grant = state.issuedGrants.find((candidate) => candidate.id === grantId);
    if (!grant) throw new Error("Grant not found");
    const targets = state.issuedGrants.filter((item) => sameCode(item, grant) && !item.revoked);
    if (targets.length === 0) return;
    for (const item of targets) item.revoked = true;
    try {
      await context.store.save();
    } catch (error) {
      for (const item of targets) item.revoked = false;
      throw error;
    }
  });
}

function notReached(ticket: GrantTicket): BorrowedQuota {
  return {
    grantId: ticket.grantId,
    providerInstanceId: ticket.providerInstanceId,
    displayName: ticket.displayName,
    policyMode: ticket.policy.mode,
    usedPercent: 0,
    lenderRemainingPct: null,
    lenderFloorPct: ticket.policy.lenderMinRemainingPct,
    resetsAt: null,
    online: false,
    paused: false,
    revoked: false,
    planShare: ticket.policy.planShare ? { ...ticket.policy.planShare } : null,
    expiresAt: ticket.policy.expiresAt,
  };
}

function stripRemotePrefix(message: string): string {
  return message.replace(/^the other computer said:\s*/, "");
}

async function redeemFriend(
  context: AppContext,
  tickets: GrantTicket[],
  autoConfigureT3: boolean,
): Promise<Redeemed> {
  const { store, network, log } = context;
  if (tickets[0].lenderNodeId === network.id) {
    throw new Error("This is your own code. Send it to a friend instead.");
  }
  // Nobody can stand in for a tool somebody else shared.
  const hasConflict = () =>
    store.state.borrowedGrants.some(({ ticket: held }) =>
      tickets.some(
        (one) =>
          one.lenderNodeId !== held.lenderNodeId &&
          (one.grantId === held.grantId || one.providerInstanceId === held.providerInstanceId),
      ),
    );
  if (hasConflict()) {
    throw new Error("This code is for something another friend already shares with you. Ask for a new one.");
  }
  const settled = await Promise.allSettled(tickets.map((ticket) => pingQuota(network, ticket)));
  // Re-check after awaiting the network so concurrent redeems cannot collide.
  if (hasConflict()) {
    throw new Error("This code is for something another friend already shares with you. Ask for a new one.");
  }
  const answers: Array<{ ticket: GrantTicket; quota: BorrowedQuota }> = [];
  for (let i = 0; i < tickets.length; i++) {
    const ticket = tickets[i];
    const outcome = settled[i];
    if (outcome.status === "fulfilled") {
      answers.push({ ticket, quota: outcome.value });
      continue;
    }
    const reason = outcome.reason;
    if (reason instanceof PeerError) {
      if (reason.code === "unknownGrant") throw new Error("Grant not found");
      throw new Error(stripRemotePrefix(reason.message));
    }
    // A friend whose computer is off still gets added, and shows up once they are back.
    answers.push({ ticket, quota: notReached(ticket) });
  }

  const addedAt = new Date(clock(context)).toISOString();
  const grants: BorrowedGrant[] = answers.map(({ ticket, quota }) => ({
    ticket: structuredClone(ticket),
    quota: structuredClone(quota),
    t3Configured: false,
    addedAt,
  }));

  // Save before touching T3 Code so a failed save never leaves an orphaned provider behind.
  const state = store.state;
  const known = new Set(grants.map((grant) => grant.ticket.grantId));
  const replaced = state.borrowedGrants.filter((grant) => known.has(grant.ticket.grantId));
  const kept = state.borrowedGrants.filter((grant) => !known.has(grant.ticket.grantId));
  state.borrowedGrants.splice(0, state.borrowedGrants.length, ...kept, ...grants);
  try {
    await store.save();
  } catch (error) {
    // Undo only this redeem's entries so concurrent additions/removals aren't clobbered.
    const rest = state.borrowedGrants.filter((grant) => !known.has(grant.ticket.grantId));
    state.borrowedGrants.splice(0, state.borrowedGrants.length, ...rest, ...replaced);
    throw error;
  }

  const target = t3Target(context);
  const wantT3 = autoConfigureT3 === true;
  let t3Ready = false;
  if (wantT3 && target) {
    if (!shimExists(target.shimPath)) {
      warnOnce(
        context,
        "missing-shim-redeem",
        "TokenShare's connector is missing, so T3 Code wasn't set up for this code.",
        new Error(String(target.shimPath ?? "no connector path")),
      );
    } else {
      try {
        t3Ready = await isT3SetUp(target.settingsPath);
      } catch {
        t3Ready = false;
      }
    }
  }
  const port = daemonPort(context);
  let usageConnected = false;
  let configuredAny = false;
  for (const grant of grants) {
    if (t3Ready && target && target.shimPath) {
      try {
        await upsertT3AcpProvider(
          target.settingsPath,
          grant.ticket.providerInstanceId,
          grant.ticket.displayName,
          target.shimPath,
          grant.ticket.grantId,
          port,
        );
        grant.t3Configured = true;
        configuredAny = true;
      } catch (error) {
        log.warn(`Couldn't add ${grant.ticket.displayName} to T3 Code`, error);
      }
    }
  }
  if (t3Ready && target) {
    try {
      await upsertT3UsageSource(target.settingsPath, quotasUrl(context));
      usageConnected = true;
    } catch (error) {
      log.warn("Couldn't add TokenShare's usage limits to T3 Code", error);
    }
  }
  if (configuredAny) {
    await store.save().catch((error) => log.warn("Couldn't save T3 Code setup status", error));
  }

  const online = grants.find((grant) => grant.quota.online);
  if (online) {
    try {
      const addr = ticketAddr(online.ticket);
      const auth = {
        kind: "grant" as const,
        grantId: online.ticket.grantId,
        secret: online.ticket.secret,
      };
      const sent = recordsFor(state, network.id, addr.id, null);
      const theirs = await gossipSync(network, addr, auth, sent);
      const added = takeRecords(state, network.id, addr.id, null, theirs, clock(context));
      if (added > 0) await store.save();
    } catch (error) {
      log.warn("Couldn't swap usage records with the friend", error);
    }
  }
  return { kind: "friend", grants: grants.map(borrowedView), usageConnected };
}

/** Adds a friend's tools, or joins a squad, from its code. */
export async function redeemCode(
  context: AppContext,
  code: string,
  autoConfigureT3: boolean,
): Promise<Redeemed> {
  const read = readCode(typeof code === "string" ? code : String(code ?? ""));
  if (read.kind === "squad") {
    return { kind: "squad", squad: await joinSquad(context, read.invite, autoConfigureT3 === true) };
  }
  return redeemFriend(context, read.tickets, autoConfigureT3 === true);
}

export const create = createGrant;
export const codeFor = getGrantTicket;
export const revoke = revokeGrant;
export const preview = previewCode;
export const redeem = redeemCode;
