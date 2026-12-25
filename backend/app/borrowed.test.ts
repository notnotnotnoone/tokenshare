import { readFileSync, writeFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { upsertT3AcpProvider, upsertT3UsageSource } from "../t3/config";
import { Store } from "../store";
import type { BorrowedGrant } from "../types";
import { nowIso } from "../util";
import { removeBorrowedGrant } from "./borrowed";
import { world } from "./testing";

const computers = world();
afterEach(async () => {
  await computers.cleanUp();
});

function borrowedGrant(grantId = "grant-x"): BorrowedGrant {
  return {
    ticket: {
      version: 1,
      grantId,
      providerInstanceId: "ts-test-123",
      displayName: "Ana's Claude Code",
      lenderName: "Ana",
      lenderNodeId: "ana-peer",
      lenderRelayUrl: null,
      lenderDirectAddrs: [],
      secret: "s",
      policy: {
        mode: "perFriendBudget",
        maxCostUsd: 10,
        maxTokens: null,
        lenderMinRemainingPct: null,
        windowSecs: null,
        planShare: null,
        expiresAt: null,
      },
    },
    quota: {
      grantId,
      providerInstanceId: "ts-test-123",
      displayName: "Ana's Claude Code",
      policyMode: "perFriendBudget",
      usedPercent: 0,
      lenderRemainingPct: null,
      lenderFloorPct: null,
      resetsAt: null,
      online: true,
      paused: false,
      revoked: false,
      planShare: null,
      expiresAt: null,
    },
    t3Configured: true,
    addedAt: nowIso(1_800_000_000_000),
  };
}

function readSettings(path: string): Record<string, any> {
  return JSON.parse(readFileSync(path, "utf8"));
}

describe("removeBorrowedGrant", () => {
  it("removes the borrowed tool from state and T3 Code, and cleans up the usage source", async () => {
    const ana = await computers.computer("Ana", { t3: true });
    const grant = borrowedGrant();
    await upsertT3AcpProvider(
      ana.t3!.settingsPath,
      grant.ticket.providerInstanceId,
      grant.ticket.displayName,
      ana.t3!.shimPath,
      grant.ticket.grantId,
      4242,
    );
    await upsertT3UsageSource(ana.t3!.settingsPath, "http://127.0.0.1:4242/quotas");
    ana.store.state.borrowedGrants.push(grant);
    await ana.store.save();

    await removeBorrowedGrant(ana, "grant-x");
    expect(ana.store.state.borrowedGrants).toEqual([]);
    expect(readSettings(ana.t3!.settingsPath).providerInstances["ts-test-123"]).toBeUndefined();
    expect(readSettings(ana.t3!.settingsPath).usageLimitSources?.tokenshare).toBeUndefined();

    const reopened = await Store.open(ana.store.dataDir);
    expect(reopened.state.borrowedGrants).toEqual([]);
    await expect(removeBorrowedGrant(ana, "grant-nope")).resolves.toBeUndefined();
  });

  it("says plainly when T3 Code's copy couldn't be removed, but still forgets it here", async () => {
    const bo = await computers.computer("Bo", { t3: true });
    bo.store.state.borrowedGrants.push(borrowedGrant());
    await bo.store.save();
    writeFileSync(bo.t3!.settingsPath, "{ not json");
    await expect(removeBorrowedGrant(bo, "grant-x")).rejects.toThrow(
      "It was removed here, but TokenShare couldn't take it out of T3 Code:",
    );
    expect(bo.store.state.borrowedGrants).toEqual([]);
    expect(readFileSync(bo.t3!.settingsPath, "utf8")).toBe("{ not json");
    expect((await Store.open(bo.store.dataDir)).state.borrowedGrants).toEqual([]);
  });

  it("works when T3 Code isn't set up at all", async () => {
    const cy = await computers.computer("Cy");
    cy.store.state.borrowedGrants.push(borrowedGrant());
    await cy.store.save();
    await removeBorrowedGrant(cy, "grant-x");
    expect(cy.store.state.borrowedGrants).toEqual([]);
  });
});
