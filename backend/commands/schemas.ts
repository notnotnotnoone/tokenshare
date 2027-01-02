// The exact argument shapes the UI and the `tokenshare` command send.
import { z } from "zod";
import { ends, planShare, policyMode, providerKind } from "../types";

function parse<T extends z.ZodType>(schema: T, args: unknown, what = "request"): z.infer<T> {
  const parsed = schema.safeParse(args);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  const where = issue && issue.path.length > 0 ? ` (${issue.path.join(".")})` : "";
  throw new Error(`That ${what} isn't valid${where}.`);
}

const noArgs = z.object({}).strict();

/** What a share is limited to, however it is sent. */
const limits = z.object({
  localProviderIds: z.array(z.string().max(64)).max(64),
  mode: policyMode,
  planShare: planShare.nullable(),
  ends,
  maxCostUsd: z.number().nullable(),
  maxTokens: z.number().nullable(),
  lenderMinRemainingPct: z.number().nullable(),
  windowSecs: z.number().nullable(),
});

const moment = z.number().finite();
const chatId = z.string().min(1).max(64);
/** What was chosen about sharing chats, by someone who had the notice in front of them. */
const shareChats = z.boolean().nullable().optional();

export const schemas = {
  get_turns: z
    .object({
      who: z.string().max(300).nullable(),
      providerId: z.string().max(64).nullable(),
      from: moment.nullable(),
      to: moment.nullable(),
      wasted: z.boolean(),
      skip: z.number().int().nonnegative(),
      limit: z.number().int().min(1).max(200),
    })
    .strict(),
  get_blocked: noArgs,
  get_chats: noArgs,
  get_chat: z.object({ chatId, epoch: z.string().max(64).nullable(), since: z.number().int().nonnegative() }).strict(),
  get_chat_picture: z.object({ chatId, pictureId: z.string().min(1).max(64) }).strict(),
  stop_turn: z.object({ turnId: z.string().min(1).max(64) }).strict(),
  dismiss_warning: z.object({ turnId: z.string().min(1).max(64), kind: z.enum(["fast", "limit", "steps", "turns"]) }).strict(),
  get_own_turns: z
    .object({ grantId: z.string().max(64).nullable(), wasted: z.boolean(), skip: z.number().int().nonnegative(), limit: z.number().int().min(1).max(200) })
    .strict(),
  set_chat_sharing: z.object({ lenderPeerId: z.string().min(1).max(128), share: z.boolean() }).strict(),
  ask_more: z.object({ grantId: z.string().min(1).max(64) }).strict(),
  answer_more: z.object({ grantId: z.string().min(1).max(64), peerId: z.string().min(1).max(128), size: moment.nullable() }).strict(),
  set_notify: z.object({ on: z.boolean() }).strict(),
  get_split: z.object({ providerId: z.string().min(1).max(64) }).strict(),
  get_usage: z.object({ providerId: z.string().min(1).max(64), from: moment, to: moment, detail: z.enum(["fine", "hour"]), limit: z.enum(["session", "weekly"]).optional() }).strict(),
  get_dashboard: noArgs,
  set_profile: z
    .object({
      displayName: z.string().max(4000),
      lenderRemainingPct: z
        .number()
        .refine(Number.isFinite, "Pick a percentage between 0 and 100.")
        .nullable(),
    })
    .strict(),
  set_lending_enabled: z.object({ enabled: z.boolean() }).strict(),
  add_local_provider: z
    .object({
      input: z
        .object({
          displayName: z.string().max(4000),
          kind: providerKind,
          commandPath: z.string().max(4096),
          commandArgs: z.array(z.string().max(4096)).max(256),
        })
        .strict(),
    })
    .strict(),
  remove_local_provider: z.object({ providerId: z.string().min(1).max(64) }).strict(),
  create_grant: z.object({ input: limits.extend({ borrowerName: z.string().max(4000) }).strict() }).strict(),
  get_grant_ticket: z.object({ grantId: z.string().min(1).max(64) }).strict(),
  revoke_grant: z.object({ grantId: z.string().min(1).max(64) }).strict(),
  redeem_code: z.object({ code: z.string().max(200_000), autoConfigureT3: z.boolean(), shareChats }).strict(),
  preview_code: z.object({ code: z.string().max(200_000) }).strict(),
  create_squad: z.object({ name: z.string().max(4000) }).strict(),
  get_squad_code: z.object({ squadId: z.string().min(1).max(64) }).strict(),
  share_with: z
    .object({
      input: limits
        .extend({ squadId: z.string().min(1).max(64), to: z.string().min(1).max(64).nullable(), replace: z.boolean().optional() })
        .strict(),
    })
    .strict(),
  answer_offer: z.object({ offerId: z.string().min(1).max(64), accept: z.boolean(), shareChats }).strict(),
  leave_squad: z.object({ squadId: z.string().min(1).max(64) }).strict(),
  remove_squad_member: z.object({ squadId: z.string().min(1).max(64), peerId: z.string().min(1).max(128) }).strict(),
  remove_borrowed_grant: z.object({ grantId: z.string().min(1).max(64) }).strict(),
  sync_all_peers: noArgs,
  get_setup: noArgs,
  check_update: noArgs,
  install_update: noArgs,
  install_claude_helper: noArgs,
  test_tool: z.object({ providerId: z.string().min(1).max(64) }).strict(),
  get_checks: z.object({ goal: z.enum(["borrow", "share", "both"]), grantId: z.string().min(1).max(64).nullable() }).strict(),
  get_agent_prompt: z
    .object({
      goal: z.enum(["borrow", "share", "both"]),
      problem: z.string().max(8000).nullable(),
      grantId: z.string().min(1).max(64).nullable(),
    })
    .strict(),
  set_background: z.object({ keepRunning: z.boolean(), startWithComputer: z.boolean() }).strict(),
  acknowledge_state_recovery: noArgs,
  list_extras: noArgs,
  set_extras: z.object({ key: z.string().min(1).max(300), ids: z.array(z.string().max(200)).max(500).nullable() }).strict(),
} satisfies Record<string, z.ZodType>;

export type CommandName = keyof typeof schemas;

export function argsFor<K extends CommandName>(command: K, args: unknown): z.infer<(typeof schemas)[K]> {
  return parse(schemas[command], args ?? {}, "request") as z.infer<(typeof schemas)[K]>;
}

/** The `tokenshare` command's local requests, as `POST /local` names them. */
const localId = z.string().min(1).max(64);
const threadId = z.string().min(1).max(300);
const localSchemas = {
  testTool: z.object({ id: localId }).strict(),
  installClaudeAddon: z.object({}).strict(),
  repairT3: z.object({ grant: localId.nullable().optional() }).strict(),
  background: z
    .object({ keepRunning: z.boolean().optional(), startWithComputer: z.boolean().optional() })
    .strict(),
  askFriend: z.object({ id: localId }).strict(),
  squadPick: z.object({ entry: localId, skip: z.array(localId).max(64) }).strict(),
  squadNote: z.object({ thread: threadId, grantId: localId, inner: threadId, started: z.boolean() }).strict(),
  squadFind: z.object({ thread: threadId }).strict(),
} satisfies Record<string, z.ZodType>;

export type LocalCommand = keyof typeof localSchemas;

export function localArgsFor<K extends LocalCommand>(
  command: K,
  args: unknown,
): z.infer<(typeof localSchemas)[K]> {
  if (!(command in localSchemas)) throw new Error(`Unknown command: ${command}`);
  return parse(localSchemas[command], args ?? {}, "request") as z.infer<(typeof localSchemas)[K]>;
}
