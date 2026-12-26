// Reusable steps for the two-copy tests: add the fake tool, make and redeem codes, open ACP.
import { join } from "node:path";
import type { BorrowedGrant, Ends, Grant, PlanShare, PolicyMode, Redeemed } from "../../src/types";
import type { AcpClient, T3Provider } from "./acp";
import { repoRoot } from "./build";
import type { Copy } from "./copy";
import type { World } from "./world";

export const FAKE_AGENT = join(repoRoot, "test", "fixtures", "fake-agent.mjs");

export interface LocalTool {
  id: string;
  displayName: string;
  kind: string;
  commandPath: string;
  commandArgs: string[];
  enabled: boolean;
}

export async function addFakeTool(
  copy: Copy,
  options: { displayName: string; kind?: "customAcp" | "openCode" | "claudeCode" },
): Promise<LocalTool> {
  return copy.invoke<LocalTool>("add_local_provider", {
    input: {
      displayName: options.displayName,
      kind: options.kind ?? "customAcp",
      commandPath: process.execPath,
      commandArgs: [FAKE_AGENT],
    },
  });
}

export interface GrantSpec {
  borrowerName?: string;
  mode?: PolicyMode;
  planShare?: PlanShare | null;
  ends?: Ends;
  maxCostUsd?: number | null;
  maxTokens?: number | null;
  lenderMinRemainingPct?: number | null;
  windowSecs?: number | null;
}

export async function createGrant(
  lender: Copy,
  providerIds: string[],
  spec: GrantSpec = {},
): Promise<{ grants: Grant[]; ticketCode: string }> {
  return lender.invoke<{ grants: Grant[]; ticketCode: string }>("create_grant", {
    input: {
      borrowerName: spec.borrowerName ?? "Bo",
      localProviderIds: providerIds,
      mode: spec.mode ?? "perFriendBudget",
      planShare: spec.planShare ?? null,
      ends: spec.ends ?? { kind: "never" },
      maxCostUsd: spec.maxCostUsd ?? null,
      maxTokens: spec.maxTokens ?? null,
      lenderMinRemainingPct: spec.lenderMinRemainingPct ?? null,
      windowSecs: spec.windowSecs ?? null,
    },
  });
}

export async function redeemCode(
  borrower: Copy,
  code: string,
  autoConfigureT3 = true,
  shareChats: boolean | null = null,
): Promise<{ redeemed: Redeemed; grants: BorrowedGrant[] }> {
  const redeemed = await borrower.invoke<Redeemed>("redeem_code", { code, autoConfigureT3, shareChats });
  if (redeemed.kind !== "friend") throw new Error(`expected a friend code, got ${redeemed.kind}`);
  return { redeemed, grants: redeemed.grants };
}

export interface IssuedGrant {
  provider: LocalTool;
  grants: Grant[];
  grant: Grant;
  ticketCode: string;
  redeemed: Redeemed;
  borrowed: BorrowedGrant[];
}

export async function issueToBorrower(
  world: World,
  options: {
    toolName: string;
    kind?: "customAcp" | "openCode" | "claudeCode";
    grant?: GrantSpec;
    autoConfigureT3?: boolean;
  },
): Promise<IssuedGrant> {
  const provider = await addFakeTool(world.a, { displayName: options.toolName, kind: options.kind });
  const created = await createGrant(world.a, [provider.id], options.grant);
  const { redeemed, grants: borrowed } = await redeemCode(
    world.b,
    created.ticketCode,
    options.autoConfigureT3 ?? true,
  );
  const grant = created.grants[0];
  if (!grant) throw new Error("create_grant returned no grants");
  return { provider, grants: created.grants, grant, ticketCode: created.ticketCode, redeemed, borrowed };
}

export async function openAcp(
  world: World,
  grantId: string,
  cwd = world.project.dir,
): Promise<{ client: AcpClient; thread: string; provider: T3Provider }> {
  const { client, provider } = await world.connectFromSettings(grantId);
  try {
    await client.initialize();
    const thread = await client.newSession(cwd);
    return { client, thread, provider };
  } catch (error) {
    await client.close().catch(() => {});
    throw error;
  }
}
