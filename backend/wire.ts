// Messages between computers. Every one is one line of JSON and is parsed with these before use.
import { z } from "zod";
import { MAX_REF_CHANGES } from "./git/workspace";
import { borrowedQuota, grantTicket, isoTime, MAX_SECS, memberRecord, plainId, planLeft, usageRecord } from "./types";

export const ALPN_ACP = "tokenshare/acp/2";
export const ALPN_CONTROL = "tokenshare/control/2";

/** The most one message may be: attachments and diffs travel inside ACP lines. */
export const MAX_ACP_LINE = 32 * 1024 * 1024;
export const MAX_CONTROL_LINE = 16 * 1024 * 1024;
export const MAX_HELLO_LINE = 256 * 1024;

const nullable = <T extends z.ZodType>(schema: T) => schema.nullable().default(null);
const commitOid = z.string().regex(/^[0-9a-f]{40,64}$/);
const shadowRef = z.string().regex(/^refs\/tokenshare\/[A-Za-z0-9_-]{1,64}$/);

/** Git's own rules for a branch or tag name, near enough. Git checks it again before using it. */
const refName = z.string().max(250).regex(/^(?![-/.])(?!.*(?:\.\.|@\{|\/\/|\.lock$|[/.]$))[^\s~^:?*[\\\p{Cc}]+$/u);
const refChange = z.object({ name: refName, from: nullable(commitOid), to: nullable(commitOid) });
const refChanges = z.array(refChange).max(MAX_REF_CHANGES);

/** The borrower's branch and name, so git works in the lender's copy. */
const copyGit = z.object({
  branch: nullable(refName),
  remote: z.string().regex(/^[A-Za-z0-9_][\w.-]{0,99}$/).catch("origin"),
  name: z.string().max(200),
  email: z.string().max(200),
});

/** The commits, branches and pushes made in the lender's copy. */
const gitChange = z.object({
  head: nullable(z.object({ branch: nullable(refName), oid: commitOid })),
  branches: refChanges,
  tags: refChanges,
  pushes: z.array(refChange.extend({ name: refName.regex(/^refs\/(heads|tags)\//) })).max(MAX_REF_CHANGES),
});

/**
 * Whether the borrower lets the lender see their chats, and when they chose (their clock, in milliseconds).
 * Missing from versions before 0.6.0, which can't tell them about it, so missing means no.
 */
export const chatChoice = z.object({ share: z.boolean(), at: z.number().int().nonnegative() });

/**
 * The first line a borrower sends on an ACP stream. Who they are comes from the connection itself,
 * never from this message.
 */
export const acpHello = z.object({
  grantId: plainId,
  secret: plainId,
  sessionId: plainId,
  borrowerName: z.string().max(200),
  /** Older versions prove squad membership here. Nothing reads it now. */
  squad: nullable(z.object({ squadId: plainId, secret: plainId, record: memberRecord })),
  chats: chatChoice.nullish().catch(null),
});

export const borrowerFrame = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("syncBeforePrompt"),
    shadowRef,
    commitOid,
    /** Missing from versions before 0.4.3, and dropped when git there has a name this can't carry. */
    git: copyGit.nullish().catch(null),
    /** The project's shared Git remote, which both computers must be able to reach. */
    gitRemoteUrl: z.string().max(2048),
    /** The tool's own id for the thread, once it has one. Each thread keeps its own copy. */
    acpSessionId: nullable(z.string().max(256)),
  }),
  z.object({
    type: z.literal("acpJsonRpc"),
    line: z.string(),
    /** Where in the repository a session opens, when it isn't the top folder. */
    subfolder: nullable(z.string().max(1024)),
  }),
  z.object({ type: z.literal("syncAfterPrompt"), shadowRef, acpSessionId: nullable(z.string().max(256)) }),
  z.object({ type: z.literal("close") }),
]);

/** What a lender says about a turn that ended, for the friend's own list. */
const turnTold = z.object({
  usd: z.number().nonnegative(),
  tokens: z.number().nonnegative(),
  steps: z.number().int().nonnegative(),
  end: z.enum(["done", "stopped", "failed"]),
  why: z.string().max(40).nullable(),
  model: nullable(z.string().max(300)),
});

export const lenderFrame = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ready"), sessionId: plainId, quota: borrowedQuota }),
  z.object({ type: z.literal("syncAck"), ok: z.boolean(), newCommitOid: nullable(commitOid), error: nullable(z.string()), git: gitChange.nullish() }),
  z.object({ type: z.literal("acpJsonRpc"), line: z.string() }),
  /** `turn` is what the turn that just ended came to. Missing from versions before 0.6.0. */
  z.object({ type: z.literal("quotaUpdate"), quota: borrowedQuota, turn: turnTold.nullish().catch(null) }),
  z.object({ type: z.literal("denied"), message: z.string(), quota: borrowedQuota }),
  z.object({ type: z.literal("error"), message: z.string() }),
]);

