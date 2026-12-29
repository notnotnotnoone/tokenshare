// Shapes shared by the whole backend. Saved state keeps the JSON shapes of the Rust app, so an
// existing ~/.tokenshare carries over. Everything that arrives from another computer or from disk
// is parsed with these schemas before use.
import { z } from "zod";

export const PLAIN_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** About a century. Larger durations overflow date maths and mean "forever" anyway. */
export const MAX_SECS = 100 * 365 * 24 * 3600;
export const MAX_ADDRS = 32;

export const plainId = z.string().regex(PLAIN_ID);
export const isoTime = z.iso.datetime({ offset: true });
const text = (max: number) => z.string().max(max);
const amount = z.number().nonnegative();
const count = z.number().int().nonnegative();
const percent = z.number().min(0).max(100);
const orNull = <T extends z.ZodType>(schema: T) => schema.nullable().default(null);

export const providerKind = z.enum(["claudeCode", "openCode", "customAcp"]);
export const planWindow = z.enum(["session", "weekly"]);
export const policyMode = z.enum(["perFriendBudget", "lenderSafetyFloor", "combined"]);

export const localProvider = z.object({
  id: z.string().min(1).max(64),
  displayName: text(200),
  kind: providerKind,
  commandPath: z.string(),
  commandArgs: z.array(z.string()),
  enabled: z.boolean(),
});

export const planShare = z.object({ window: planWindow, percent: z.number().gt(0).max(100) });

export const ends = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("never") }),
  z.object({ kind: z.literal("reset"), window: planWindow }),
  z.object({ kind: z.literal("after"), secs: z.number().int().positive().max(MAX_SECS) }),
]);

export const grantPolicy = z.object({
  mode: policyMode.default("perFriendBudget"),
  maxCostUsd: orNull(amount),
  maxTokens: orNull(count),
  lenderMinRemainingPct: orNull(percent),
  windowSecs: orNull(z.number().int().positive().max(MAX_SECS)),
  planShare: orNull(planShare),
  expiresAt: orNull(isoTime),
});

export const grantUsage = z.object({
  usedCostUsd: amount.default(0),
  usedTokens: count.default(0),
  turns: count.default(0),
  windowStartedAt: isoTime,
  planUsedPct: amount.default(0),
  planResetsAt: orNull(isoTime),
});

/** Someone in a group who was sent a share, and what they said to it. */
export const recipient = z.object({
  peerId: plainId,
  name: text(80),
  /** "waiting" hasn't reached them. "asked" has. "outdated" means their app is too old for it. */
  answer: z.enum(["waiting", "asked", "accepted", "declined", "outdated"]),
});

/** Set on a grant sent straight to people in a group, instead of through a code. */
export const directGrant = z.object({
  squadId: plainId,
  /** Sent to everyone in the group at the time, who all draw from it. */
  everyone: z.boolean(),
  /** How long it lasts from the first yes. Null once that has turned into an end time. */
  startSecs: orNull(z.number().int().positive().max(MAX_SECS)),
  to: z.array(recipient).min(1).max(64),
});

export const grant = z.object({
  id: plainId,
  providerInstanceId: z.string().max(64),
  label: text(200),
  lenderName: text(200),
  borrowerName: text(200),
  localProviderId: z.string().max(64),
  secret: plainId,
  policy: grantPolicy,
  usage: grantUsage,
  revoked: z.boolean(),
  createdAt: isoTime,
  codeId: orNull(z.string()),
  /** Only on shares put in a squad's pool before 0.4.2, which have all ended. */
  squadId: orNull(z.string()),
  direct: directGrant.nullish(),
});

