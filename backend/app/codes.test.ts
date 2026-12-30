import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CreateGrantInput } from "../../src/lib/api";
import { newUsageRecord, insertRecord } from "../domain/scoreboard";
import { Store } from "../store";
import { createGrant, getGrantTicket, previewCode, redeemCode, revokeGrant } from "./codes";
import { claudeReading, world } from "./testing";

const computers = world();
afterEach(async () => {
  vi.restoreAllMocks();
  await computers.cleanUp();
});

const base = (overrides: Partial<CreateGrantInput> = {}): CreateGrantInput => ({
  borrowerName: "Bo",
  localProviderIds: ["claude-code"],
  mode: "perFriendBudget",
  planShare: null,
  ends: { kind: "never" },
  maxCostUsd: 10,
  maxTokens: null,
  lenderMinRemainingPct: null,
  windowSecs: null,
  ...overrides,
});

describe("createGrant", () => {
  it("validates names, tools, limits and percentages before changing anything", async () => {
    const ana = await computers.computer("Ana");
    await expect(createGrant(ana, base({ borrowerName: "   " }))).rejects.toThrow(
      "Add a name so you know whose code this is.",
    );
    await expect(createGrant(ana, base({ localProviderIds: [] }))).rejects.toThrow(
      "Pick at least one tool to share.",
    );
    await expect(createGrant(ana, base({ maxCostUsd: 0 }))).rejects.toThrow(
      "Enter a dollar amount above zero.",
    );
    await expect(createGrant(ana, base({ maxCostUsd: null, maxTokens: 0 }))).rejects.toThrow(
      "Limits have to be above zero.",
    );
    await expect(createGrant(ana, base({ maxCostUsd: null, windowSecs: 0 }))).rejects.toThrow(
      "Limits have to be above zero.",
    );
    for (const floor of [0, 100, 150, Number.NaN]) {
      await expect(
        createGrant(ana, base({ mode: "combined", lenderMinRemainingPct: floor })),
      ).rejects.toThrow("Pick a percentage between 1 and 100.");
    }
    await expect(
      createGrant(ana, base({ maxCostUsd: null, maxTokens: null, planShare: null })),
    ).rejects.toThrow("Add a limit so friends can't use your whole plan.");
    expect(ana.store.state.issuedGrants).toEqual([]);

    ana.store.state.localProviders[0].enabled = false;
    await expect(createGrant(ana, base())).rejects.toThrow("Local provider 'claude-code' not found");
    expect(ana.store.state.issuedGrants).toEqual([]);
  });

  it("keeps the random suffix and caps huge windows and floors", async () => {
    const ana = await computers.computer("Ana");
    const over = await createGrant(ana, base({ maxCostUsd: 5, windowSecs: 1e15 }));
    expect(over.grants[0].policy.windowSecs).toBe(10 * 365 * 24 * 3600);
    expect(over.grants[0].policy.expiresAt).toBeNull();
    expect(over.grants[0].providerInstanceId.length).toBeLessThanOrEqual(64);
    expect(over.grants[0].providerInstanceId).toMatch(/^ts-/);

    const two = await createGrant(ana, base({ localProviderIds: ["claude-code", "opencode"] }));
    expect(two.grants).toHaveLength(2);
    expect(two.grants[0].providerInstanceId).not.toBe(two.grants[1].providerInstanceId);
  });

  it("makes one code covering several tools, each ending at its own reset", async () => {
    const ana = await computers.computer("Ana");
    claudeReading(ana);
    const fiveHours = 5 * 3600_000;
    ana.setReading("opencode", [
      { id: "five_hour", label: "Session", usedPercent: 0, resetsAt: ana.time + fiveHours },
      { id: "seven_day", label: "Weekly", usedPercent: 0, resetsAt: ana.time + 7 * 86_400_000 },
    ]);
    const made = await createGrant(
      ana,
      base({
        localProviderIds: ["claude-code", "opencode"],
        ends: { kind: "reset", window: "session" },
      }),
    );
    expect(made.grants).toHaveLength(2);
    expect(new Set(made.grants.map((grant) => grant.codeId)).size).toBe(1);
    expect(made.grants[0].policy.expiresAt).toBe(new Date(ana.time + 3 * 3600_000).toISOString());
    expect(made.grants[1].policy.expiresAt).toBe(new Date(ana.time + fiveHours).toISOString());
    expect((made.grants[0] as { secret?: string }).secret).toBeUndefined();
    expect(made.ticketCode.startsWith("TS-")).toBe(true);

    const shown = await previewCode(ana, made.ticketCode);
    expect(shown).toMatchObject({
      kind: "friend",
      lenderName: "Ana",
      tools: ["Claude Code", "OpenCode"],
    });
    if (shown.kind === "friend") {
      expect(shown.policy.expiresAt).toBe(new Date(ana.time + fiveHours).toISOString());
    }

    const again = await getGrantTicket(ana, made.grants[0].id);
    expect((await previewCode(ana, again)).kind).toBe("friend");

    await revokeGrant(ana, made.grants[1].id);
    expect(ana.store.state.issuedGrants.every((grant) => grant.revoked)).toBe(true);
    await expect(getGrantTicket(ana, made.grants[0].id)).rejects.toThrow("revoked");
    await expect(revokeGrant(ana, "grant-nope")).rejects.toThrow("Grant not found");
    await expect(getGrantTicket(ana, "grant-nope")).rejects.toThrow("Grant not found");
  });

  it("rejects codes that have expired and never leaves grants behind on a failed encode", async () => {
    const ana = await computers.computer("Ana");
    const made = await createGrant(ana, base({ ends: { kind: "after", secs: 60 } }));
    expect((await getGrantTicket(ana, made.grants[0].id)).startsWith("TS-")).toBe(true);
    ana.advance(61_000);
    await expect(getGrantTicket(ana, made.grants[0].id)).rejects.toThrow("expired");

    const cy = await computers.computer("Cy");
    const grant = await createGrant(cy, base());
    vi.spyOn(cy.network, "addr").mockImplementation(() => {
      throw new Error("no address right now");
    });
    await expect(getGrantTicket(cy, grant.grants[0].id)).rejects.toThrow("no address right now");

    const bu = await computers.computer("Bu");
    const before = bu.store.state.issuedGrants.length;
    const spy = vi.spyOn(bu.network, "addr").mockImplementation(() => {
      throw new Error("no address right now");
    });
    await expect(createGrant(bu, base())).rejects.toThrow("no address right now");
    expect(bu.store.state.issuedGrants.length).toBe(before);
    spy.mockRestore();
  });

  it("shares a limit from an old T3 Code snapshot while its window is still running", async () => {
    const ana = await computers.computer("Ana");
    const hour = 3600_000;
    ana.setReading(
      "opencode",
      [
        { id: "go_rolling", label: "Go · Session", usedPercent: 0, resetsAt: ana.time + hour },
        { id: "go_weekly", label: "Go · Weekly", usedPercent: 0, resetsAt: ana.time + 4 * 24 * hour },
        { id: "go_monthly", label: "Go · Monthly", usedPercent: 56, resetsAt: ana.time + 14 * 24 * hour },
      ],
      ana.time - 2 * hour,
    );
    const made = await createGrant(
      ana,
      base({
        localProviderIds: ["opencode"],
        planShare: { window: "session", percent: 50 },
        maxCostUsd: null,
        ends: { kind: "reset", window: "session" },
      }),
    );
    expect(made.grants).toHaveLength(1);
    expect(made.grants[0].policy.expiresAt).toBe(new Date(ana.time + hour).toISOString());
  });

  it("refuses a plan share on any unreadable tool and invents no reset time", async () => {
    const ana = await computers.computer("Ana");
    claudeReading(ana);
    await expect(
      createGrant(
        ana,
        base({
          localProviderIds: ["claude-code", "opencode"],
          planShare: { window: "session", percent: 30 },
          ends: { kind: "reset", window: "session" },
        }),
      ),
    ).rejects.toThrow("OpenCode");
    expect(ana.store.state.issuedGrants).toEqual([]);

    const bo = await computers.computer("Bo");
    bo.setReading("claude-code", [
      { id: "five_hour", label: "Session", usedPercent: 10, resetsAt: null },
      { id: "seven_day", label: "Weekly", usedPercent: 0, resetsAt: bo.time + 7 * 86_400_000 },
    ]);
    await expect(
      createGrant(bo, base({ ends: { kind: "reset", window: "session" } })),
    ).rejects.toThrow("can't read when Claude Code's 5-hour limit resets");
    expect(bo.store.state.issuedGrants).toEqual([]);

    const cy = await computers.computer("Cy");
    cy.setReading("claude-code", [
      { id: "five_hour", label: "Session", usedPercent: 0, resetsAt: null },
      { id: "seven_day", label: "Weekly", usedPercent: 0, resetsAt: cy.time + 7 * 86_400_000 },
    ]);
    const made = await createGrant(cy, base({ ends: { kind: "reset", window: "session" } }));
    expect(Date.parse(made.grants[0].policy.expiresAt!)).toBe(cy.time + 5 * 3600_000);
  });
});

