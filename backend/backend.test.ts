import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  CodePreview,
  DashboardSnapshot,
  Redeemed,
  Report,
  Setup,
} from "../src/types";
import { TestWorld, daemonRequest } from "./commands/test-support";
import { readLocalKey } from "./daemon/key";
import { VERSION } from "./doctor";
import type { Updates } from "./host";
import { connectorCommand } from "./launcher";
import { ALPN_ACP, MAX_ACP_LINE } from "./wire";

const world = new TestWorld();

afterEach(async () => {
  await world.cleanUp();
});

const grantInput = (overrides: Record<string, unknown> = {}) => ({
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

function settingsAt(dir: string): Record<string, any> {
  return JSON.parse(readFileSync(join(dir, "userdata", "settings.json"), "utf8"));
}

describe("backend startup and daemon", () => {
  it("starts the launchers and daemon, and guards the local endpoint", async () => {
    const ana = await world.computer("Ana");
    const runtime = ana.runtime;
    expect(existsSync(runtime.connector)).toBe(true);
    expect(existsSync(runtime.cli)).toBe(true);
    expect(readFileSync(runtime.connector, "utf8")).toContain("shim.js");
    expect(readFileSync(runtime.cli, "utf8")).toContain("cli.js");

    const dashboard = await ana.invoke<DashboardSnapshot>("get_dashboard");
    expect(dashboard.nodeId).toBe(runtime.network.id);
    expect(dashboard.daemonPort).toBe(runtime.daemon.port);
    expect(dashboard.quotasUrl).toBe(`http://127.0.0.1:${runtime.daemon.port}/quotas`);
    expect(dashboard.shimPath).toBe(runtime.connector);
    expect(dashboard.portProblem).toBeNull();
    expect(dashboard.localProviders.map((p) => p.id)).toEqual(["claude-code", "opencode"]);

    const health = await daemonRequest(runtime.daemon.port, "GET", "/health");
    expect(health.status).toBe(200);
    expect(JSON.parse(health.body)).toMatchObject({ ok: true, nodeId: runtime.network.id, version: VERSION });

    const noKey = await daemonRequest(runtime.daemon.port, "POST", "/local", { "content-type": "application/json" }, '{"do":"background"}');
    expect(noKey.status).toBe(403);
    const key = await readLocalKey(ana.dir);
    expect(key).toBeTruthy();
    const fromBrowser = await daemonRequest(
      runtime.daemon.port,
      "POST",
      "/local",
      { "content-type": "application/json", "x-tokenshare-key": key!, origin: "https://example.com" },
      '{"do":"background","keepRunning":true}',
    );
    expect(fromBrowser.status).toBe(403);
    const body = '{"do":"background","keepRunning":true}';
    const kept = await daemonRequest(
      runtime.daemon.port,
      "POST",
      "/local",
      { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)), "x-tokenshare-key": key! },
      body,
    );
    expect(kept.status).toBe(200);
    expect(JSON.parse(kept.body)).toEqual({ ok: null });
    expect(ana.backend.keepRunning()).toBe(true);

    await expect(ana.invoke("no_such_command")).rejects.toThrow(/Unknown command: no_such_command/);
    await expect(ana.invoke("set_profile", { name: "Wrong" })).rejects.toThrow(/isn't valid/);
  });

  it("reads plan limits from T3 Code's cache for the dashboard", async () => {
    const ana = await world.computer("Ana", { t3: true });
    const cacheDir = join(ana.t3Dir, "caches");
    mkdirSync(cacheDir, { recursive: true });
    const now = ana.clock.value;
    writeFileSync(
      join(cacheDir, "claudeAgent.json"),
      JSON.stringify({
        driver: "claudeAgent",
        instanceId: "claudeAgent",
        usageLimits: {
          checkedAt: new Date(now).toISOString(),
          windows: [
            {
              id: "five_hour",
              label: "Session",
              usedPercent: 20,
              resetsAt: new Date(now + 3_600_000).toISOString(),
            },
          ],
        },
      }),
    );
    await ana.invoke("sync_all_peers");
    const dashboard = await ana.invoke<DashboardSnapshot>("get_dashboard");
    expect(dashboard.providerQuotas["claude-code"]).toMatchObject({ source: "t3Code", remainingPct: 80 });
    expect(dashboard.providerQuotas["claude-code"].windows[0]).toMatchObject({ id: "five_hour", usedPercent: 20 });
  });

  it("starts and stops its background loops cleanly", async () => {
    const win = await world.computer("Win", { background: true });
    await new Promise((resolve) => setTimeout(resolve, 40));
    await win.backend.shutdown();
    await expect(win.invoke("get_dashboard")).rejects.toThrow(/closing/);
    const again = await world.restart(win);
    const dashboard = await again.invoke<DashboardSnapshot>("get_dashboard");
    expect(dashboard.nodeId).toBe(win.runtime.network.id);
  });
});

describe("updates", () => {
  it("asks whatever runs the backend, and does nothing where that can't update", async () => {
    const dev = await world.computer("Dev");
    expect((await dev.invoke<Setup>("get_setup")).version).toBe(VERSION);
    expect(await dev.invoke("check_update")).toBeNull();
    await expect(dev.invoke("install_update")).rejects.toThrow(/can't update itself/);

    let installs = 0;
    const updates: Updates = {
      check: async () => ({ version: "9.9.9", install: "app" }),
      install: async () => void installs++,
    };
    const app = await world.computer("App", { updates });
    expect(await app.invoke("check_update")).toEqual({ version: "9.9.9", install: "app" });
    // The window can't say what gets installed or opened.
    await expect(app.invoke("install_update", { url: "https://evil.example" })).rejects.toThrow(/isn't valid/);
    expect(installs).toBe(0);
    await app.invoke("install_update");
    expect(installs).toBe(1);
  });
});

describe("share codes and friends over the memory network", () => {
  it("creates, previews, redeems, syncs and revokes a friend's code", async () => {
    const ana = await world.computer("Ana");
    const bo = await world.computer("Bo");
    const created = await ana.invoke<{ grants: Array<Record<string, unknown>>; ticketCode: string }>(
      "create_grant",
      { input: grantInput() },
    );
    expect(created.grants).toHaveLength(1);
    expect(created.ticketCode).toMatch(/^TS-/);
    // The window gets no bearer secrets.
    expect("secret" in created.grants[0]).toBe(false);
    const secret = ana.runtime.store.state.issuedGrants[0].secret;
    expect(JSON.stringify(await ana.invoke("get_dashboard"))).not.toContain(secret);

    const preview = await bo.invoke<CodePreview>("preview_code", { code: created.ticketCode });
    expect(preview).toMatchObject({
      kind: "friend",
      lenderName: "Ana",
      tools: ["Claude Code"],
      policy: { maxCostUsd: 10, expiresAt: null },
    });

    const ticket = await ana.invoke<string>("get_grant_ticket", { grantId: created.grants[0].id as string });
    const redeemed = await bo.invoke<Redeemed>("redeem_code", { code: ticket, autoConfigureT3: false });
    expect(redeemed.kind).toBe("friend");
    if (redeemed.kind !== "friend") throw new Error("expected a friend");
    expect(redeemed.grants).toHaveLength(1);
    expect(redeemed.usageConnected).toBe(false);
    expect(redeemed.grants[0].quota.online).toBe(true);
    expect("secret" in (redeemed.grants[0].ticket as unknown as Record<string, unknown>)).toBe(false);
    const dashboard = await bo.invoke<DashboardSnapshot>("get_dashboard");
    expect(dashboard.borrowedGrants).toHaveLength(1);
    expect(JSON.stringify(dashboard)).not.toContain(secret);
    expect("secret" in (dashboard.borrowedGrants[0].ticket as unknown as Record<string, unknown>)).toBe(false);

    // The `tokenshare` command's friend check goes through the authenticated local endpoint.
    const report = await bo.invoke<Report>("get_checks", {
      goal: "borrow",
      grantId: created.grants[0].id as string,
    });
    expect(report.checks.find((check) => check.id === `friend:${created.grants[0].id}`)?.status).toBe("ok");

    await ana.invoke("revoke_grant", { grantId: created.grants[0].id as string });
    await bo.invoke("sync_all_peers");
    const after = await bo.invoke<DashboardSnapshot>("get_dashboard");
    expect(after.borrowedGrants[0].quota.revoked).toBe(true);
    await expect(ana.invoke("get_grant_ticket", { grantId: created.grants[0].id as string })).rejects.toThrow(
      /has been revoked/,
    );

    await bo.invoke("remove_borrowed_grant", { grantId: created.grants[0].id as string });
    expect((await bo.invoke<DashboardSnapshot>("get_dashboard")).borrowedGrants).toHaveLength(0);
  });

  it("writes T3 Code settings on redeem and updates its entries on startup", async () => {
    const ana = await world.computer("Ana");
    const bo = await world.computer("Bo", { t3: true });
    const created = await ana.invoke<{ grants: Array<{ id: string }>; ticketCode: string }>(
      "create_grant",
      { input: grantInput() },
    );
    const redeemed = await bo.invoke<Redeemed>("redeem_code", {
      code: created.ticketCode,
      autoConfigureT3: true,
    });
    if (redeemed.kind !== "friend") throw new Error("expected a friend");
    expect(redeemed.usageConnected).toBe(true);
    const ticket = redeemed.grants[0].ticket;
    const settingsPath = join(bo.t3Dir, "userdata", "settings.json");
    const firstPort = bo.runtime.daemon.port;
    const first = settingsAt(bo.t3Dir);
    expect(first.providerInstances[ticket.providerInstanceId]).toMatchObject({
      driver: "acpRegistry",
      enabled: true,
      config: {
        source: "local",
        commandPath: connectorCommand(bo.runtime.connector).commandPath,
        commandArgs: [...connectorCommand(bo.runtime.connector).args, "--grant", ticket.grantId, "--daemon-url", `http://127.0.0.1:${firstPort}`],
      },
    });
    expect(first.usageLimitSources.tokenshare.url).toBe(`http://127.0.0.1:${firstPort}/quotas`);
    expect(first.usageLimitSources.tokenshare.enabled).toBe(true);

    // Simulate an older install: stale connector path, a dead leftover of ours and an old backup.
    first.providerInstances[ticket.providerInstanceId].config.commandPath = "/old/tokenshare-shim";
    first.providerInstances["ts-stale"] = {
      driver: "acpRegistry",
      displayName: "Old",
      enabled: true,
      config: { source: "local", commandPath: "/old/tokenshare-shim", commandArgs: ["--grant", "old-grant"] },
    };
    writeFileSync(settingsPath, JSON.stringify(first));
    const bo2 = await world.restart(bo);
    const secondPort = bo2.runtime.daemon.port;
    const second = settingsAt(bo2.t3Dir);
    // Startup corrects what belongs to a borrowed tool and takes nothing out.
    expect(second.providerInstances["ts-stale"]).toBeDefined();
    expect(second.providerInstances[ticket.providerInstanceId].config).toMatchObject({
      commandPath: connectorCommand(bo2.runtime.connector).commandPath,
      commandArgs: [...connectorCommand(bo2.runtime.connector).args, "--grant", ticket.grantId, "--daemon-url", `http://127.0.0.1:${secondPort}`],
    });
    expect(second.usageLimitSources.tokenshare.url).toBe(`http://127.0.0.1:${secondPort}/quotas`);
    expect(existsSync(`${settingsPath}.tokenshare.bak`)).toBe(true);
    const afterRestart = await bo2.invoke<DashboardSnapshot>("get_dashboard");
    expect(afterRestart.borrowedGrants[0].t3Configured).toBe(true);
  });
});

describe("squads over the memory network", () => {
  it("creates a squad, joins, shares, answers, takes back and leaves", async () => {
    const ana = await world.computer("Ana");
    const bo = await world.computer("Bo");
    const squad = await ana.invoke<{ id: string; name: string; members: unknown[] }>("create_squad", {
      name: "Crew",
    });
    expect(squad.name).toBe("Crew");
    expect(squad.members).toHaveLength(1);
    const code = await ana.invoke<string>("get_squad_code", { squadId: squad.id });
    expect(code).toMatch(/^SQ-/);
    const preview = await bo.invoke<CodePreview>("preview_code", { code });
    expect(preview).toEqual({ kind: "squad", squadName: "Crew", invitedBy: "Ana", members: 1 });

    const joined = await bo.invoke<Redeemed>("redeem_code", { code, autoConfigureT3: false });
    expect(joined.kind).toBe("squad");
    if (joined.kind !== "squad") throw new Error("expected a squad");
    expect(joined.squad.members.map((m) => m.name).sort()).toEqual(["Ana", "Bo"]);
    let anaDash = await ana.invoke<DashboardSnapshot>("get_dashboard");
    expect(anaDash.squads[0].members.map((m) => m.name).sort()).toEqual(["Ana", "Bo"]);

    const input = {
      squadId: squad.id,
      to: ana.runtime.network.id,
      localProviderIds: ["claude-code"],
      mode: "perFriendBudget",
      planShare: null,
      maxCostUsd: 5,
      maxTokens: null,
      lenderMinRemainingPct: null,
      windowSecs: null,
      ends: { kind: "never" },
    };
    await bo.invoke("share_with", { input });
    await bo.invoke("share_with", { input: { ...input, maxCostUsd: 3 } });
    anaDash = await ana.invoke<DashboardSnapshot>("get_dashboard");
    expect(anaDash.offers).toHaveLength(2);
    expect(anaDash.offers[0]).toMatchObject({ lenderName: "Bo", tools: ["Claude Code"], policy: { maxCostUsd: 5 } });
    await ana.invoke("answer_offer", { offerId: anaDash.offers[0].id, accept: true });
    await ana.invoke("answer_offer", { offerId: anaDash.offers[1].id, accept: false });
    anaDash = await ana.invoke<DashboardSnapshot>("get_dashboard");
    expect(anaDash.offers).toEqual([]);
    expect(anaDash.borrowedGrants).toHaveLength(1);
    const boDash = await bo.invoke<DashboardSnapshot>("get_dashboard");
    expect(boDash.issuedGrants.map((grant) => grant.direct!.to[0].answer).sort()).toEqual(["accepted", "declined"]);

    const taken = boDash.issuedGrants.find((grant) => grant.direct!.to[0].answer === "accepted")!;
    await bo.invoke("revoke_grant", { grantId: taken.id });
    await ana.invoke("sync_all_peers");
    expect((await ana.invoke<DashboardSnapshot>("get_dashboard")).borrowedGrants).toEqual([]);

    await bo.invoke("leave_squad", { squadId: squad.id });
    await ana.invoke("sync_all_peers");
    anaDash = await ana.invoke<DashboardSnapshot>("get_dashboard");
    expect(anaDash.squads[0].members.map((m) => m.name)).toEqual(["Ana"]);
    expect((await bo.invoke<DashboardSnapshot>("get_dashboard")).squads).toEqual([]);
  });

  it("adds a tool from someone in a squad to T3 Code when auto-configure is on", async () => {
    const ana = await world.computer("Ana", { t3: true });
    const bo = await world.computer("Bo", { t3: true });
    const squad = await ana.invoke<{ id: string }>("create_squad", { name: "" });
    const code = await ana.invoke<string>("get_squad_code", { squadId: squad.id });
    await bo.invoke<Redeemed>("redeem_code", { code, autoConfigureT3: true });
    await ana.invoke("share_with", {
      input: {
        squadId: squad.id,
        to: null,
        localProviderIds: ["claude-code"],
        mode: "perFriendBudget",
        planShare: null,
        maxCostUsd: 5,
        maxTokens: null,
        lenderMinRemainingPct: null,
        windowSecs: null,
        ends: { kind: "never" },
      },
    });
    const [offer] = (await bo.invoke<DashboardSnapshot>("get_dashboard")).offers;
    await bo.invoke("answer_offer", { offerId: offer.id, accept: true });
    const settings = settingsAt(bo.t3Dir);
    const [entry, ...rest] = Object.keys(settings.providerInstances).filter((id) => id.startsWith("ts-from-"));
    expect(rest).toEqual([]);
    const port = bo.runtime.daemon.port;
    expect(settings.providerInstances[entry]).toMatchObject({
      driver: "acpRegistry",
      displayName: "Ana's Claude Code",
      enabled: true,
      config: {
        source: "local",
        commandPath: connectorCommand(bo.runtime.connector).commandPath,
        commandArgs: [...connectorCommand(bo.runtime.connector).args, "--grant", entry, "--daemon-url", `http://127.0.0.1:${port}`],
      },
    });
    expect(settings.usageLimitSources.tokenshare.url).toBe(`http://127.0.0.1:${port}/quotas`);
    const dashboard = await bo.invoke<DashboardSnapshot>("get_dashboard");
    expect(dashboard.borrowedGrants[0].t3Configured).toBe(true);
  });

  it("hands an ACP connection to the lender handler", async () => {
    const ana = await world.computer("Ana");
    const bo = await world.computer("Bo");
    const provider = await ana.invoke<{ id: string }>("add_local_provider", {
      input: {
        displayName: "Missing Agent",
        kind: "customAcp",
        commandPath: join(ana.dir, "not-a-real-tool"),
        commandArgs: [],
      },
    });
    const created = await ana.invoke<{ grants: Array<{ id: string }>; ticketCode: string }>(
      "create_grant",
      { input: grantInput({ localProviderIds: [provider.id] }) },
    );
    const grant = ana.runtime.store.state.issuedGrants[0];
    expect(grant.id).toBe(created.grants[0].id);
    const channel = await bo.runtime.network.connect(
      { id: ana.runtime.network.id, relayUrl: null, directAddrs: [] },
      ALPN_ACP,
    );
    await channel.send({
      grantId: grant.id,
      secret: grant.secret,
      sessionId: "sess-check1",
      borrowerName: "Bo",
    });
    const frame = (await channel.receive(MAX_ACP_LINE)) as { type: string; message?: string };
    expect(frame.type).toBe("error");
    expect(frame.message).toMatch(/friend's computer/i);
    await channel.close();
    for (let i = 0; i < 50 && ana.runtime.store.activeSessions.length > 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(ana.runtime.store.activeSessions).toHaveLength(0);
  });
});

describe("folder lock, recovery, settings and diagnostics", () => {
  it("refuses a second copy on the same folder and recovers an unreadable state", async () => {
    const ana = await world.computer("Ana");
    await expect(world.computerIn("Second", ana.dir)).rejects.toThrow(/Another TokenShare/);
    await ana.backend.shutdown();
    const again = await world.computerIn("Again", ana.dir);
    expect((await again.invoke<DashboardSnapshot>("get_dashboard")).nodeId).toBe(ana.runtime.network.id);

    const dir = await mkdtemp(join(tmpdir(), "ts-backend-recover-"));
    world.dirs.push(dir);
    writeFileSync(join(dir, "state.json"), "{ this is not json");
    const recovered = await world.computerIn("Recovered", dir);
    const before = await recovered.invoke<DashboardSnapshot>("get_dashboard");
    expect(before.stateLoadError).toMatch(/couldn't read its saved data/i);
    expect(readdirSync(dir).some((name) => name.startsWith("state.unreadable-"))).toBe(true);
    await recovered.invoke("acknowledge_state_recovery");
    const after = await recovered.invoke<DashboardSnapshot>("get_dashboard");
    expect(after.stateLoadError).toBeNull();
    expect(() => JSON.parse(readFileSync(join(dir, "state.json"), "utf8"))).not.toThrow();
  });

  it("changes profile, tools, background settings and reports setup and checks", async () => {
    let autostartOn = false;
    let failAutostart = false;
    const autostart = {
      get: () => autostartOn,
      set: (on: boolean) => {
        if (failAutostart) throw new Error("blocked by policy");
        autostartOn = on;
      },
    };
    const ana = await world.computer("Ana", { autostart });

    await ana.invoke("set_profile", { displayName: "  Ana\u0001  ", lenderRemainingPct: 150 });
    let dashboard = await ana.invoke<DashboardSnapshot>("get_dashboard");
    expect(dashboard.displayName).toBe("Ana");
    expect(dashboard.lenderRemainingPct).toBe(100);
    await expect(ana.invoke("set_profile", { displayName: "Ana", lenderRemainingPct: Number.NaN })).rejects.toThrow(
      /isn't valid/,
    );
    await ana.invoke("set_lending_enabled", { enabled: false });
    expect((await ana.invoke<DashboardSnapshot>("get_dashboard")).lendingEnabled).toBe(false);

    const added = await ana.invoke<{ id: string; enabled: boolean }>("add_local_provider", {
      input: { displayName: "My Tool", kind: "customAcp", commandPath: "/bin/tool", commandArgs: ["--acp"] },
    });
    expect(added).toMatchObject({ id: "my-tool", enabled: true });
    await ana.invoke("add_local_provider", {
      input: { displayName: "My Tool", kind: "customAcp", commandPath: "/new/tool", commandArgs: ["acp", "--x"] },
    });
    dashboard = await ana.invoke<DashboardSnapshot>("get_dashboard");
    expect(dashboard.localProviders).toHaveLength(3);
    expect(dashboard.localProviders[2]).toMatchObject({
      id: "my-tool",
      commandPath: "/new/tool",
      commandArgs: ["acp", "--x"],
    });
    const firstNonAscii = await ana.invoke<{ id: string }>("add_local_provider", {
      input: { displayName: "工具", kind: "customAcp", commandPath: "/bin/a", commandArgs: [] },
    });
    const secondNonAscii = await ana.invoke<{ id: string }>("add_local_provider", {
      input: { displayName: "辅助", kind: "customAcp", commandPath: "/bin/b", commandArgs: [] },
    });
    expect(firstNonAscii.id).toMatch(/^tool-[0-9a-f]{12}$/);
    expect(secondNonAscii.id).not.toBe(firstNonAscii.id);
    await expect(ana.invoke("remove_local_provider", { providerId: "claude-code" })).rejects.toThrow(
      /Built-in tools cannot be removed/,
    );
    await ana.invoke("remove_local_provider", { providerId: "my-tool" });
    expect((await ana.invoke<DashboardSnapshot>("get_dashboard")).localProviders.some((p) => p.id === "my-tool")).toBe(false);
    await expect(ana.invoke("test_tool", { providerId: "nope" })).rejects.toThrow(/There's no tool called nope/);

    const setup = await ana.invoke<Setup>("get_setup");
    expect(setup.t3Installed).toBe(false);
    expect(setup.keepRunning).toBe(false);
    expect(setup.startWithComputer).toBe(false);
    expect(setup.tools.length).toBe(4);

    const report = await ana.invoke<Report & { version: string }>("get_checks", { goal: "share", grantId: null });
    expect(report.version).toBe(VERSION);
    expect(report.goal).toBe("share");
    expect(report.paths.cli).toBe(ana.runtime.cli);
    expect(report.checks.find((c) => c.id === "app")?.status).toBe("ok");
    const prompt = await ana.invoke<string>("get_agent_prompt", {
      goal: "both",
      problem: "my key sk-abcdefghijklmnopqrstuvwx is rejected",
      grantId: null,
    });
    expect(prompt).toContain("TokenShare");
    expect(prompt).not.toContain("sk-abcdefghijklmnopqrstuvwx");

    await ana.invoke("set_background", { keepRunning: true, startWithComputer: true });
    expect(autostartOn).toBe(true);
    expect(ana.backend.keepRunning()).toBe(true);
    expect((await ana.invoke<Setup>("get_setup")).startWithComputer).toBe(true);
    failAutostart = true;
    await expect(
      ana.invoke("set_background", { keepRunning: false, startWithComputer: false }),
    ).rejects.toThrow(/blocked by policy/);
    // A failed autostart change leaves keepRunning as it was.
    expect(ana.backend.keepRunning()).toBe(true);
    failAutostart = false;
    await ana.invoke("set_background", { keepRunning: false, startWithComputer: false });
    expect(ana.backend.keepRunning()).toBe(false);
    expect(autostartOn).toBe(false);
  });

  it("keeps stateLoadError when acknowledge_state_recovery fails to save", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ts-backend-ack-fail-"));
    world.dirs.push(dir);
    writeFileSync(join(dir, "state.json"), "{ not json");
    const recovered = await world.computerIn("RecoveredFail", dir);
    expect((await recovered.invoke<DashboardSnapshot>("get_dashboard")).stateLoadError).toMatch(/couldn't read/i);
    const spy = vi.spyOn(recovered.runtime.store, "save").mockRejectedValueOnce(new Error("ENOSPC"));
    try {
      await expect(recovered.invoke("acknowledge_state_recovery")).rejects.toThrow("ENOSPC");
    } finally {
      spy.mockRestore();
    }
    expect((await recovered.invoke<DashboardSnapshot>("get_dashboard")).stateLoadError).toMatch(/couldn't read/i);
  });

  it("persists cleared squad t3OptOut after explicit repairT3", async () => {
    const ana = await world.computer("AnaRepair", { t3: true });
    const squad = await ana.invoke<{ id: string }>("create_squad", { name: "Crew" });
    await ana.runtime.store.update((state) => {
      state.squads.find((s) => s.id === squad.id)!.t3OptOut = true;
    });
    const key = await readLocalKey(ana.dir);
    const body = JSON.stringify({ do: "repairT3" });
    const res = await daemonRequest(
      ana.runtime.daemon.port,
      "POST",
      "/local",
      { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)), "x-tokenshare-key": key! },
      body,
    );
    expect(res.status).toBe(200);
    // Check state.json directly without shutting down (shutdown flushes memory and hides missing saves).
    const onDisk = JSON.parse(readFileSync(join(ana.dir, "state.json"), "utf8")) as {
      squads: Array<{ id: string; t3OptOut?: boolean }>;
    };
    expect(onDisk.squads.find((s) => s.id === squad.id)?.t3OptOut).toBeUndefined();
  });

  it("waits for an in-flight quota refresh during shutdown", async () => {
    const ana = await world.computer("AnaShutdownQuota");
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const spy = vi.spyOn(ana.runtime.quota, "refresh").mockImplementation(async () => {
      await gate;
      order.push("quota-end");
      return { probed: false, changed: false };
    });
    try {
      const refreshing = ana.runtime.refreshQuotas();
      const closing = ana.backend.shutdown().then(() => {
        order.push("shutdown-done");
      });
      await new Promise((resolve) => setTimeout(resolve, 60));
      release();
      await Promise.all([refreshing, closing]);
      expect(order).toEqual(["quota-end", "shutdown-done"]);
    } finally {
      spy.mockRestore();
    }
  });

  it("omits an expired reading from providerQuotas instead of reporting 0% left", async () => {
    const ana = await world.computer("AnaExpiredReading");
    const past = ana.clock.value - 60_000;
    ana.runtime.store.quotaReadings.set("claude-code", {
      source: "cli",
      checkedAt: new Date(past - 60_000).toISOString(),
      windows: [{ id: "five_hour", label: "Session", usedPercent: 100, resetsAt: new Date(past).toISOString() }],
    });
    const dashboard = await ana.invoke<DashboardSnapshot>("get_dashboard");
    expect(dashboard.providerQuotas["claude-code"]).toBeUndefined();
  });

  it("cleans up OwnTurns and background timers if startup fails in onStart", async () => {
    const { OwnTurns } = await import("./history/own");
    const closeSpy = vi.spyOn(OwnTurns.prototype, "close");
    try {
      await expect(
        world.computer("FailStart", {
          background: true,
          onStart: () => {
            throw new Error("boom during onStart");
          },
        }),
      ).rejects.toThrow("boom during onStart");
      expect(closeSpy).toHaveBeenCalled();
    } finally {
      closeSpy.mockRestore();
    }
  });
});