export const grantTicket = z.object({
  version: z.number().int(),
  grantId: plainId,
  // A key in T3 Code's settings. It must not name one of the user's own providers.
  providerInstanceId: z.string().regex(/^ts-[A-Za-z0-9_-]{0,61}$/),
  displayName: text(200),
  lenderName: text(200),
  lenderNodeId: z.string().min(1).max(128),
  lenderRelayUrl: orNull(text(512)),
  lenderDirectAddrs: z.array(text(64)).max(MAX_ADDRS).default(() => []),
  secret: plainId,
  policy: grantPolicy,
});

export const borrowedQuota = z.object({
  grantId: plainId,
  providerInstanceId: z.string().max(64),
  displayName: text(200),
  policyMode,
  usedPercent: percent,
  lenderRemainingPct: orNull(z.number()),
  lenderFloorPct: orNull(z.number()),
  resetsAt: orNull(isoTime),
  /** False when the lender can't be reached or has paused. */
  online: z.boolean(),
  /** The lender answered, and has paused sharing. */
  paused: z.boolean().default(false),
  revoked: z.boolean(),
  planShare: orNull(planShare),
  expiresAt: orNull(isoTime),
});

export const borrowedGrant = z.object({
  ticket: grantTicket,
  quota: borrowedQuota,
  t3Configured: z.boolean(),
  addedAt: isoTime,
  /** Their TokenShare said it didn't know the code, which a reset or restored state also does. */
  unknownToLender: z.boolean().optional(),
  /** Sent straight here by someone in a group. All of one person's shares of a tool are one entry in T3 Code. */
  direct: z.object({ tool: text(80), squadId: plainId }).optional(),
});

/** Shares someone in a group sent here together, waiting for a yes or no. */
export const offer = z.object({
  id: plainId,
  squadId: plainId,
  lenderPeerId: plainId,
  startSecs: orNull(z.number().int().positive().max(MAX_SECS)),
  receivedAt: isoTime,
  items: z.array(z.object({ ticket: grantTicket, tool: text(80) })).min(1).max(64),
  /** Said no while their computer was away. Kept until it hears. */
  declined: z.boolean().optional(),
});

export const activeSession = z.object({
  sessionId: plainId,
  grantId: plainId,
  borrowerName: text(200),
  borrowerPeerId: z.string().default(""),
  providerLabel: text(200),
  startedAt: isoTime,
});

/** Who a thread belongs to and which project copy it uses. */
export const sharedThread = z.object({
  grantId: plainId,
  folder: plainId,
  /** Whose it is, so it carries on when their next share of the same tool takes over. */
  peerId: z.string().max(128).optional(),
});

export const usageRecord = z.object({
  recordId: z.string().min(1).max(64),
  grantId: text(64),
  lenderPeerId: text(128),
  borrowerPeerId: text(128),
  lenderName: text(200),
  borrowerName: text(200),
  providerLabel: text(200),
  inputTokens: count,
  outputTokens: count,
  cachedTokens: count,
  estimatedUsd: amount.max(1_000_000),
  timestamp: isoTime,
});

export const scoreboardLedger = z.object({ records: z.record(z.string(), usageRecord) });

export const poolUser = z.object({ peerId: plainId, name: text(80), since: isoTime });
export const shareStop = z.enum(["paused", "used", "planEmpty", "unreadable", "other"]).catch("other");

/** Something one squad member put in the pool, with what another member needs to use it. */
export const sharedSlice = z.object({
  grantId: plainId,
  secret: plainId,
  tool: z.string().min(1).max(80),
  planShare: orNull(planShare),
  maxCostUsd: orNull(z.number().positive()),
  expiresAt: orNull(isoTime),
  usedPercent: percent,
  ownerUsedPercent: percent.default(0),
  stopped: orNull(shareStop),
  users: z.array(poolUser).max(16).default(() => []),
  resetsAt: orNull(isoTime),
});

