import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkTool } from "../tools/check";
import { localKey } from "../daemon/key";
import { VERSION } from "../doctor";
import { peerIdOf } from "../net/iroh";
import { persistedState } from "../types";
import { runCli, showReport, type CliOptions } from "./cli";
import { parseCli } from "./parser";

const NOW = Date.parse("2026-12-25T12:00:00Z");
const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tokenshare-cli-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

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

const TOOL = `require("readline").createInterface({input:process.stdin}).on("line",l=>{const m=JSON.parse(l);
console.log(JSON.stringify({jsonrpc:"2.0",id:m.id,result:m.method==="initialize"?{protocolVersion:1}:{sessionId:"s"}}))})`;

const SECRET = "x7Kq2mXr91Tb".repeat(2);

class Computer {
  readonly root: string;
  readonly dataDir: string;
  readonly t3Home: string;
  readonly port: number;
  readonly secret = SECRET;

  private constructor(root: string, port: number) {
    this.root = root;
    this.dataDir = join(root, "ts");
    this.t3Home = join(root, "t3");
    this.port = port;
  }

  static async new(): Promise<Computer> {
    const root = tempDir();
    const port = await freePort();
    const pc = new Computer(root, port);
    const script = join(root, "tool.cjs");
    writeFileSync(script, TOOL);
    mkdirSync(join(root, "t3", "userdata"), { recursive: true });
    mkdirSync(pc.dataDir, { recursive: true });
    const bin = join(pc.dataDir, "bin");
    mkdirSync(bin, { recursive: true });
    // Always present, so repair-t3 is exercised (F-34).
    const connector = join(bin, process.platform === "win32" ? "tokenshare-connector.cmd" : "tokenshare-connector");
    writeFileSync(connector, "");
    const state = persistedState.parse({
      schema: 2,
      displayName: "Lee",
      lendingEnabled: true,
      daemonPort: port,
      lenderRemainingPct: 80,
      localProviders: [
        {
          id: "tool",
          displayName: "Tool",
          kind: "customAcp",
          commandPath: process.execPath,
          commandArgs: [script],
          enabled: true,
        },
      ],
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
            secret: SECRET,
            policy: { mode: "combined", maxCostUsd: 5, maxTokens: null, lenderMinRemainingPct: null, windowSecs: null },
          },
          quota: {
            grantId: "g-1",
            providerInstanceId: "ts-jo",
            displayName: "Jo's Claude Code",
            policyMode: "combined",
            usedPercent: 3,
            online: true,
            revoked: false,
          },
          t3Configured: false,
          addedAt: "2026-01-01T00:00:00Z",
        },
      ],
      ledger: { records: {} },
    });
    writeFileSync(join(pc.dataDir, "state.json"), JSON.stringify(state, null, 2));
    return pc;
  }

  t3(): string {
    return join(this.t3Home, "userdata", "settings.json");
  }

  readState(): ReturnType<typeof persistedState.parse> {
    return persistedState.parse(JSON.parse(readFileSync(join(this.dataDir, "state.json"), "utf8")));
  }

  async run(args: string[], extra: Partial<CliOptions> = {}) {
    const out: string[] = [];
    const err: string[] = [];
    const env = {
      ...process.env,
      PATH: "",
      TOKENSHARE_HOME: this.dataDir,
      T3CODE_HOME: this.t3Home,
    };
    const code = await runCli(args, {
      env,
      home: this.root,
      now: () => NOW,
      io: { stdout: (text) => out.push(text), stderr: (text) => err.push(text) },
      ...extra,
    });
    return { code, out: out.join(""), err: err.join("") };
  }
}

function json(text: string) {
  return JSON.parse(text) as {
    ok: boolean;
    checks: Array<{ id: string; status: string; detail: string; fix?: { command?: string } | null }>;
    problems: string[];
    paths: { data: string };
  };
}

function status(report: { checks: Array<{ id: string; status: string }> }, id: string): string | undefined {
  return report.checks.find((item) => item.id === id)?.status;
}

