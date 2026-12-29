// Messages between computers. Every one is one line of JSON and is parsed with these before use.
import { z } from "zod";
import { CHUNK, MAX_PACK, MAX_REFS, MAX_SHALLOW } from "./git/pack";
import { REF_NAME } from "./git/remote";
import { MAX_REF_CHANGES } from "./git/workspace";
import { borrowedQuota, grantTicket, isoTime, MAX_SECS, memberRecord, memberRemoval, plainId, planLeft, usageRecord } from "./types";

export const ALPN_ACP = "tokenshare/acp/2";
export const ALPN_CONTROL = "tokenshare/control/2";

/** The most one message may be: attachments and diffs travel inside ACP lines. */
export const MAX_ACP_LINE = 32 * 1024 * 1024;
export const MAX_CONTROL_LINE = 16 * 1024 * 1024;
export const MAX_HELLO_LINE = 256 * 1024;

const nullable = <T extends z.ZodType>(schema: T) => schema.nullable().default(null);
const commitOid = z.string().regex(/^[0-9a-f]{40,64}$/);
const shadowRef = z.string().regex(/^refs\/tokenshare\/[A-Za-z0-9_-]{1,64}$/);

const refName = z.string().max(250).regex(REF_NAME);
const refChange = z.object({ name: refName, from: nullable(commitOid), to: nullable(commitOid) });
const refChanges = z.array(refChange).max(MAX_REF_CHANGES);

/** The borrower's branch and name, so git works in the lender's copy. */
const copyGit = z.object({
  branch: nullable(refName),
  remote: z.string().regex(/^[A-Za-z0-9_][\w.-]{0,99}$/).catch("origin"),
  name: z.string().max(200),
  email: z.string().max(200),
});

const refsAt = z.array(z.object({ name: refName, oid: commitOid })).max(MAX_REFS);

/** A project sent straight from the borrower's computer. */
const directProject = z.object({
  project: z.string().regex(/^[0-9a-f]{32}$/),
  name: z.string().max(200),
  hasRemote: z.boolean(),
  main: nullable(refName),
  remote: refsAt,
  local: refsAt,
  tags: refsAt,
  shallow: z.array(commitOid).max(MAX_SHALLOW),
});

/** Which exchange this is about: anything left over from an earlier one is ignored. */
const exchange = z.number().int().positive();
const packBytes = { total: z.number().int().positive().max(MAX_PACK), data: z.base64().max(Math.ceil(CHUNK / 3) * 4) };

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
    /** The project's shared Git remote, which both computers must be able to reach unless `direct` is there. */
    gitRemoteUrl: z.string().max(2048),
    /** Set when the snapshot was sent in packs. Only to a lender that said `direct` when it was ready. */
    direct: directProject.nullish(),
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
  /** Asks which commits of a project the lender has, before a pack with the rest. */
  z.object({ type: z.literal("projectAsk"), id: exchange, project: z.string().regex(/^[0-9a-f]{32}$/), sha256: z.boolean() }),
  z.object({ type: z.literal("pack"), id: exchange, ...packBytes }),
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
  /** `direct` means projects can be sent straight here. Missing from versions before 0.7.0. */
  z.object({ type: z.literal("ready"), sessionId: plainId, quota: borrowedQuota, direct: z.boolean().optional().catch(false) }),
  z.object({ type: z.literal("projectHave"), id: exchange, oids: z.array(commitOid).max(3 * MAX_REFS + 1) }),
  /** How much of a pack has arrived. */
  z.object({ type: z.literal("packAck"), id: exchange, got: z.number().int().nonnegative() }),
  z.object({ type: z.literal("packDone"), id: exchange, error: z.string().max(1000).nullable() }),
  /** What a turn made, ahead of the `syncAck` that names it. */
  z.object({ type: z.literal("pack"), ...packBytes }),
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
    removed: z.record(z.string(), memberRemoval).optional(),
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
  z.object({ type: z.literal("squad"), members: z.record(z.string(), memberRecord), removed: z.record(z.string(), memberRemoval).optional(), plans: ownPlans }),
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