/** What one squad member says about themselves. Signed, so only they can change it. */
export const memberRecord = z.object({
  name: text(80),
  relayUrl: orNull(text(512)),
  directAddrs: z.array(text(64)).max(MAX_ADDRS).default(() => []),
  shares: z.array(sharedSlice).max(32).default(() => []),
  left: z.boolean().default(false),
  updatedAt: isoTime,
  /** Hex ed25519 signature by the member's own key. Empty for a record nobody signed yet. */
  sig: z.string().max(256).default(""),
});

/** Signed note saying a dead or offline member was removed. If they return with a newer record, they rejoin. */
export const memberRemoval = z.object({
  at: isoTime,
  by: plainId,
  sig: z.string().max(256),
});

export const squad = z.object({
  id: plainId,
  name: text(80),
  secret: plainId,
  /** By peer id. People who left stay, so nobody's old copy brings them back. */
  members: z.record(z.string(), memberRecord),
  /** Signed removals of dead/offline members, by removed peer id. */
  removed: z.record(z.string(), memberRemoval).optional(),
  /** Pools already added to T3 Code, by tool name. */
  t3Tools: z.array(z.string()).default(() => []),
  /** Joined with "add it to T3 Code for me" unticked. */
  t3OptOut: z.boolean().optional(),
  /** The share last used from each pool, so its threads can be opened again. */
  lastUsed: z.record(z.string(), z.string()).default(() => ({})),
});

export const squadInvite = z.object({
  version: z.number().int(),
  squadId: z.string().regex(/^squad-[A-Za-z0-9_-]{1,58}$/),
  name: text(80),
  secret: plainId,
  members: count,
  inviterId: plainId,
  inviterName: text(80),
  relayUrl: orNull(text(512)),
  directAddrs: z.array(text(64)).max(MAX_ADDRS).default(() => []),
});

export const toolStatus = z.enum(["ready", "missing", "signedOut", "failed"]);
export const toolCheck = z.object({ status: toolStatus, detail: orNull(z.string()), checkedAt: isoTime });

export const quotaSource = z.enum(["t3Code", "cli"]);
export const quotaWindow = z.object({
  id: z.string(),
  label: z.string(),
  usedPercent: z.number(),
  resetsAt: orNull(isoTime),
});
export const quotaReading = z.object({
  source: quotaSource,
  checkedAt: isoTime,
  windows: z.array(quotaWindow),
});

/** What someone in a squad has left on one of their own tools. */
export const planLeft = z.object({
  tool: z.string().min(1).max(80),
  windows: z.array(z.object({ window: z.enum(["session", "weekly"]), left: percent, resetsAt: orNull(isoTime) })).min(1).max(2),
});

