import { promises as fs, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultState, holdFolder, isHeld, Store } from "./store";
import { writeAtomic } from "./util";

let dir: string;
beforeEach(() => (dir = mkdtempSync(join(tmpdir(), "ts-store-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** As written by the first Rust version. */
const OLD = {
  displayName: "Lee",
  lendingEnabled: true,
  daemonPort: 4242,
  lenderRemainingPct: 100.0,
  localProviders: [],
  issuedGrants: [
    {
      id: "grant-1", providerInstanceId: "ts-1", label: "Lee's Claude", lenderName: "Lee", borrowerName: "Bo",
      localProviderId: "claude-code", secret: "s",
      policy: { mode: "combined", maxCostUsd: 15.0, maxTokens: null, lenderMinRemainingPct: 30.0, windowSecs: 18000 },
      usage: { usedCostUsd: 1.0, usedTokens: 5, turns: 1, windowStartedAt: "2026-01-01T00:00:00Z" },
      revoked: false, createdAt: "2026-01-01T00:00:00.123456789Z",
    },
  ],
  borrowedGrants: [
    {
      ticket: {
        version: 1, grantId: "g", providerInstanceId: "ts-2", displayName: "Jo's Claude", lenderName: "Jo",
        lenderNodeId: "n", lenderRelayUrl: null, secret: "s",
        policy: { mode: "perFriendBudget", maxCostUsd: 5.0, maxTokens: null, lenderMinRemainingPct: null, windowSecs: null },
      },
      quota: {
        grantId: "g", providerInstanceId: "ts-2", displayName: "Jo's Claude", policyMode: "perFriendBudget",
        usedPercent: 3.0, lenderRemainingPct: null, lenderFloorPct: null, resetsAt: null, online: true, revoked: false,
      },
      t3Configured: true, addedAt: "2026-01-01T00:00:00Z",
    },
  ],
  ledger: { records: {} },
};

describe("Store", () => {
  it("loads a state file from the Rust app, keeping a copy of it", async () => {
    writeFileSync(join(dir, "state.json"), JSON.stringify(OLD));
    const store = await Store.open(dir);
    expect(store.loadError).toBeNull();
    expect([store.state.issuedGrants.length, store.state.borrowedGrants.length, store.state.squads.length]).toEqual([1, 1, 0]);
    expect(store.state.lenderRemainingPct).toBeNull();
    expect(JSON.parse(readFileSync(join(dir, "state.v030.json"), "utf8"))).toEqual(OLD);
    const again = await Store.open(dir);
    expect(again.state).toEqual(store.state);
  });

  it("ends squad pools from 0.4.1, and keeps codes and squads", async () => {
    const pooled = { ...OLD.issuedGrants[0], id: "grant-2", squadId: "squad-1" };
    const member = { name: "Bo", relayUrl: null, directAddrs: [], shares: [], left: false, updatedAt: "2026-01-01T00:00:00Z", sig: "" };
    const before = {
      ...OLD,
      schema: 2,
      issuedGrants: [OLD.issuedGrants[0], pooled],
      squads: [{ id: "squad-1", name: "Crew", secret: "s", members: { bo: member }, t3Tools: ["Claude Code"], lastUsed: {} }],
    };
    writeFileSync(join(dir, "state.json"), JSON.stringify(before));
    const { state } = await Store.open(dir);
    expect(state.issuedGrants.map(({ id, revoked }) => [id, revoked])).toEqual([["grant-1", false], ["grant-2", true]]);
    expect(state.squads[0]).toMatchObject({ name: "Crew", members: { bo: { name: "Bo" } }, t3Tools: ["Claude Code"] });
    expect(state.borrowedGrants).toHaveLength(1);
    expect(state.lenderRemainingPct).toBe(100);
    expect(JSON.parse(readFileSync(join(dir, "state.v041.json"), "utf8"))).toEqual(before);
  });

  it("sets an unreadable file aside and says so, instead of wiping it", async () => {
    writeFileSync(join(dir, "state.json"), "{ not json");
    const store = await Store.open(dir);
    expect(store.loadError).toMatch(/started fresh/);
    const aside = readdirSync(dir).find((name) => name.startsWith("state.unreadable-"))!;
    expect(readFileSync(join(dir, aside), "utf8")).toBe("{ not json");
  });

  it("saves changes made at the same time", async () => {
    const store = await Store.open(dir);
    await Promise.all([1, 2, 3, 4, 5].map((n) => store.update((s) => void (s.daemonPort = 5000 + n))));
    expect((await Store.open(dir)).state.daemonPort).toBe(5005);
  });

  it("gives every loaded state its own lists and ledger", () => {
    const [one, two] = [defaultState(), defaultState()];
    expect(one.ledger.records).not.toBe(two.ledger.records);
    expect(one.squads).not.toBe(two.squads);
    expect(one.sharedThreads).not.toBe(two.sharedThreads);
  });

  it("keeps one network key", async () => {
    const store = await Store.open(dir);
    const first = await store.identity();
    expect(first.length).toBe(32);
    expect(await (await Store.open(dir)).identity()).toEqual(first);
  });

  it("lets only one program hold the folder", async () => {
    const release = await holdFolder(dir);
    expect(await isHeld(dir)).toBe(true);
    await expect(holdFolder(dir)).rejects.toThrow("Another TokenShare");
    await release();
    expect(await isHeld(dir)).toBe(false);
    await (await holdFolder(dir))();
  });

  it("counts a share as in use until its last session ends", async () => {
    const store = await Store.open(dir);
    const one = store.useShare("g");
    const two = store.useShare("g");
    one();
    one();
    expect(store.using()).toEqual(["g"]);
    two();
    expect(store.using()).toEqual([]);
  });

  it("removes temporary file if writeAtomic fails during write or sync", async () => {
    const target = join(dir, "state.json");
    const realOpen = fs.open.bind(fs);
    const openSpy = vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await realOpen(...args);
      vi.spyOn(handle, "sync").mockRejectedValueOnce(new Error("ENOSPC: no space left"));
      return handle;
    });
    try {
      await expect(writeAtomic(target, "{}")).rejects.toThrow("ENOSPC");
    } finally {
      openSpy.mockRestore();
    }
    expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("falls back to exclusive copy when hard links are unsupported in identity()", async () => {
    const store = await Store.open(dir);
    const linkError = Object.assign(new Error("EXDEV: cross-device link"), { code: "EXDEV" });
    const linkSpy = vi.spyOn(fs, "link").mockRejectedValueOnce(linkError);
    try {
      const key = await store.identity();
      expect(key.length).toBe(32);
      expect(await store.identity()).toEqual(key);
    } finally {
      linkSpy.mockRestore();
    }
    expect(readdirSync(dir).filter((name) => name.includes(".tmp"))).toEqual([]);
  });

  it("does not disguise non-EADDRINUSE lock errors as another running instance", async () => {
    const realCreateServer = net.createServer.bind(net);
    const createSpy = vi.spyOn(net, "createServer").mockImplementation((...args) => {
      const server = realCreateServer(...(args as [any]));
      vi.spyOn(server, "listen").mockImplementation((() => {
        process.nextTick(() => server.emit("error", Object.assign(new Error("EINVAL: bad pipe"), { code: "EINVAL" })));
        return server;
      }) as typeof server.listen);
      return server;
    });
    try {
      await expect(holdFolder(dir)).rejects.toThrow("EINVAL");
    } finally {
      createSpy.mockRestore();
    }
  });
});