/** What the sender has left on their own plans. A bad one is dropped instead of breaking the sync. */
const ownPlans = z.array(planLeft).max(16).default(() => []).catch(() => []);

/** How a caller shows it may swap ledger records. */
export const gossipAuth = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("grant"), grantId: plainId, secret: plainId }),
  z.object({ kind: z.literal("squad"), squadId: plainId, secret: plainId }),
]);

export const controlRequest = z.discriminatedUnion("type", [
  z.object({ type: z.literal("pingQuota"), grantId: plainId, secret: plainId }),
  z.object({ type: z.literal("gossipSync"), auth: gossipAuth, records: z.array(usageRecord).max(5000) }),
  z.object({
    type: z.literal("squadSync"),
    squadId: plainId,
    secret: plainId,
    members: z.record(z.string(), memberRecord),
    sentAt: isoTime.optional(),
    plans: ownPlans,
  }),
  /** Shares for the person asked, repeated until they answer. */
  z.object({
    type: z.literal("offerShare"),
    squadId: plainId,
    secret: plainId,
    offerId: plainId,
    startSecs: nullable(z.number().int().positive().max(MAX_SECS)),
    items: z.array(z.object({ ticket: grantTicket, tool: z.string().min(1).max(80) })).min(1).max(64),
  }),
  z.object({ type: z.literal("answerShare"), offerId: plainId, accept: z.boolean() }),
  /** A choice made while a session may be open. A new session says it in its hello. */
  z.object({ type: z.literal("chatChoice"), grantId: plainId, secret: plainId, choice: chatChoice }),
  /** Asks for a bigger share, repeated until it is answered. */
  z.object({ type: z.literal("askMore"), grantId: plainId, secret: plainId, askId: plainId }),
]);

export const controlError = z.enum(["unknownGrant", "notMember", "badRequest", "other"]).catch("other");

export const controlResponse = z.discriminatedUnion("type", [
  z.object({ type: z.literal("quota"), quota: borrowedQuota }),
  z.object({ type: z.literal("gossipAck"), records: z.array(usageRecord).max(5000) }),
  z.object({ type: z.literal("squad"), members: z.record(z.string(), memberRecord), plans: ownPlans }),
  z.object({ type: z.literal("offerAnswer"), answer: z.enum(["asked", "accepted", "declined"]) }),
  z.object({ type: z.literal("noted") }),
  z.object({ type: z.literal("moreAnswer"), answer: z.enum(["asked", "given", "declined"]) }),
  z.object({ type: z.literal("error"), message: z.string(), code: controlError.default("other") }),
]);

export type ChatChoice = z.infer<typeof chatChoice>;
export type TurnTold = z.infer<typeof turnTold>;
export type AcpHello = z.infer<typeof acpHello>;
export type BorrowerFrame = z.infer<typeof borrowerFrame>;
export type LenderFrame = z.infer<typeof lenderFrame>;
export type GossipAuth = z.infer<typeof gossipAuth>;
export type ControlRequest = z.infer<typeof controlRequest>;
export type ControlResponse = z.infer<typeof controlResponse>;
