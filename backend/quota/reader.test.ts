import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Grant, LocalProvider, QuotaReading } from "../types";
import { QuotaReader, type QuotaSink, type RunCommand, type RunRequest, type RunResult } from "./reader";
import { remainingPct } from "./readings";
import { Turns } from "./turns";

let dir: string;
let cacheDir: string;
let tempDir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ts-quota-"));
  cacheDir = join(dir, "caches");
  tempDir = join(dir, "tmp");
  mkdirSync(cacheDir);
  mkdirSync(tempDir);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const NOW = Date.parse("2026-01-01T11:00:00Z");

function provider(overrides: Partial<LocalProvider> = {}): LocalProvider {
  return {
    id: "claude",
    displayName: "Claude Code",
    kind: "claudeCode",
    commandPath: "claude-agent-acp",
    commandArgs: [],
    enabled: true,
    ...overrides,
  };
}

function snapshot(driver: string, instanceId: string, checkedAt: string, used: number) {
  return {
    driver,
    instanceId,
    usageLimits: {
      checkedAt,
      windows: [
        { id: "five_hour", label: "Session", usedPercent: used, resetsAt: "2026-01-01T14:00:00Z" },
      ],
    },
  };
}

function successLine(utilization = 44): string {
  return JSON.stringify({
    type: "control_response",
    response: {
      subtype: "success",
      request_id: "tokenshare-usage",
      response: {
        rate_limits_available: true,
        rate_limits: {
          five_hour: { utilization, resets_at: "2026-01-01T12:00:00+00:00" },
          seven_day: { utilization: 55, resets_at: null },
          seven_day_opus: null,
        },
      },
    },
  });
}

function runner(fn: (request: RunRequest) => Promise<RunResult> | RunResult) {
  const calls: RunRequest[] = [];
  const run: RunCommand = async (request) => {
    calls.push(request);
    return fn(request);
  };
  return { run, calls };
}

function makeSink() {
  const readings = new Map<string, QuotaReading>();
  const takes: Array<{ providerId: string; reading: QuotaReading }> = [];
  const sink: QuotaSink = {
    readings,
    take(providerId, reading) {
      takes.push({ providerId, reading });
      const before = readings.get(providerId);
      if (before && Date.parse(before.checkedAt) >= Date.parse(reading.checkedAt)) return false;
      readings.set(providerId, reading);
      return true;
    },
  };
  return { sink, readings, takes };
}

function makeReader(
  run: RunCommand,
  overrides: Partial<ConstructorParameters<typeof QuotaReader>[0]> = {},
): QuotaReader {
  return new QuotaReader({
    run,
    locations: { cacheDir, tempDir },
    env: {
      PATH: "/fake/bin",
      CLAUDECODE: "1",
      KEEP: "yes",
      HOME: join(dir, "home"),
      USERPROFILE: join(dir, "home"),
      XDG_DATA_HOME: join(dir, "xdg"),
    },
    findProgram: (name) => (name === "claude" ? "/fake/claude" : null),
    log: { info: () => {}, warn: () => {}, error: () => {} },
    now: () => NOW,
    ...overrides,
  });
}

