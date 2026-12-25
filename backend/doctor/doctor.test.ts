import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { borrowedQuota, persistedState, type MemberRecord, type PersistedState } from "../types";
import { holdFolder } from "../store";
import type { CommandRunner } from "../tools/types";
import {
  addCheck,
  agentPrompt,
  backgroundCheck,
  examine,
  friendCheck,
  program,
  quoted,
  savedState,
  tryBorrowed,
  type Check,
  type Exam,
  type Goal,
} from "./index";
import { poolId } from "../domain/squad";

const NOW = Date.parse("2026-12-25T12:00:00Z");
const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tokenshare-doctor-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function baseState(over: Partial<PersistedState> = {}): PersistedState {
  return persistedState.parse({
    displayName: "Lee",
    lendingEnabled: true,
    daemonPort: 4242,
    localProviders: [],
    borrowedGrants: [],
    squads: [],
    ...over,
  });
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as net.AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

function makeExam(dir: string, over: Partial<Exam> = {}): Exam {
  const state = over.state ?? { ok: true as const, state: baseState() };
  return {
    dataDir: dir,
    programs: join(dir, "bin"),
    state,
    goal: "both",
    grant: null,
    deep: false,
    now: NOW,
    env: { T3CODE_HOME: join(dir, "t3"), PATH: "" },
    home: dir,
    platform: process.platform,
    ...over,
  };
}

function status(report: { checks: Check[] }, id: string): string | undefined {
  return report.checks.find((item) => item.id === id)?.status;
}

function borrowedGrant(): PersistedState["borrowedGrants"][number] {
  return persistedState.parse({
    displayName: "Lee",
    lendingEnabled: true,
    borrowedGrants: [
      {
        ticket: {
          version: 1,
          grantId: "g-1",
          providerInstanceId: "ts-jo",
          displayName: "Jo's Claude Code",
          lenderName: "Jo",
          lenderNodeId: "not-a-node",
          lenderRelayUrl: null,
          secret: "x7Kq2mXr91Tb",
          policy: { mode: "combined", maxCostUsd: 5, maxTokens: null, lenderMinRemainingPct: null, windowSecs: null },
        },
        quota: {
          grantId: "g-1",
          providerInstanceId: "ts-jo",
          displayName: "Jo's Claude Code",
          policyMode: "combined",
          usedPercent: 3,
          lenderRemainingPct: null,
          lenderFloorPct: null,
          resetsAt: null,
          online: true,
          revoked: false,
        },
        t3Configured: false,
        addedAt: "2026-01-01T00:00:00Z",
      },
    ],
  }).borrowedGrants[0];
}

function quota(over: Partial<ReturnType<typeof borrowedQuota.parse>> = {}) {
  return borrowedQuota.parse({
    grantId: "g",
    providerInstanceId: "ts-g",
    displayName: "Sam's Claude Code",
    policyMode: "combined",
    usedPercent: 10,
    resetsAt: null,
    online: true,
    revoked: false,
    ...over,
  });
}

function fakeConnector(dir: string, action: { kind: "error"; message: string } | { kind: "ready" }): string {
  const script = join(dir, "fake-acp.mjs");
  const response =
    action.kind === "error"
      ? `console.log(JSON.stringify({jsonrpc:"2.0",id:m.id,error:{code:-32603,message:${JSON.stringify(action.message)}}}))`
      : `console.log(JSON.stringify({jsonrpc:"2.0",id:m.id,result:m.method==="session/new"?{sessionId:"s"}:{protocolVersion:1}}))`;
  writeFileSync(
    script,
    `import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m.method === "initialize") console.log(JSON.stringify({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}}));
  else if (m.method === "session/new") ${response.replace(/^console\.log/, "console.log").replace("id:m.id", "id:m.id")};
  else if (m.method === "session/delete") console.log(JSON.stringify({jsonrpc:"2.0",id:m.id,result:{}}));
});
rl.on("close", () => process.exit(0));
`,
  );
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const connector = program(bin, "tokenshare-connector", "win32");
  writeFileSync(connector, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
  if (process.platform !== "win32") {
    const unix = join(bin, "tokenshare-connector");
    writeFileSync(unix, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
    chmodSync(unix, 0o755);
  }
  return process.platform === "win32" ? connector : join(bin, "tokenshare-connector");
}

function makeToolFile(dir: string, name: string): string {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const file = join(bin, `${name}.cmd`);
  writeFileSync(file, "@echo off\r\n");
  return file;
}

describe("examine", () => {
  it("checks only what each goal needs", async () => {
    const dir = tempDir();
    const port = await freePort();
    const state = { ok: true as const, state: baseState({ daemonPort: port }) };
    const borrow = await examine(makeExam(dir, { state, goal: "borrow" }));
    expect(status(borrow, "t3-code")).toBeDefined();
    expect(status(borrow, "tools")).toBeUndefined();
    expect(borrow.ready.share).toBe(false);
    const share = await examine(makeExam(dir, { state, goal: "share" }));
    expect(status(share, "t3-code")).toBeUndefined();
    expect(status(share, "tools")).toBe("fail");
    expect(status(share, "app")).toBe("fail");
    expect(share.ok).toBe(false);
    expect(share.ready.share).toBe(false);
    expect(share.ready.borrow).toBe(false);
  });

  it("tells a taken port from a closed app", async () => {
    const dir = tempDir();
    const sockets = new Set<net.Socket>();
    const taken = net.createServer((socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nhi");
    });
    await new Promise<void>((resolve) => taken.listen(0, "127.0.0.1", () => resolve()));
    const port = (taken.address() as net.AddressInfo).port;
    try {
      const state = { ok: true as const, state: baseState({ daemonPort: port }) };
      const report = await examine(makeExam(dir, { state, goal: "borrow" }));
      expect(report.checks[0].detail).toContain("Another program");
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => taken.close(() => resolve()));
    }
    const closedPort = await freePort();
    const state = { ok: true as const, state: baseState({ daemonPort: closedPort }) };
    const report = await examine(makeExam(dir, { state, goal: "borrow" }));
    expect(report.checks[0].detail).toContain("isn't open");
  });

  it("says whose side a problem is on and reads the friend's error", () => {
    const answer = (
      value: ReturnType<typeof quota> | null,
      connectedHere: boolean,
      error: string | null = "timed out",
    ) => ({ quota: value, error, connectedHere });
    const away = friendCheck("g", "Sam's Claude Code", "Sam", answer(null, true), NOW);
    expect(away.status).toBe("friend");
    expect(away.messageForFriend).toContain("Sam's Claude Code");
    // With no connection here, Sam has nothing to fix.
    const offline = friendCheck("g", "Sam's Claude Code", "Sam", answer(null, false), NOW);
    expect(offline.status).toBe("fail");
    expect(offline.messageForFriend).toBeNull();

    const current = quota();
    expect(friendCheck("g", "n", "Sam", answer(current, true), NOW).status).toBe("ok");
    const paused = friendCheck("g", "n", "Sam", answer({ ...current, online: false }, true), NOW);
    expect(paused.detail).toContain("paused");

    // F-17: a remote rejection or an empty pool is not an offline computer.
    const revoked = friendCheck(
      "g",
      "Sam's Claude Code",
      "Sam",
      answer(null, true, "the other computer said: invalid grant or secret"),
      NOW,
    );
    expect(revoked.status).toBe("friend");
    expect(revoked.detail).not.toContain("can't be reached");
    expect(revoked.messageForFriend).toContain("new one");
    const empty = friendCheck(
      "g",
      "Claude Code (Night Shift)",
      "Anyone in Night Shift",
      answer(null, true, "Nobody else in Night Shift has put this in the pool right now."),
      NOW,
    );
    expect(empty.status).toBe("friend");
    expect(empty.detail).toContain("Nobody else in Night Shift");
  });

  it("carries the problem into the agent prompt without a code", async () => {
    const dir = tempDir();
    const port = await freePort();
    const report = await examine(
      makeExam(dir, { state: { ok: true, state: baseState({ daemonPort: port }) }, goal: "borrow" }),
    );
    const code = `TS-${"x7Kq2mXr91Tb".repeat(20)}`;
    const prompt = agentPrompt(report, `It failed on ${code}`, "grant-1");
    expect(prompt).toContain("It failed on TS-[hidden]");
    expect(prompt).not.toContain(code);
    expect(prompt).toContain("--test --grant grant-1");
  });
});

describe("audit findings", () => {
  it("F-13 keeps report.ready in step with added checks", () => {
    const report = {
      ok: true,
      goal: "both" as Goal,
      ready: { borrow: true, share: true },
      version: "0",
      os: "",
      checkedAt: "",
      paths: { cli: "", app: "", connector: "", data: "", log: "", t3Settings: null },
      checks: [] as Check[],
    };
    const failed: Check = {
      id: "borrowed-session",
      title: "Opening a session like T3 Code does",
      status: "fail",
      neededTo: "borrow",
      detail: "no",
      evidence: null,
      fix: null,
      messageForFriend: null,
    };
    addCheck(report, failed);
    expect(report.ok).toBe(false);
    expect(report.ready).toEqual({ borrow: false, share: true });
  });

  it("F-13 blames the friend side for remote session failures", async () => {
    const dir = tempDir();
    const port = await freePort();
    const offline = fakeConnector(dir, {
      kind: "error",
      message: "Can't reach Sam's computer. Sam needs to have it on, with TokenShare running.",
    });
    const report = await tryBorrowed(offline, dir, "g-1", port);
    expect(report.status).toBe("friend");
    expect(report.messageForFriend).toBeTruthy();

    const localDir = tempDir();
    const local = fakeConnector(localDir, { kind: "error", message: "TokenShare's connector crashed." });
    const failed = await tryBorrowed(local, localDir, "g-1", port);
    expect(failed.status).toBe("fail");

    const readyDir = tempDir();
    const ready = fakeConnector(readyDir, { kind: "ready" });
    const opened = await tryBorrowed(ready, readyDir, "g-1", port);
    expect(opened.status).toBe("ok");
    expect(opened.detail).toContain("It opened");
  });

  it("F-14 checks squad pools that were never written to T3 Code", async () => {
    const dir = tempDir();
    const port = await freePort();
    const member: MemberRecord = {
      name: "Maya",
      relayUrl: null,
      directAddrs: [],
      shares: [
        {
          grantId: "g-pool",
          secret: "pool-secret-1234567890",
          tool: "Claude Code",
          planShare: null,
          maxCostUsd: 5,
          expiresAt: null,
          usedPercent: 10,
          ownerUsedPercent: 0,
          stopped: null,
          users: [],
          resetsAt: null,
        },
      ],
      left: false,
      updatedAt: new Date(NOW).toISOString(),
      sig: "",
    };
    const squad = { id: "squad-1", name: "Night Shift", secret: "squad-secret-1234567890", members: { "peer-maya": member }, t3Tools: [], lastUsed: {} };
    const state = baseState({ daemonPort: port, squads: [squad] });
    const pool = poolId(squad, "Claude Code");
    const report = await examine(
      makeExam(dir, { state: { ok: true, state }, goal: "borrow", deep: true, grant: pool }),
    );
    const found = report.checks.find((item) => item.id === `friend:${pool}`);
    expect(found?.status).toBe("unknown");
    expect(found?.detail).not.toContain("no borrowed tool");
  });

  it("F-18 checks Node.js version even for in-app checks", async () => {
    const dir = tempDir();
    const port = await freePort();
    makeToolFile(dir, "node");
    makeToolFile(dir, "claude");
    const runner: CommandRunner = async (programName, args) => {
      if (programName.endsWith("node.cmd") && args[0] === "--version") {
        return { code: 0, signal: null, stdout: "v20.0.0\n", stderr: "", timedOut: false };
      }
      return { code: 1, signal: null, stdout: "", stderr: "", timedOut: false };
    };
    const state = baseState({
      daemonPort: port,
      localProviders: [
        { id: "claude-code", displayName: "Claude Code", kind: "claudeCode", commandPath: "claude-agent-acp", commandArgs: [], enabled: true },
      ],
    });
    const report = await examine(
      makeExam(dir, {
        state: { ok: true, state },
        goal: "share",
        deep: false,
        platform: "win32",
        runner,
        env: { T3CODE_HOME: join(dir, "t3"), PATH: join(dir, "bin") },
      }),
    );
    const tool = report.checks.find((item) => item.id === "tool:claude-code");
    expect(tool?.status).toBe("fail");
    expect(tool?.detail).toContain("Sharing Claude Code needs Node.js 22 or newer.");
    expect(tool?.fix?.command).toContain("NodeJS");
  });

  it("F-29 skips state-dependent checks when state.json is damaged", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "state.json"), "{ not json");
    const saved = await savedState(dir);
    expect(saved.ok).toBe(false);
    if (saved.ok) throw new Error("expected damage");
    expect(saved.error).toContain("is damaged");
    const report = await examine(makeExam(dir, { state: saved, goal: "both" }));
    expect(status(report, "saved-state")).toBe("fail");
    expect(status(report, "app")).toBe("unknown");
    expect(report.checks.some((item) => item.id.startsWith("tool:"))).toBe(false);
    expect(report.checks.some((item) => item.id === "friend:g-1")).toBe(false);
    expect(report.ok).toBe(false);
  });

  it("F-29 reports disabled tools distinctly and includes a known port problem", async () => {
    const dir = tempDir();
    const port = await freePort();
    const disabledState = baseState({
      daemonPort: port,
      localProviders: [
        { id: "claude-code", displayName: "Claude Code", kind: "claudeCode", commandPath: "claude-agent-acp", commandArgs: [], enabled: false },
      ],
    });
    const disabled = await examine(makeExam(dir, { state: { ok: true, state: disabledState }, goal: "share" }));
    const tools = disabled.checks.find((item) => item.id === "tools");
    expect(tools?.status).toBe("fail");
    expect(tools?.detail).toContain("switched off");

    // A Claude helper download needs npm as well as Node.
    const npmDir = tempDir();
    makeToolFile(npmDir, "node");
    makeToolFile(npmDir, "claude");
    const runner: CommandRunner = async (programName, args) => {
      if (programName.endsWith("node.cmd") && args[0] === "--version") {
        return { code: 0, signal: null, stdout: "v22.5.0\n", stderr: "", timedOut: false };
      }
      return { code: 1, signal: null, stdout: "", stderr: "", timedOut: false };
    };
    const helperState = baseState({
      daemonPort: port,
      localProviders: [
        { id: "claude-code", displayName: "Claude Code", kind: "claudeCode", commandPath: "claude-agent-acp", commandArgs: [], enabled: true },
      ],
    });
    const helperReport = await examine(
      makeExam(npmDir, {
        state: { ok: true, state: helperState },
        goal: "share",
        platform: "win32",
        runner,
        env: { T3CODE_HOME: join(npmDir, "t3"), PATH: join(npmDir, "bin") },
      }),
    );
    const helper = helperReport.checks.find((item) => item.id === "tool:claude-code");
    expect(helper?.detail).toContain("Needs npm");

    const release = await holdFolder(dir);
    try {
      const state = baseState({ daemonPort: port });
      const report = await examine(
        makeExam(dir, {
          state: { ok: true, state },
          goal: "borrow",
          portProblem: "TokenShare can't use port 4242 on this computer (access denied).",
        }),
      );
      const app = report.checks.find((item) => item.id === "app");
      expect(app?.status).toBe("fail");
      expect(app?.detail).toContain("access denied");
      expect(app?.evidence).toMatchObject({ portProblem: "TokenShare can't use port 4242 on this computer (access denied)." });
    } finally {
      await release();
    }
  });

  it("F-21 surfaces a switched-off usage source", async () => {
    const dir = tempDir();
    const port = await freePort();
    const settings = join(dir, "t3", "userdata", "settings.json");
    mkdirSync(join(dir, "t3", "userdata"), { recursive: true });
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    const connector = process.platform === "win32" ? join(bin, "tokenshare-connector.cmd") : join(bin, "tokenshare-connector");
    writeFileSync(connector, "");
    writeFileSync(
      settings,
      JSON.stringify({
        providerInstances: {
          "ts-jo": {
            driver: "acpRegistry",
            displayName: "Jo's Claude Code",
            enabled: true,
            config: {
              source: "local",
              commandPath: connector,
              commandArgs: ["--grant", "g-1", "--daemon-url", `http://127.0.0.1:${port}`],
            },
          },
        },
        usageLimitSources: {
          tokenshare: { kind: "http", label: "TokenShare", url: `http://127.0.0.1:${port}/quotas`, enabled: false },
        },
      }),
    );
    const state = baseState({ daemonPort: port, borrowedGrants: [borrowedGrant()] });
    const report = await examine(makeExam(dir, { state: { ok: true, state }, goal: "borrow" }));
    const settingsCheck = report.checks.find((item) => item.id === "t3-settings");
    expect(settingsCheck?.status).toBe("warn");
    expect(settingsCheck?.detail).toContain("switched off");
    expect(settingsCheck?.evidence).toMatchObject({ usageSwitchedOff: true, usageConnected: false });
  });

  it("F-27 aligns the Claude Code sign-in wording", async () => {
    const dir = tempDir();
    const port = await freePort();
    makeToolFile(dir, "claude");
    const state = baseState({
      daemonPort: port,
      localProviders: [
        { id: "claude-code", displayName: "Claude Code", kind: "claudeCode", commandPath: "claude", commandArgs: [], enabled: true },
      ],
      toolChecks: {
        "claude-code": { status: "signedOut", detail: null, checkedAt: new Date(NOW).toISOString() },
      },
    });
    const report = await examine(
      makeExam(dir, {
        state: { ok: true, state },
        goal: "share",
        platform: "win32",
        env: { T3CODE_HOME: join(dir, "t3"), PATH: join(dir, "bin") },
      }),
    );
    const tool = report.checks.find((item) => item.id === "tool:claude-code");
    expect(tool?.detail).toBe("Signed out");
    expect(tool?.fix?.what).toContain("run claude, and sign in");
  });

  it("F-35 mentions when starting with the computer is off", async () => {
    const dir = tempDir();
    const port = await freePort();
    const state = baseState({ daemonPort: port, keepRunning: true });
    const paths = {
      cli: join(dir, "bin", process.platform === "win32" ? "tokenshare.cmd" : "tokenshare"),
      app: "app",
      connector: "connector",
      data: dir,
      log: join(dir, "logs", "tokenshare.log"),
      t3Settings: null,
    };
    const off = backgroundCheck(state, paths, false, "linux");
    expect(off.status).toBe("warn");
    expect(off.detail).toContain("won't start with the computer");
    expect(off.fix?.askFirst).toBe(true);
    const on = backgroundCheck(state, paths, true, "linux");
    expect(on.status).toBe("ok");
    expect(on.detail).toContain("Stays on");
  });

  it("quotes paths for the shell and reads saved state without writing", async () => {
    expect(quoted("C:\\a b\\tokenshare.cmd", "win32")).toBe('& "C:\\a b\\tokenshare.cmd"');
    expect(quoted("/usr/bin/tokenshare", "linux")).toBe('"/usr/bin/tokenshare"');
    const dir = tempDir();
    mkdirSync(dir, { recursive: true });
    const saved = await savedState(dir);
    expect(saved.ok).toBe(true);
    expect(() => readFileSync(join(dir, "state.json"))).toThrow();
  });
});