export const persistedState = z.object({
  /** 1 for files written by the Rust app, which had no such field. */
  schema: z.number().int().default(1),
  displayName: text(200),
  lendingEnabled: z.boolean(),
  daemonPort: z.number().int().min(1).max(65535).default(4242),
  /** Typed in by the lender, for tools whose limits can't be read. */
  lenderRemainingPct: orNull(percent),
  localProviders: z.array(localProvider).default(() => []),
  issuedGrants: z.array(grant).default(() => []),
  borrowedGrants: z.array(borrowedGrant).default(() => []),
  ledger: scoreboardLedger.default(() => ({ records: {} })),
  /** How each local provider did the last time it was tested, by provider id. */
  toolChecks: z.record(z.string(), toolCheck).default(() => ({})),
  /** Threads friends have opened, by the tool's own session id. */
  sharedThreads: z.record(z.string(), sharedThread).default(() => ({})),
  keepRunning: z.boolean().default(false),
  squads: z.array(squad).default(() => []),
  offers: z.array(offer).default(() => []),
  /** Whose tools were said yes to, so more of the same goes straight in. */
  accepted: z.array(z.object({ peerId: plainId, tool: text(80) })).default(() => []),
  /** Entries for people in groups that were put in T3 Code, by provider id, with the name they have there. */
  t3Direct: z.record(z.string(), z.string()).default(() => ({})),
  /**
   * Which of the lender's skills and connectors a friend's Claude may use, by who it is for: a peer
   * id, `code:<name>` or `everyone:<squad id>`. Missing means nobody chose.
   */
  extras: z.record(z.string().max(300), z.array(z.string().max(200)).max(500)).default(() => ({})),
  /** The share last used through each of those entries, so its threads can be opened again. */
  lastUsed: z.record(z.string(), z.string()).default(() => ({})),
  /**
   * Whether each lender may see your chats with their tools, by their peer id. Missing means the notice
   * hasn't been seen, and then nothing is shared. `told` is whether their computer knows the choice.
   */
  chatChoices: z.record(z.string(), z.object({ share: z.boolean(), at: count, told: z.boolean() })).default(() => ({})),
  /** Asking a lender for more, by the share it is about. Kept until they answer. */
  asks: z.record(z.string(), z.object({ id: plainId, at: isoTime, answer: z.enum(["waiting", "asked", "given", "declined", "outdated"]) })).default(() => ({})),
  /** Friends who asked for more, by the share it is about. */
  askedForMore: z
    .record(z.string(), z.object({ id: plainId, peerId: plainId, name: text(80), at: isoTime, answer: z.enum(["asked", "given", "declined"]) }))
    .default(() => ({})),
  /** Who has each chat opened from a "Squad" entry, by the id T3 Code knows it by. */
  squadChats: z
    .record(
      z.string(),
      z.object({
        /** The person's own entry, which the chat goes on through. */
        entry: z.string().max(64),
        peerId: plainId,
        name: text(200),
        tool: text(80),
        /** What the tool on their computer calls it. */
        inner: z.string().max(300),
        /** Whether anything was sent. Before that it can still go to someone else. */
        started: z.boolean(),
        at: isoTime,
      }),
    )
    .default(() => ({})),
  /** Desktop notifications. */
  notify: z.boolean().default(true),
});

export type ProviderKind = z.infer<typeof providerKind>;
export type PlanWindow = z.infer<typeof planWindow>;
export type PolicyMode = z.infer<typeof policyMode>;
export type LocalProvider = z.infer<typeof localProvider>;
export type PlanShare = z.infer<typeof planShare>;
export type Ends = z.infer<typeof ends>;
export type GrantPolicy = z.infer<typeof grantPolicy>;
export type GrantUsage = z.infer<typeof grantUsage>;
export type Grant = z.infer<typeof grant>;
export type Recipient = z.infer<typeof recipient>;
export type DirectGrant = z.infer<typeof directGrant>;
export type Offer = z.infer<typeof offer>;
export type GrantTicket = z.infer<typeof grantTicket>;
export type BorrowedQuota = z.infer<typeof borrowedQuota>;
export type BorrowedGrant = z.infer<typeof borrowedGrant>;
export type ActiveSession = z.infer<typeof activeSession>;
export type SharedThread = z.infer<typeof sharedThread>;
export type UsageRecord = z.infer<typeof usageRecord>;
export type ScoreboardLedger = z.infer<typeof scoreboardLedger>;
export type PoolUser = z.infer<typeof poolUser>;
export type ShareStop = z.infer<typeof shareStop>;
export type SharedSlice = z.infer<typeof sharedSlice>;
export type MemberRecord = z.infer<typeof memberRecord>;
export type MemberRemoval = z.infer<typeof memberRemoval>;
export type Squad = z.infer<typeof squad>;
export type SquadInvite = z.infer<typeof squadInvite>;
export type ToolStatus = z.infer<typeof toolStatus>;
export type ToolCheck = z.infer<typeof toolCheck>;
export type QuotaSource = z.infer<typeof quotaSource>;
export type QuotaWindow = z.infer<typeof quotaWindow>;
export type QuotaReading = z.infer<typeof quotaReading>;
export type PlanLeft = z.infer<typeof planLeft>;
export type PersistedState = z.infer<typeof persistedState>;