describe("QuotaReader", () => {
  it("probes claude with a settings file, checks the request id, and reads the answer", async () => {
    let settingsPath = "";
    let settingsAtRun = "";
    const { run, calls } = runner(async (request) => {
      const flag = request.spec.args.indexOf("--settings");
      expect(flag).toBeGreaterThanOrEqual(0);
      settingsPath = request.spec.args[flag + 1];
      settingsAtRun = readFileSync(settingsPath, "utf8");
      expect(request.spec.args.includes('{"disableAllHooks":true}')).toBe(false);
      expect(request.spec.program).toBe("/fake/claude");
      expect(request.spec.cwd).toBe(tempDir);
      expect(request.spec.env.CLAUDECODE).toBeUndefined();
      expect(request.spec.env.KEEP).toBe("yes");
      expect(request.spec.env.ENABLE_CLAUDEAI_MCP_SERVERS).toBe("false");
      expect(request.spec.env.CLAUDE_CODE_AUTO_CONNECT_IDE).toBe("0");
      expect(request.spec.env.CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL).toBe("1");
      const sent = JSON.parse(request.input.trim());
      expect(sent).toEqual({
        type: "control_request",
        request_id: "tokenshare-usage",
        request: { subtype: "get_usage", skip_behaviors: true },
      });
      request.onLine("not json");
      request.onLine(
        JSON.stringify({
          type: "control_response",
          response: { subtype: "error", request_id: "someone-else", error: "ignore me" },
        }),
      );
      request.onLine(successLine());
      return { code: 0, stopped: true, timedOut: false, stderr: "" };
    });
    const reader = makeReader(run);
    const reading = await reader.probeClaude(provider());
    expect(calls).toHaveLength(1);
    expect(settingsAtRun).toBe('{"disableAllHooks":true}');
    expect(existsSync(settingsPath)).toBe(false);
    expect(reading.source).toBe("cli");
    expect(reading.checkedAt).toBe(new Date(NOW).toISOString());
    expect(reading.windows).toHaveLength(2);
    expect(remainingPct(reading, NOW)).toBe(45);
    expect(reader.health("claude")).toEqual({
      lastAttemptAt: NOW,
      lastSuccessAt: NOW,
      lastError: null,
    });
  });

  it("reports the CLI error, timeout, and stderr with plain messages", async () => {
    const errorRun = runner((request) => {
      request.onLine(
        JSON.stringify({
          type: "control_response",
          response: { subtype: "error", request_id: "tokenshare-usage", error: "signed out" },
        }),
      );
      return { code: 0, stopped: true, timedOut: false, stderr: "" };
    });
    const errorReader = makeReader(errorRun.run);
    await expect(errorReader.probeClaude(provider())).rejects.toThrow("signed out");
    expect(errorReader.health("claude").lastError).toMatch(/signed out/);
    expect(errorReader.health("claude").lastSuccessAt).toBeNull();

    const timeoutRun = runner(() => ({ code: null, stopped: false, timedOut: true, stderr: "" }));
    await expect(makeReader(timeoutRun.run).probeClaude(provider())).rejects.toThrow(
      "claude did not answer in time",
    );

    const closedRun = runner(() => ({ code: 1, stopped: false, timedOut: false, stderr: "bad settings" }));
    const closedReader = makeReader(closedRun.run);
    await expect(closedReader.probeClaude(provider())).rejects.toThrow(
      "claude closed without answering: bad settings",
    );
    expect(closedReader.health("claude").lastError).toMatch(/bad settings/);
  });

  it("uses a configured Claude path, but not the helper placeholder (HIGH-01)", async () => {
    const { run, calls } = runner((request) => {
      request.onLine(successLine());
      return { code: 0, stopped: true, timedOut: false, stderr: "" };
    });
    const findProgram = (name: string) =>
      name === "my-claude" ? "/opt/my-claude" : name === "claude" ? "/opt/claude" : null;
    const reader = makeReader(run, { findProgram });
    await reader.probeClaude(provider({ commandPath: "my-claude" }));
    expect(calls[0].spec.program).toBe("/opt/my-claude");
    await reader.probeClaude(provider({ commandPath: "claude-agent-acp" }));
    expect(calls[1].spec.program).toBe("/opt/claude");

    const missing = makeReader(run, { findProgram: () => null });
    await expect(missing.probeClaude(provider())).rejects.toThrow("the claude command was not found");
  });

  it("reads only T3 Code's default snapshot for a driver, never extra accounts (MED-07)", async () => {
    writeFileSync(
      join(cacheDir, "claudeAgent.json"),
      JSON.stringify(snapshot("claudeAgent", "claudeAgent", "2026-01-01T10:00:00Z", 43)),
    );
    writeFileSync(
      join(cacheDir, "claudeAgent-work.json"),
      JSON.stringify(snapshot("claudeAgent", "claudeAgent-work", "2026-01-01T11:00:00Z", 75)),
    );
    writeFileSync(join(cacheDir, "broken.json"), "{ not json");
    const { run } = runner(() => {
      throw new Error("should not run");
    });
    const reader = makeReader(run);
    const reading = (await reader.readT3Snapshot("claudeAgent"))!;
    expect(reading.checkedAt).toBe("2026-01-01T10:00:00.000Z");
    expect(reading.windows[0].usedPercent).toBe(43);

    rmSync(join(cacheDir, "claudeAgent.json"));
    expect(await reader.readT3Snapshot("claudeAgent")).toBeNull();
  });

  it("takes a fresh T3 snapshot without probing, and reads snapshots for OpenCode", async () => {
    writeFileSync(
      join(cacheDir, "claudeAgent.json"),
      JSON.stringify(snapshot("claudeAgent", "claudeAgent", "2026-01-01T10:58:00Z", 43)),
    );
    const { run, calls } = runner(() => {
      throw new Error("should not run");
    });
    const reader = makeReader(run);
    const { sink, takes } = makeSink();
    const first = await reader.refresh([provider()], sink, { now: NOW });
    expect(first).toEqual({ probed: false, changed: true });
    expect(calls).toHaveLength(0);
    expect(takes).toHaveLength(1);
    expect(takes[0].reading.windows[0].usedPercent).toBe(43);
    const second = await reader.refresh([provider()], sink, { now: NOW });
    expect(second).toEqual({ probed: false, changed: false });
    expect(takes).toHaveLength(1);

    // Without an OpenCode Go key, a stale snapshot is still used and no request is made.
    writeFileSync(
      join(cacheDir, "opencode.json"),
      JSON.stringify(snapshot("opencode", "opencode", "2026-01-01T09:00:00Z", 20)),
    );
    const opencode = provider({ id: "opencode", displayName: "OpenCode", kind: "openCode", commandPath: "opencode" });
    const result = await reader.refresh([opencode], sink, { now: NOW });
    expect(result).toEqual({ probed: false, changed: true });
    expect(calls).toHaveLength(0);
    expect(sink.readings.get("opencode")?.windows[0].usedPercent).toBe(20);
  });

  it("asks OpenCode Go for fresh limits when T3 Code's snapshot is stale", async () => {
    mkdirSync(join(dir, "xdg", "opencode"), { recursive: true });
    writeFileSync(
      join(dir, "xdg", "opencode", "auth.json"),
      JSON.stringify({ "opencode-go": { type: "api", key: "oc_test_key" } }),
    );
    writeFileSync(
      join(cacheDir, "opencode.json"),
      JSON.stringify(snapshot("opencode", "opencode", "2026-01-01T09:00:00Z", 20)),
    );
    const seen: Array<{ url: string; auth: string | undefined; accept: string | undefined }> = [];
    const { run, calls } = runner(() => {
      throw new Error("should not run");
    });
    const reader = makeReader(run, {
      fetchOpenCodeUsage: async (url, init) => {
        seen.push({ url, auth: init.headers.Authorization, accept: init.headers.Accept });
        return {
          ok: true,
          status: 200,
          json: async () => ({
            usage: {
              rolling: { percent: 12, resetsAt: "2026-01-01T14:00:00Z" },
              weekly: { percent: 34, resetsAt: "2026-01-04T00:00:00Z" },
              monthly: { percent: 56, resetsAt: null },
            },
          }),
        };
      },
    });
    const opencode = provider({ id: "opencode", displayName: "OpenCode", kind: "openCode", commandPath: "opencode" });
    const { sink, readings } = makeSink();
    const result = await reader.refresh([opencode], sink, { now: NOW });
    expect(result).toEqual({ probed: true, changed: true });
    expect(calls).toHaveLength(0);
    expect(seen).toEqual([{ url: "https://opencode.ai/zen/go/v1/usage", auth: "Bearer oc_test_key", accept: "application/json" }]);
    const reading = readings.get("opencode");
    expect(reading?.source).toBe("cli");
    expect(reading?.checkedAt).toBe(new Date(NOW).toISOString());
    expect(reading?.windows.map((w) => [w.id, w.usedPercent, w.resetsAt])).toEqual([
      ["go_rolling", 12, "2026-01-01T14:00:00.000Z"],
      ["go_weekly", 34, "2026-01-04T00:00:00.000Z"],
      ["go_monthly", 56, null],
    ]);
    expect(reader.health("opencode")).toEqual({ lastAttemptAt: NOW, lastSuccessAt: NOW, lastError: null });
  });

  it("keeps a fresh OpenCode snapshot without asking OpenCode Go", async () => {
    mkdirSync(join(dir, "xdg", "opencode"), { recursive: true });
    writeFileSync(
      join(dir, "xdg", "opencode", "auth.json"),
      JSON.stringify({ "opencode-go": { type: "api", key: "oc_test_key" } }),
    );
    writeFileSync(
      join(cacheDir, "opencode.json"),
      JSON.stringify(snapshot("opencode", "opencode", "2026-01-01T10:58:00Z", 20)),
    );
    let fetched = 0;
    const { run } = runner(() => {
      throw new Error("should not run");
    });
    const reader = makeReader(run, {
      fetchOpenCodeUsage: async () => {
        fetched++;
        return { ok: true, status: 200, json: async () => ({}) };
      },
    });
    const opencode = provider({ id: "opencode", displayName: "OpenCode", kind: "openCode", commandPath: "opencode" });
    const { sink } = makeSink();
    const result = await reader.refresh([opencode], sink, { now: NOW });
    expect(result).toEqual({ probed: false, changed: true });
    expect(fetched).toBe(0);
    expect(sink.readings.get("opencode")?.source).toBe("t3Code");
  });

  it("skips disabled providers (HIGH-01)", async () => {
    writeFileSync(
      join(cacheDir, "claudeAgent.json"),
      JSON.stringify(snapshot("claudeAgent", "claudeAgent", "2026-01-01T10:58:00Z", 43)),
    );
    const { run, calls } = runner(() => {
      throw new Error("should not run");
    });
    const reader = makeReader(run);
    const { sink, takes } = makeSink();
    const result = await reader.refresh([provider({ enabled: false })], sink, { now: NOW });
    expect(result).toEqual({ probed: false, changed: false });
    expect(calls).toHaveLength(0);
    expect(takes).toHaveLength(0);
  });

  it("shares probe backoff between periodic refresh and after-turn refresh, and reports health", async () => {
    let clock = 1_000_000;
    let fail = true;
    const warnings: string[] = [];
    const { run, calls } = runner((request) => {
      if (fail) throw new Error("not signed in");
      request.onLine(successLine());
      return { code: 0, stopped: true, timedOut: false, stderr: "" };
    });
    const reader = new QuotaReader({
      run,
      locations: { cacheDir, tempDir },
      env: { PATH: "/fake/bin" },
      findProgram: (name) => (name === "claude" ? "/fake/claude" : null),
      log: { info: () => {}, warn: (message) => warnings.push(message), error: () => {} },
      now: () => clock,
      probeBackoffMs: 300_000,
    });
    const { sink } = makeSink();
    const providers = [provider()];

    const first = await reader.refresh(providers, sink, { now: clock, mayProbe: true });
    expect(first).toEqual({ probed: true, changed: false });
    expect(calls).toHaveLength(1);
    expect(warnings).toHaveLength(1);
    expect(reader.health("claude")).toMatchObject({ lastError: "not signed in", lastSuccessAt: null });

    // A post-turn refresh 1s later must not hammer the broken CLI.
    clock += 1_000;
    const second = await reader.refresh(providers, sink, {
      now: clock,
      staleAfterMs: 5_000,
      mayProbe: true,
    });
    expect(second).toEqual({ probed: false, changed: false });
    expect(calls).toHaveLength(1);

    clock = 1_000_000 + 300_000;
    fail = false;
    const third = await reader.refresh(providers, sink, { now: clock, mayProbe: true });
    expect(third).toEqual({ probed: true, changed: true });
    expect(calls).toHaveLength(2);
    expect(reader.health("claude")).toEqual({
      lastAttemptAt: clock,
      lastSuccessAt: clock,
      lastError: null,
    });
    expect(sink.readings.get("claude")?.checkedAt).toBe(new Date(clock).toISOString());
  });

  it("schedules after-turn readings soon, with a gap between them", () => {
    const { run } = runner(() => {
      throw new Error("should not run");
    });
    const reader = makeReader(run);
    expect(reader.refreshSoon(10_000)).toBe(12_000);
    expect(reader.refreshSoon(11_000)).toBeNull();
    // The next turn inside 30s of the last scheduled reading waits for the gap.
    expect(reader.refreshSoon(12_000)).toBe(42_000);
    expect(reader.refreshSoon(42_000)).toBe(72_000);
    // Long after, it is soon again.
    expect(reader.refreshSoon(100_000)).toBe(102_000);
  });

  it("refreshes into Turns so a plan reading charges the friend who ran", async () => {
    writeFileSync(
      join(cacheDir, "claudeAgent.json"),
      JSON.stringify(snapshot("claudeAgent", "claudeAgent", "2026-01-01T10:50:00Z", 10)),
    );
    const clock = Date.parse("2026-01-01T10:50:00Z");
    const { run } = runner(() => {
      throw new Error("should not run");
    });
    const reader = makeReader(run, { now: () => clock });
    const readings = new Map<string, QuotaReading>();
    const turns = new Turns({ readings });
    const grant: Grant = {
      id: "bo",
      providerInstanceId: "ts-bo",
      label: "Lee's Claude",
      lenderName: "Lee",
      borrowerName: "Bo",
      localProviderId: "claude",
      secret: "secret",
      policy: {
        mode: "perFriendBudget",
        maxCostUsd: null,
        maxTokens: null,
        lenderMinRemainingPct: null,
        windowSecs: null,
        planShare: { window: "session", percent: 30 },
        expiresAt: null,
      },
      usage: {
        usedCostUsd: 0,
        usedTokens: 0,
        turns: 0,
        windowStartedAt: new Date(clock).toISOString(),
        planUsedPct: 0,
        planResetsAt: null,
      },
      revoked: false,
      createdAt: new Date(clock).toISOString(),
      codeId: null,
      squadId: null,
    };
    const grants = [grant];
    let now = clock;
    const sink: QuotaSink = {
      readings,
      take: (providerId, reading) => turns.takeReading(providerId, reading, grants, now),
    };
    await reader.refresh([provider()], sink, { now: clock });

    const turn = turns.startTurn(grant, clock);
    turns.endTurn(turn, 2.0, clock);
    // Next snapshot is 14 minutes later with 22% more used.
    const later = Date.parse("2026-01-01T11:04:00Z");
    now = later;
    writeFileSync(
      join(cacheDir, "claudeAgent.json"),
      JSON.stringify(snapshot("claudeAgent", "claudeAgent", "2026-01-01T11:04:00Z", 32)),
    );
    const laterReader = makeReader(run, { now: () => later });
    await laterReader.refresh([provider()], sink, { now: later, mayProbe: false });
    expect(grant.usage.planUsedPct).toBe(22);
  });

  it("probes when a fresh snapshot has a window whose reset time already passed", async () => {
    writeFileSync(
      join(cacheDir, "claudeAgent.json"),
      JSON.stringify({
        driver: "claudeAgent",
        instanceId: "claudeAgent",
        usageLimits: {
          checkedAt: new Date(NOW - 60_000).toISOString(),
          windows: [
            { id: "five_hour", label: "Session", usedPercent: 100, resetsAt: new Date(NOW - 1_000).toISOString() },
          ],
        },
      }),
    );
    const { run, calls } = runner((request) => {
      request.onLine(successLine(2));
      return { code: 0, stopped: true, timedOut: false, stderr: "" };
    });
    const reader = makeReader(run);
    const { sink } = makeSink();
    const result = await reader.refresh([provider()], sink, { now: NOW });
    expect(result).toEqual({ probed: true, changed: true });
    expect(calls).toHaveLength(1);
    expect(sink.readings.get("claude")?.source).toBe("cli");
    expect(sink.readings.get("claude")?.windows[0].usedPercent).toBe(2);
  });

  it("recovers probe backoff and refreshSoon after the wall clock jumps backward", async () => {
    let clock = 1_000_000;
    let fail = true;
    const { run, calls } = runner((request) => {
      if (fail) throw new Error("temporary error");
      request.onLine(successLine(10));
      return { code: 0, stopped: true, timedOut: false, stderr: "" };
    });
    const reader = new QuotaReader({
      run,
      locations: { cacheDir, tempDir },
      env: { PATH: "/fake/bin" },
      findProgram: (name) => (name === "claude" ? "/fake/claude" : null),
      log: { info: () => {}, warn: () => {}, error: () => {} },
      now: () => clock,
      probeBackoffMs: 60_000,
    });
    const { sink } = makeSink();
    await reader.refresh([provider()], sink, { now: clock, mayProbe: true });
    expect(calls).toHaveLength(1);

    // Wall clock jumps backward by 10 minutes.
    clock -= 10 * 60_000;
    fail = false;
    const recovered = await reader.refresh([provider()], sink, { now: clock, mayProbe: true });
    expect(recovered).toEqual({ probed: true, changed: true });
    expect(calls).toHaveLength(2);

    // refreshSoon also recovers if scheduled time ends up far ahead after a clock step back.
    expect(reader.refreshSoon(100_000)).toBe(102_000);
    expect(reader.refreshSoon(10_000)).toBe(12_000);
  });

  it("clears stale probe errors once a fresh T3 snapshot arrives", async () => {
    const { run } = runner(() => {
      throw new Error("cli broken");
    });
    const reader = makeReader(run);
    const { sink } = makeSink();
    await reader.refresh([provider()], sink, { now: NOW, mayProbe: true });
    expect(reader.health("claude").lastError).toBe("cli broken");

    writeFileSync(
      join(cacheDir, "claudeAgent.json"),
      JSON.stringify(snapshot("claudeAgent", "claudeAgent", new Date(NOW - 30_000).toISOString(), 15)),
    );
    const result = await reader.refresh([provider()], sink, { now: NOW, mayProbe: true });
    expect(result).toEqual({ probed: false, changed: true });
    expect(reader.health("claude").lastError).toBeNull();
  });

  it("finds the default driver snapshot even when more than 200 other cache files sort ahead of it", async () => {
    for (let i = 0; i < 205; i++) {
      writeFileSync(join(cacheDir, `aaa-${String(i).padStart(3, "0")}.json`), "{}");
    }
    writeFileSync(
      join(cacheDir, "opencode.json"),
      JSON.stringify(snapshot("opencode", "opencode", "2026-01-01T10:50:00Z", 27)),
    );
    const { run } = runner(() => {
      throw new Error("should not run");
    });
    const reader = makeReader(run);
    const found = await reader.readT3Snapshot("opencode");
    expect(found?.windows[0].usedPercent).toBe(27);
  });
});
