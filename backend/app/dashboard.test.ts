import { afterEach, describe, expect, it } from "vitest";
import type { CreateGrantInput } from "../../src/lib/api";
import { insertRecord, newUsageRecord } from "../domain/scoreboard";
import { createGrant } from "./codes";
import {
  dashboardBorrowedGrants,
  dashboardIssuedGrants,
  dashboardLeaderboard,
  dashboardParts,
  dashboardSquads,
} from "./dashboard";
import { createSquad, squadViews } from "./squads";
import { world } from "./testing";

const computers = world();
afterEach(async () => {
  await computers.cleanUp();
});

describe("dashboard parts", () => {
  it("shows grants, borrowed tools, squads and the leaderboard without any secrets", async () => {
    const ana = await computers.computer("Ana");
    const input: CreateGrantInput = {
      borrowerName: "Bo",
      localProviderIds: ["claude-code"],
      mode: "perFriendBudget",
      planShare: null,
      ends: { kind: "never" },
      maxCostUsd: 10,
      maxTokens: null,
      lenderMinRemainingPct: null,
      windowSecs: null,
    };
    await createGrant(ana, input);
    ana.store.state.borrowedGrants.push({
      ticket: {
        version: 1,
        grantId: "grant-from",
        providerInstanceId: "ts-from-123",
        displayName: "Bo's Claude Code",
        lenderName: "Bo",
        lenderNodeId: "bo-peer",
        lenderRelayUrl: null,
        lenderDirectAddrs: [],
        secret: "secret-ticket",
        policy: {
          mode: "perFriendBudget",
          maxCostUsd: 5,
          maxTokens: null,
          lenderMinRemainingPct: null,
          windowSecs: null,
          planShare: null,
          expiresAt: null,
        },
      },
      quota: {
        grantId: "grant-from",
        providerInstanceId: "ts-from-123",
        displayName: "Bo's Claude Code",
        policyMode: "perFriendBudget",
        usedPercent: 10,
        lenderRemainingPct: null,
        lenderFloorPct: null,
        resetsAt: null,
        online: true,
        paused: false,
        revoked: false,
        planShare: null,
        expiresAt: null,
      },
      t3Configured: false,
      addedAt: new Date(ana.time).toISOString(),
    });
    const record = newUsageRecord(
      "grant-from",
      "bo-peer",
      ana.network.id,
      "Bo",
      "Ana",
      "Claude Code",
      100,
      50,
      0,
      1.5,
      ana.time,
    );
    expect(insertRecord(ana.store.state.ledger, record)).toBe(true);
    await createSquad(ana, "The crew");

    const parts = dashboardParts(ana);
    expect(parts.issuedGrants).toHaveLength(1);
    expect((parts.issuedGrants[0] as { secret?: string }).secret).toBeUndefined();
    expect((ana.store.state.issuedGrants[0] as { secret?: string }).secret).toBeDefined();
    expect(parts.borrowedGrants).toHaveLength(1);
    expect((parts.borrowedGrants[0].ticket as { secret?: string }).secret).toBeUndefined();
    expect((parts.borrowedGrants[0].ticket as { version?: number }).version).toBeUndefined();
    expect(parts.squads).toEqual(squadViews(ana));
    expect(parts.squads[0]).toMatchObject({ name: "The crew" });
    expect(parts.leaderboard.map((m) => m.displayName).sort()).toEqual(["Ana", "Bo"]);
    expect(parts.leaderboard.find((m) => m.peerId === "bo-peer")?.donatedUsd).toBe(1.5);

    expect(dashboardIssuedGrants(ana.store.state)).toEqual(parts.issuedGrants);
    expect(dashboardBorrowedGrants(ana.store.state)).toEqual(parts.borrowedGrants);
    expect(dashboardSquads(ana)).toEqual(parts.squads);
    expect(dashboardLeaderboard(ana.store.state)).toEqual(parts.leaderboard);
  });
});