function reply(response: ServerResponse, code: number, body: unknown): void {
  const text = JSON.stringify(body);
  response.writeHead(code, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  response.end(text);
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

interface FakeApp {
  keepRunning: () => boolean;
  close: () => Promise<void>;
}

async function startFakeApp(pc: Computer, options: { version?: string; nodeId?: string } = {}): Promise<FakeApp> {
  const key = await localKey(pc.dataDir);
  let identity = randomBytes(32);
  try {
    identity = readFileSync(join(pc.dataDir, "identity.key"));
  } catch {
    writeFileSync(join(pc.dataDir, "identity.key"), identity);
  }
  const nodeId = options.nodeId ?? peerIdOf(identity);
  const version = options.version ?? VERSION;
  let keepRunning = pc.readState().keepRunning;
  const server = createServer((request, response) => {
    void (async () => {
      const route = `${request.method} ${request.url?.split("?")[0]}`;
      if (route === "GET /health") {
        reply(response, 200, { ok: true, nodeId, version });
        return;
      }
      if (route !== "POST /local") {
        reply(response, 404, { error: "Not found" });
        return;
      }
      if (request.headers["x-tokenshare-key"] !== key) {
        reply(response, 403, { error: "The local key is missing or wrong." });
        return;
      }
      let asked: Record<string, unknown>;
      try {
        asked = JSON.parse(await readBody(request)) as Record<string, unknown>;
      } catch {
        reply(response, 400, { error: "TokenShare didn't understand that request." });
        return;
      }
      const command = asked.do;
      if (command === "background") {
        if (typeof asked.keepRunning === "boolean") {
          keepRunning = asked.keepRunning;
          const state = pc.readState();
          state.keepRunning = keepRunning;
          writeFileSync(join(pc.dataDir, "state.json"), JSON.stringify(state, null, 2));
        }
        reply(response, 200, { ok: null });
        return;
      }
      if (command === "testTool") {
        const state = pc.readState();
        const provider = state.localProviders.find((item) => item.id === asked.id);
        if (!provider) {
          reply(response, 400, { error: `There's no tool called ${String(asked.id)}.` });
          return;
        }
        const check = await checkTool(provider, {
          dataDir: pc.dataDir,
          env: { ...process.env, PATH: "" },
          home: pc.root,
          platform: process.platform,
          now: () => NOW,
        });
        const next = pc.readState();
        next.toolChecks[provider.id] = check;
        writeFileSync(join(pc.dataDir, "state.json"), JSON.stringify(next, null, 2));
        reply(response, 200, { ok: check });
        return;
      }
      if (command === "repairT3") {
        reply(response, 200, { ok: [] });
        return;
      }
      reply(response, 400, { error: "Unknown request" });
    })().catch((error: unknown) => {
      reply(response, 500, { error: error instanceof Error ? error.message : String(error) });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(pc.port, "127.0.0.1", () => resolve());
  });
  return {
    keepRunning: () => keepRunning,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

describe("tokenshare command", () => {
  it("sets up while the app is closed and repairs T3 Code", async () => {
    const pc = await Computer.new();
    const before = readFileSync(join(pc.dataDir, "state.json"), "utf8");
    const doctor = await pc.run(["doctor", "--json"]);
    expect(doctor.code).toBe(1);
    const report = json(doctor.out);
    expect([status(report, "app"), status(report, "tool:tool")]).toEqual(["fail", "fail"]);
    expect(status(report, "friend:g-1")).toBe("unknown");
    expect(doctor.out).not.toContain(pc.secret);
    expect(readFileSync(join(pc.dataDir, "state.json"), "utf8")).toBe(before);
    expect(existsSync(pc.t3())).toBe(false);

    const setup = await pc.run(["setup", "--goal", "share", "--keep-running", "on", "--json"]);
    const after = json(setup.out);
    expect([status(after, "tool:tool"), status(after, "background")]).toEqual(["ok", "ok"]);
    expect(pc.readState().toolChecks.tool?.status).toBe("ready");
    expect(existsSync(pc.t3())).toBe(false);

    const repair = await pc.run(["repair-t3"]);
    expect(repair.code).toBe(0);
    const settings = JSON.parse(readFileSync(pc.t3(), "utf8")) as {
      providerInstances: Record<string, { config: { commandArgs: string[] } }>;
    };
    expect(settings.providerInstances["ts-jo"].config.commandArgs).toEqual(expect.arrayContaining(["--grant", "g-1"]));
    expect(pc.readState().borrowedGrants[0].t3Configured).toBe(true);
  });

  it("changes go through the app while it is open", async () => {
    const pc = await Computer.new();
    const { holdFolder } = await import("../store");
    let release = await holdFolder(pc.dataDir);

    const refused = await pc.run(["setup", "--goal", "share", "--keep-running", "on"]);
    expect(refused.code).toBe(2);
    expect(refused.err).toContain("Nothing was changed");
    await release();

    const app = await startFakeApp(pc);
    release = await holdFolder(pc.dataDir);
    try {
      const setup = await pc.run(["setup", "--goal", "share", "--keep-running", "on", "--json"]);
      const report = json(setup.out);
      expect([status(report, "app"), status(report, "tool:tool")]).toEqual(["ok", "ok"]);
      expect(app.keepRunning()).toBe(true);
      expect(pc.readState().keepRunning).toBe(true);

      // Without the key, nothing on this computer or in a browser can ask for changes.
      const answer = await fetch(`http://127.0.0.1:${pc.port}/local`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ do: "background", keepRunning: false, startWithComputer: null }),
      });
      expect(answer.status).toBe(403);
      expect(app.keepRunning()).toBe(true);
    } finally {
      await release();
      await app.close();
    }
  });

  it("refuses a different version and ignores another profile's app", async () => {
    const pc = await Computer.new();
    const before = readFileSync(join(pc.dataDir, "state.json"), "utf8");
    const older = await startFakeApp(pc, { version: "0.0.1" });
    try {
      const refused = await pc.run(["setup", "--goal", "share", "--keep-running", "on"]);
      expect(refused.code).toBe(2);
      expect(refused.err).toContain("different version");
      expect(readFileSync(join(pc.dataDir, "state.json"), "utf8")).toBe(before);
    } finally {
      await older.close();
    }
    const other = await startFakeApp(pc, { nodeId: "other-profile-node" });
    try {
      const doctor = await pc.run(["doctor", "--json", "--goal", "borrow"]);
      const report = json(doctor.out);
      const app = report.checks.find((item) => item.id === "app");
      expect(app?.status).toBe("fail");
      expect(app?.detail).toContain("Another program");
    } finally {
      await other.close();
    }
  });

  it("F-28 still prints a JSON report when testing can't start", async () => {
    const pc = await Computer.new();
    writeFileSync(join(pc.dataDir, "state.json"), "{ not json");
    const result = await pc.run(["doctor", "--test", "--goal", "share", "--json"]);
    expect(result.code).not.toBe(2);
    const report = json(result.out);
    expect(status(report, "saved-state")).toBe("fail");
    expect(report.problems.length).toBeGreaterThan(0);
  });

  it("F-28 skips repair when there are no borrowed tools yet", async () => {
    const pc = await Computer.new();
    const state = pc.readState();
    state.borrowedGrants = [];
    writeFileSync(join(pc.dataDir, "state.json"), JSON.stringify(state, null, 2));
    const result = await pc.run(["setup", "--goal", "borrow", "--json"]);
    const report = json(result.out);
    expect(report.problems).toEqual([]);
    expect(existsSync(pc.t3())).toBe(false);
  });

  it("repairs one borrowed tool without taking out the others", async () => {
    const pc = await Computer.new();
    const state = pc.readState();
    const first = state.borrowedGrants[0];
    state.borrowedGrants.push({ ...first, ticket: { ...first.ticket, grantId: "g-2", providerInstanceId: "ts-lena", displayName: "Lena's Tool" } });
    writeFileSync(join(pc.dataDir, "state.json"), JSON.stringify(state, null, 2));
    const listed = () => Object.keys((JSON.parse(readFileSync(pc.t3(), "utf8")) as { providerInstances: object }).providerInstances);
    expect((await pc.run(["repair-t3"])).code).toBe(0);
    expect(listed()).toEqual(["ts-jo", "ts-lena"]);
    expect((await pc.run(["repair-t3", "--grant", "g-1"])).code).toBe(0);
    expect(listed()).toEqual(["ts-jo", "ts-lena"]);
  });

  it("points out entries nobody lends any more, and setup takes them out", async () => {
    const pc = await Computer.new();
    expect((await pc.run(["repair-t3"])).code).toBe(0);
    const state = pc.readState();
    state.borrowedGrants = [];
    writeFileSync(join(pc.dataDir, "state.json"), JSON.stringify(state, null, 2));
    expect(status(json((await pc.run(["doctor", "--json"])).out), "t3-settings")).toBe("warn");
    await pc.run(["setup", "--goal", "borrow", "--json"]);
    expect((JSON.parse(readFileSync(pc.t3(), "utf8")) as { providerInstances: object }).providerInstances).toEqual({});
  });

  it("F-28 accepts --data-dir and --port/--daemon-url", async () => {
    const pc = await Computer.new();
    const port = await freePort();
    const stdio = { stdout: () => {}, stderr: () => {} };
    const options: CliOptions = {
      env: { T3CODE_HOME: pc.t3Home, PATH: "" },
      home: pc.root,
      now: () => NOW,
      io: stdio,
    };
    const out: string[] = [];
    const code = await runCli(
      ["doctor", "--json", "--goal", "borrow", "--data-dir", pc.dataDir, "--port", String(port)],
      { ...options, io: { stdout: (t) => out.push(t), stderr: () => {} } },
    );
    expect(code).toBe(1);
    const report = json(out.join(""));
    expect(report.paths.data).toBe(pc.dataDir);
    const app = report.checks.find((item) => item.id === "app") as { evidence?: { port?: number } };
    expect(app.evidence?.port).toBe(port);

    const parsed = parseCli(["doctor", "--daemon-url", "http://127.0.0.1:4312"]);
    expect(parsed.port).toBe(4312);
    expect(() => parseCli(["doctor", "--daemon-url", "http://example.com:4312"])).toThrow();
    expect(() => parseCli(["doctor", "--port", "70000"])).toThrow();
  });

  it("F-32 redacts fix commands and friend messages in printed reports", () => {
    const code = `TS-${"x7Kq2mXr91Tb".repeat(10)}`;
    const report = {
      ok: false,
      goal: "borrow" as const,
      ready: { borrow: false, share: true },
      version: VERSION,
      os: "windows x86_64",
      checkedAt: new Date(NOW).toISOString(),
      paths: { cli: "cli", app: "app", connector: "connector", data: "data", log: "log", t3Settings: null },
      checks: [
        {
          id: "x",
          title: "X",
          status: "fail" as const,
          neededTo: "borrow" as const,
          detail: `detail ${code}`,
          evidence: { code },
          fix: { what: "fix", command: `echo ${code}`, askFirst: false },
          messageForFriend: `send ${code}`,
        },
      ],
    };
    const out: string[] = [];
    showReport(report, false, [`problem ${code}`], { stdout: (t) => out.push(t), stderr: () => {} });
    const text = out.join("");
    expect(text).not.toContain(code);
    expect(text).toContain("TS-[hidden]");
    const jsonOut: string[] = [];
    showReport(report, true, [`problem ${code}`], { stdout: (t) => jsonOut.push(t), stderr: () => {} });
    expect(jsonOut.join("")).not.toContain(code);
  });

  it("F-31 prints a guide that matches this version and names the real flags", async () => {
    const pc = await Computer.new();
    const help = await pc.run(["--help"]);
    expect(help.code).toBe(0);
    expect(help.out).toContain("doctor");
    const version = await pc.run(["--version"]);
    expect(version.code).toBe(0);
    expect(version.out).toContain(VERSION);
    const guide = await pc.run(["guide"]);
    expect(guide.code).toBe(0);
    expect(guide.out).toContain("0.4.0 and newer");
    expect(guide.out).not.toContain("Version 0.2.0 and older");
    expect(guide.out).toContain("--daemon-url");
    expect(guide.out).toContain("TOKENSHARE_HOME");
    expect(guide.out).toContain("may briefly show a session");
  });

  it("rejects malformed command lines with exit 2", async () => {
    const pc = await Computer.new();
    expect((await pc.run(["nope"])).code).toBe(2);
    expect((await pc.run(["doctor", "--goal", "sideways"])).code).toBe(2);
    expect((await pc.run(["guide", "--json"])).code).toBe(2);
    const usage = await pc.run(["doctor", "--goal"]);
    expect(usage.code).toBe(2);
    expect(usage.err).toContain("error:");
  });
});