describe("redeemCode", () => {
  it("redeems a friend's code, adds it to T3 Code, saves it, and swaps the ledger", async () => {
    const ana = await computers.computer("Ana");
    const bo = await computers.computer("Bo", { t3: true });
    claudeReading(ana);
    const made = await createGrant(ana, base());
    const grant = ana.store.state.issuedGrants[0];
    grant.usage.usedCostUsd = 5;
    const lent = newUsageRecord(
      grant.id,
      ana.network.id,
      bo.network.id,
      "Ana",
      "Bo",
      "Claude Code",
      10,
      20,
      0,
      0.5,
      ana.time,
    );
    expect(insertRecord(ana.store.state.ledger, lent)).toBe(true);

    const redeemed = await redeemCode(bo, made.ticketCode, true);
    expect(redeemed.kind).toBe("friend");
    if (redeemed.kind !== "friend") return;
    expect(redeemed.usageConnected).toBe(true);
    expect(redeemed.grants).toHaveLength(1);
    const shown = redeemed.grants[0];
    expect(shown.t3Configured).toBe(true);
    expect(shown.quota).toMatchObject({
      grantId: grant.id,
      providerInstanceId: grant.providerInstanceId,
      online: true,
      paused: false,
      revoked: false,
      usedPercent: 50,
    });
    expect((shown.ticket as { secret?: string }).secret).toBeUndefined();
    expect(bo.store.state.borrowedGrants[0].ticket.secret).toBe(grant.secret);

    const settings = JSON.parse(readFileSync(bo.t3!.settingsPath, "utf8"));
    const instance = settings.providerInstances[grant.providerInstanceId];
    expect(instance.displayName).toBe("Ana's Claude Code");
    expect(instance.config.commandPath).toBe(bo.t3!.shimPath);
    expect(instance.config.commandArgs).toEqual(["--grant", grant.id]);
    expect(settings.usageLimitSources.tokenshare.url).toBe("http://127.0.0.1:4242/quotas");
    expect(bo.store.state.ledger.records[lent.recordId]).toBeDefined();
  });

  it("adds a friend whose computer is off without promising their quota", async () => {
    const ana = await computers.computer("Ana");
    const bo = await computers.computer("Bo");
    const cy = await computers.computer("Cy");
    const made = await createGrant(cy, base({ maxCostUsd: 5 }));
    await cy.network.close();
    const redeemed = await redeemCode(bo, made.ticketCode, false);
    expect(redeemed.kind).toBe("friend");
    if (redeemed.kind !== "friend") return;
    expect(redeemed.usageConnected).toBe(false);
    expect(redeemed.grants[0]).toMatchObject({
      t3Configured: false,
      quota: { online: false, paused: false, revoked: false, usedPercent: 0 },
    });
    expect(redeemed.grants[0].quota.lenderFloorPct).toBeNull();
    expect(bo.store.state.borrowedGrants[0].ticket.grantId).toBe(made.grants[0].id);

    // Ana exists too just to keep this world's peer list normal.
    await expect(previewCode(ana, made.ticketCode)).resolves.toMatchObject({ kind: "friend" });
  });

  it("refuses invalid, own, unknown and explicitly refused codes without side effects", async () => {
    const ana = await computers.computer("Ana");
    const bo = await computers.computer("Bo", { t3: true });
    await expect(redeemCode(ana, "TS-nope", false)).rejects.toThrow(/ticket/);
    await expect(previewCode(ana, "x")).rejects.toThrow();

    const made = await createGrant(ana, base());
    await expect(redeemCode(ana, made.ticketCode, false)).rejects.toThrow(
      "This is your own code. Send it to a friend instead.",
    );
    const settingsBefore = existsSync(bo.t3!.settingsPath);
    ana.store.state.issuedGrants = [];
    await expect(redeemCode(bo, made.ticketCode, true)).rejects.toThrow("Grant not found");
    expect(bo.store.state.borrowedGrants).toEqual([]);
    expect(existsSync(bo.t3!.settingsPath)).toBe(settingsBefore);
  });

  it("never claims T3 Code was configured when the connector is missing or settings are corrupt", async () => {
    const ana = await computers.computer("Ana");
    const warn = vi.fn();
    const bo = await computers.computer("Bo", {
      t3: true,
      log: { info: () => {}, warn, error: () => {} },
    });
    const made = await createGrant(ana, base());

    const missingShim = { ...bo, shimPath: join(bo.t3!.dir, "missing-shim.cmd") };
    const first = await redeemCode(missingShim, made.ticketCode, true);
    expect(first.kind).toBe("friend");
    if (first.kind === "friend") {
      expect(first.grants[0].t3Configured).toBe(false);
      expect(first.usageConnected).toBe(false);
    }
    expect(warn).toHaveBeenCalled();
    expect(bo.store.state.borrowedGrants).toHaveLength(1);

    const corrupt = await computers.computer("Bo2", {
      t3: true,
      log: { info: () => {}, warn, error: () => {} },
    });
    writeFileSync(corrupt.t3!.settingsPath, "{ not json");
    const second = await redeemCode(corrupt, made.ticketCode, true);
    expect(second.kind).toBe("friend");
    if (second.kind === "friend") {
      expect(second.grants[0].t3Configured).toBe(false);
      expect(second.usageConnected).toBe(false);
    }
    expect(warn).toHaveBeenCalledTimes(3);
    expect(readFileSync(corrupt.t3!.settingsPath, "utf8")).toBe("{ not json");
  });

  it("saves redeemed grants across a reload", async () => {
    const ana = await computers.computer("Ana");
    const bo = await computers.computer("Bo");
    const made = await createGrant(ana, base());
    await redeemCode(bo, made.ticketCode, false);
    const reopened = await Store.open(bo.store.dataDir);
    expect(reopened.state.borrowedGrants.map((b) => b.ticket.grantId)).toEqual([made.grants[0].id]);
  });

  it("does not leave T3 Code configured when saving a redeemed grant fails", async () => {
    const ana = await computers.computer("Ana");
    const bo = await computers.computer("Bo", { t3: true });
    const made = await createGrant(ana, base());
    vi.spyOn(bo.store, "save").mockRejectedValueOnce(new Error("disk full"));

    await expect(redeemCode(bo, made.ticketCode, true)).rejects.toThrow("disk full");
    expect(bo.store.state.borrowedGrants).toEqual([]);
    expect(existsSync(bo.t3!.settingsPath)).toBe(false);
  });

  it("keeps a grant revoked if a second concurrent revoke saved after the first failed", async () => {
    const ana = await computers.computer("Ana");
    const made = await createGrant(ana, base());
    const id = made.grants[0].id;
    const origSave = ana.store.save.bind(ana.store);
    let call = 0;
    vi.spyOn(ana.store, "save").mockImplementation(async () => {
      call += 1;
      if (call === 1) throw new Error("transient write failure");
      return origSave();
    });

    const [first, second] = await Promise.allSettled([revokeGrant(ana, id), revokeGrant(ana, id)]);
    expect(first.status).toBe("rejected");
    expect(second.status).toBe("fulfilled");
    expect(ana.store.state.issuedGrants[0].revoked).toBe(true);
    const reopened = await Store.open(ana.store.dataDir);
    expect(reopened.state.issuedGrants[0].revoked).toBe(true);
  });
});
