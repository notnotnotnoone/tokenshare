import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { join } from "node:path";

const t3 = vi.hoisted(() => ({
  isT3SetUp: vi.fn(async () => true),
  upsertT3AcpProvider: vi.fn(async () => undefined),
  upsertT3UsageSource: vi.fn(async () => undefined),
  removeT3AcpProvider: vi.fn(async () => true),
  repairT3: vi.fn(async () => [] as string[]),
}));

vi.mock("../t3/config", () => ({
  isT3SetUp: t3.isT3SetUp,
  upsertT3AcpProvider: t3.upsertT3AcpProvider,
  upsertT3UsageSource: t3.upsertT3UsageSource,
  removeT3AcpProvider: t3.removeT3AcpProvider,
  repairT3: t3.repairT3,
}));

import { poolId } from "../domain/squad";
import { Store } from "../store";
import type { MemberRecord, SharedSlice } from "../types";
import { nowIso } from "../util";
import { redeemCode } from "./codes";
import {
  connectSquadPools,
  contributeToSquad,
  createSquad,
  getSquadCode,
  setSquadPoolsAllowed,
} from "./squads";
import { claudeReading, world } from "./testing";

const computers = world();
beforeEach(() => {
  vi.clearAllMocks();
  t3.isT3SetUp.mockResolvedValue(true);
  t3.upsertT3AcpProvider.mockResolvedValue(undefined);
  t3.upsertT3UsageSource.mockResolvedValue(undefined);
  t3.removeT3AcpProvider.mockResolvedValue(true);
  t3.repairT3.mockResolvedValue([]);
});
afterEach(async () => {
  await computers.cleanUp();
});

function share(grantId: string, tool = "Claude Code"): SharedSlice {
  return {
    grantId,
    secret: "s",
    tool,
    planShare: { window: "weekly", percent: 10 },
    maxCostUsd: null,
    expiresAt: null,
    usedPercent: 0,
    ownerUsedPercent: 0,
    stopped: null,
    users: [],
    resetsAt: null,
  };
}

function boMember(shareList: SharedSlice[]): MemberRecord {
  return {
    name: "Bo",
    relayUrl: null,
    directAddrs: [],
    shares: shareList,
    left: false,
    updatedAt: nowIso(0),
    sig: "",
  };
}

async function withPool(log?: { warn: (message: string, error?: unknown) => void }) {
  const ana = await computers.computer("Ana", {
    t3: true,
    ...(log ? { log: { info: () => {}, warn: log.warn, error: () => {} } } : {}),
  });
  await createSquad(ana, "The crew");
  const stored = ana.store.state.squads[0];
  stored.members["bo-peer"] = boMember([share("g-bo")]);
  return { ana, stored, pool: poolId(stored, "Claude Code") };
}

describe("connectSquadPools", () => {
  it("adds a pool provider and usage source to T3 Code once, and saves it", async () => {
    const { ana, stored, pool } = await withPool();
    await connectSquadPools(ana);
    expect(t3.upsertT3AcpProvider).toHaveBeenCalledWith(
      ana.t3!.settingsPath,
      pool,
      "Claude Code (The crew)",
      ana.t3!.shimPath,
      pool,
      4242,
    );
    expect(t3.upsertT3UsageSource).toHaveBeenCalledWith(
      ana.t3!.settingsPath,
      "http://127.0.0.1:4242/quotas",
    );
    expect(stored.t3Tools).toEqual(["Claude Code"]);
    const reopened = await Store.open(ana.store.dataDir);
    expect(reopened.state.squads[0].t3Tools).toEqual(["Claude Code"]);

    await connectSquadPools(ana);
    expect(t3.upsertT3AcpProvider).toHaveBeenCalledTimes(1);
  });

  it("removes providers whose pool no longer has anyone else's share", async () => {
    const { ana, stored, pool } = await withPool();
    await connectSquadPools(ana);
    stored.members["bo-peer"].shares = [];
    await connectSquadPools(ana);
    expect(t3.removeT3AcpProvider).toHaveBeenCalledWith(ana.t3!.settingsPath, pool);
    expect(stored.t3Tools).toEqual([]);
    const reopened = await Store.open(ana.store.dataDir);
    expect(reopened.state.squads[0].t3Tools).toEqual([]);
  });

  it("respects declining T3 setup for a squad", async () => {
    const { ana, stored } = await withPool();
    setSquadPoolsAllowed(ana.store, stored.id, false);
    await connectSquadPools(ana);
    expect(t3.upsertT3AcpProvider).not.toHaveBeenCalled();
    expect(stored.t3Tools).toEqual([]);
    setSquadPoolsAllowed(ana.store, stored.id, true);
    await connectSquadPools(ana);
    expect(t3.upsertT3AcpProvider).toHaveBeenCalledTimes(1);
  });

  it("logs and skips when the connector is missing or T3 Code rejects the change", async () => {
    const warn = vi.fn();
    const { ana, stored, pool } = await withPool({ warn });
    const missing = { ...ana, shimPath: join(ana.t3!.dir, "missing-shim.cmd") };
    await connectSquadPools(missing);
    expect(t3.upsertT3AcpProvider).not.toHaveBeenCalled();
    expect(stored.t3Tools).toEqual([]);
    expect(warn).toHaveBeenCalled();

    t3.upsertT3AcpProvider.mockRejectedValueOnce(new Error("settings are locked"));
    await connectSquadPools(ana);
    expect(stored.t3Tools).toEqual([]);
    expect(stored.members["bo-peer"].shares).toHaveLength(1);
    expect(pool).toContain(stored.id);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("auto-configures a squad only when the code asks for it", async () => {
    const ana = await computers.computer("Ana");
    const bo = await computers.computer("Bo", { t3: true });
    claudeReading(ana);
    const squad = await createSquad(ana, "The crew");
    await contributeToSquad(ana, {
      squadId: squad.id,
      localProviderId: "claude-code",
      planShare: { window: "weekly", percent: 20 },
      usd: null,
      ends: { kind: "never" },
    });
    const code = await getSquadCode(ana, squad.id);
    await redeemCode(bo, code, false);
    expect(t3.upsertT3AcpProvider).not.toHaveBeenCalled();
    expect(bo.store.state.squads[0].t3Tools).toEqual([]);

    await redeemCode(bo, code, true);
    expect(t3.upsertT3AcpProvider).toHaveBeenCalledTimes(1);
    expect(bo.store.state.squads[0].t3Tools).toEqual(["Claude Code"]);
  });
});
