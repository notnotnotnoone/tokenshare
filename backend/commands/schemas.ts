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

export const schemas = {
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
  create_grant: z
    .object({
      input: z
        .object({
          borrowerName: z.string().max(4000),
          localProviderIds: z.array(z.string().max(64)).max(64),
          mode: policyMode,
          planShare: planShare.nullable(),
          ends,
          maxCostUsd: z.number().nullable(),
          maxTokens: z.number().nullable(),
          lenderMinRemainingPct: z.number().nullable(),
          windowSecs: z.number().nullable(),
        })
        .strict(),
    })
    .strict(),
  get_grant_ticket: z.object({ grantId: z.string().min(1).max(64) }).strict(),
  revoke_grant: z.object({ grantId: z.string().min(1).max(64) }).strict(),
  redeem_code: z.object({ code: z.string().max(200_000), autoConfigureT3: z.boolean() }).strict(),
  preview_code: z.object({ code: z.string().max(200_000) }).strict(),
  create_squad: z.object({ name: z.string().max(4000) }).strict(),
  get_squad_code: z.object({ squadId: z.string().min(1).max(64) }).strict(),
  contribute_to_squad: z
    .object({
      input: z
        .object({
          squadId: z.string().min(1).max(64),
          localProviderId: z.string().min(1).max(64),
          planShare: planShare.nullable(),
          usd: z.number().nullable(),
          ends,
        })
        .strict(),
    })
    .strict(),
  undo_squad_contribution: z
    .object({
      squadId: z.string().min(1).max(64),
      grantId: z.string().min(1).max(64),
      previousPercent: z
        .number()
        .refine(Number.isFinite, "Pick a percentage between 1 and 100.")
        .nullable(),
    })
    .strict(),
  take_back_from_squad: z
    .object({ squadId: z.string().min(1).max(64), grantId: z.string().min(1).max(64).nullable() })
    .strict(),
  leave_squad: z.object({ squadId: z.string().min(1).max(64) }).strict(),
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
} satisfies Record<string, z.ZodType>;

export type CommandName = keyof typeof schemas;

export function argsFor<K extends CommandName>(command: K, args: unknown): z.infer<(typeof schemas)[K]> {
  return parse(schemas[command], args ?? {}, "request") as z.infer<(typeof schemas)[K]>;
}

/** The `tokenshare` command's local requests, as `POST /local` names them. */
const localId = z.string().min(1).max(64);
const localSchemas = {
  testTool: z.object({ id: localId }).strict(),
  installClaudeAddon: z.object({}).strict(),
  repairT3: z.object({ grant: localId.nullable().optional() }).strict(),
  background: z
    .object({ keepRunning: z.boolean().optional(), startWithComputer: z.boolean().optional() })
    .strict(),
  askFriend: z.object({ id: localId }).strict(),
} satisfies Record<string, z.ZodType>;

export type LocalCommand = keyof typeof localSchemas;

export function localArgsFor<K extends LocalCommand>(
  command: K,
  args: unknown,
): z.infer<(typeof localSchemas)[K]> {
  if (!(command in localSchemas)) throw new Error(`Unknown command: ${command}`);
  return parse(localSchemas[command], args ?? {}, "request") as z.infer<(typeof localSchemas)[K]>;
}
