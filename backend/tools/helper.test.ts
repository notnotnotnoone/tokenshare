import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { LocalProvider } from "../types";
import {
  findProgram,
  helperFolder,
  helperScript,
  installClaudeHelper,
  installedHelper,
  markHelperReady,
  needsHelper,
  parseVersion,
  removeOldHelpers,
  updateClaudeHelper,
  usableHelpers,
} from "./index";
import { findTool, isOnThisComputer } from "./locate";
import type { CommandRunner, RunOptions, RunResult, ToolOptions } from "./types";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tokenshare-helper-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const delimiter = process.platform === "win32" ? ";" : ":";
const nodeDir = dirname(process.execPath);

function result(over: Partial<RunResult> = {}): RunResult {
  return { code: 0, signal: null, stdout: "", stderr: "", timedOut: false, ...over };
}

function makeNpmBin(root: string): string {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  if (process.platform === "win32") {
    writeFileSync(join(bin, "npm.cmd"), "@echo off\r\n");
  } else {
    const npm = join(bin, "npm");
    writeFileSync(npm, "#!/bin/sh\n");
    chmodSync(npm, 0o755);
  }
  return bin;
}

function makeDummyNodeBin(root: string): string {
  const bin = join(root, "nodebin");
  mkdirSync(bin, { recursive: true });
  if (process.platform === "win32") {
    writeFileSync(join(bin, "node.cmd"), "@echo off\r\n");
  } else {
    const node = join(bin, "node");
    writeFileSync(node, "#!/bin/sh\n");
    chmodSync(node, 0o755);
  }
  return bin;
}

const WORKING_AGENT = `
const rl = require("readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const m = JSON.parse(line);
  let body;
  if (m.method === "initialize") {
    body = { result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { delete: true } } } };
  } else if (m.method === "session/new") {
    body = { result: { sessionId: "s" } };
  } else {
    body = { result: {} };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, ...body }) + "\\n");
});
`;
const BROKEN_AGENT = `console.error("broken helper"); process.exit(1);`;

function writeFakeHelper(folder: string, version: string, source = WORKING_AGENT): string {
  const pkg = join(folder, "node_modules", "@agentclientprotocol", "claude-agent-acp");
  mkdirSync(join(pkg, "dist"), { recursive: true });
  writeFileSync(join(pkg, "dist", "index.js"), source);
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@agentclientprotocol/claude-agent-acp", version }));
  return folder;
}

interface FakeOptions {
  latest?: string;
  nodeVersion?: string;
  install?: (version: string, cwd: string) => void | Promise<void>;
  installFailure?: Partial<RunResult>;
  viewFailure?: Partial<RunResult>;
  calls?: Array<{ program: string; args: readonly string[]; options: RunOptions }>;
}

function fakeRunner(options: FakeOptions = {}): CommandRunner {
  return async (program, args, runOptions) => {
    options.calls?.push({ program, args, options: runOptions });
    if (args[0] === "--version") {
      return result({ stdout: `${options.nodeVersion ?? "v22.0.0"}\n` });
    }
    if (args[0] === "view") {
      if (options.viewFailure) return result({ code: 1, stderr: "view failed", ...options.viewFailure });
      return result({ stdout: `${options.latest ?? "0.119.2"}\n` });
    }
    if (args[0] === "install") {
      if (options.installFailure) {
        return result({ code: 1, stderr: "install failed", ...options.installFailure });
      }
      const pkg = args[args.length - 1];
      const version = pkg.slice(pkg.lastIndexOf("@") + 1);
      await options.install?.(version, runOptions.cwd ?? "");
      return result({ stdout: "added\n" });
    }
    throw new Error(`unexpected command ${program} ${args.join(" ")}`);
  };
}

function optionsFor(root: string, runner: CommandRunner, extra: Partial<ToolOptions> = {}): ToolOptions {
  const bin = makeNpmBin(root);
  return {
    dataDir: join(root, "data"),
    home: join(root, "home"),
    env: { PATH: `${bin}${delimiter}${nodeDir}` },
    runner,
    now: () => 1_700_000_000_000,
    ...extra,
  };
}

function claudeProvider(): LocalProvider {
  return {
    id: "claude-code",
    displayName: "Claude Code",
    kind: "claudeCode",
    commandPath: "claude-agent-acp",
    commandArgs: [],
    enabled: true,
  };
}

describe("helper versions", () => {
  it("only counts released helper versions", () => {
    expect(parseVersion("0.119.2\n")).toEqual([0, 119, 2]);
    for (const bad of ["0.119.3-preview.1", "0.119", "1.2.3.4", "../x", ""]) {
      expect(parseVersion(bad), bad).toBeNull();
    }
  });

  it("uses a new helper only after it worked", async () => {
    const root = tempDir();
    const data = join(root, "data");
    expect(installedHelper(data)).toBeNull();
    const first = writeFakeHelper(join(data, "tools"), "0.118.1");
    expect(installedHelper(data)).toBe(helperScript(first));

    const newer = writeFakeHelper(helperFolder(data, [0, 119, 2]), "0.119.2");
    expect(installedHelper(data)).toBe(helperScript(first));
    await markHelperReady(data, [0, 119, 2]);
    expect(installedHelper(data)).toBe(helperScript(newer));
  });

  it("ignores a helper whose package version doesn't match its folder", async () => {
    const root = tempDir();
    const data = join(root, "data");
    writeFakeHelper(helperFolder(data, [0, 119, 2]), "0.118.0");
    await markHelperReady(data, [0, 119, 2]);
    expect(installedHelper(data)).toBeNull();
    expect(usableHelpers(data)).toEqual([]);
  });

  it("keeps the helper before the newest", async () => {
    const root = tempDir();
    const data = join(root, "data");
    const first = writeFakeHelper(join(data, "tools"), "0.9.0");
    const second = writeFakeHelper(helperFolder(data, [0, 10, 0]), "0.10.0");
    await markHelperReady(data, [0, 10, 0]);
    await removeOldHelpers(data);
    expect(helperScript(first)).not.toBeNull();

    const broken = writeFakeHelper(helperFolder(data, [0, 10, 1]), "0.10.1");
    const third = writeFakeHelper(helperFolder(data, [0, 11, 0]), "0.11.0");
    await markHelperReady(data, [0, 11, 0]);
    await removeOldHelpers(data);
    expect(helperScript(first)).toBeNull();
    expect(existsSync(broken)).toBe(false);
    expect(helperScript(second)).not.toBeNull();
    expect(installedHelper(data)).toBe(helperScript(third));
  });
});

describe("finding the Claude helper", () => {
  it("needs the helper until it is installed, then starts it with node", async () => {
    const root = tempDir();
    const options = optionsFor(
      root,
      fakeRunner({
        latest: "0.120.0",
        install: (version, cwd) => {
          writeFakeHelper(cwd, version);
        },
      }),
    );
    const provider = claudeProvider();
    expect(needsHelper(provider, options)).toBe(true);
    expect(findTool(provider, options)).toBeNull();

    await installClaudeHelper(options);
    expect(needsHelper(provider, options)).toBe(false);
    expect(isOnThisComputer(provider, options)).toBe(true);
    const script = helperScript(helperFolder(options.dataDir, [0, 120, 0]));
    expect(script).not.toBeNull();
    const launch = findTool(provider, options);
    expect(launch?.args[0]).toBe(script);
    expect(findProgram("node", options)).not.toBeNull();
  });

  it("considers Claude present when only the claude CLI is installed", () => {
    const root = tempDir();
    const bin = join(root, "bin");
    mkdirSync(bin, { recursive: true });
    const claude = process.platform === "win32" ? join(bin, "claude.cmd") : join(bin, "claude");
    writeFileSync(claude, process.platform === "win32" ? "@echo off" : "#!/bin/sh\n");
    if (process.platform !== "win32") chmodSync(claude, 0o755);
    const options: ToolOptions = {
      dataDir: join(root, "data"),
      home: join(root, "home"),
      env: { PATH: bin },
    };
    expect(findTool(claudeProvider(), options)).toBeNull();
    expect(isOnThisComputer(claudeProvider(), options)).toBe(true);
  });
});

describe("installClaudeHelper", () => {
  it("downloads, checks and marks the newest helper ready", async () => {
    const root = tempDir();
    const calls: FakeOptions["calls"] = [];
    const runner = fakeRunner({
      latest: "0.120.0",
      calls,
      install: (version, cwd) => {
        writeFakeHelper(cwd, version);
      },
    });
    const options = optionsFor(root, runner);
    await installClaudeHelper(options);

    const folder = helperFolder(options.dataDir, [0, 120, 0]);
    expect(existsSync(join(folder, "ready"))).toBe(true);
    expect(installedHelper(options.dataDir)).toBe(helperScript(folder));
    expect(existsSync(join(options.dataDir, "tools", "install.lock"))).toBe(false);
    expect(readdirSync(join(options.dataDir, "tools")).filter((name) => name.startsWith(".staging"))).toEqual([]);
    expect(readdirSync(join(options.dataDir, "checks"))).toEqual([]);

    const installCall = calls.find((call) => call.args[0] === "install");
    expect(installCall?.args).toContain("--ignore-scripts");
    expect(installCall?.args).toContain("--no-audit");
    expect(installCall?.args).toContain("--no-fund");
    expect(installCall?.args).toContain("@agentclientprotocol/claude-agent-acp@0.120.0");
    expect(installCall?.options.env?.PATH?.startsWith(dirname(findProgram("node", options) ?? ""))).toBe(true);
  });

  it("falls back to the known good helper when the newest one doesn't work", async () => {
    const root = tempDir();
    const runner = fakeRunner({
      latest: "0.120.0",
      install: (version, cwd) => {
        writeFakeHelper(cwd, version, version === "0.120.0" ? BROKEN_AGENT : WORKING_AGENT);
      },
    });
    const options = optionsFor(root, runner);
    await installClaudeHelper(options);

    const fallback = helperFolder(options.dataDir, [0, 119, 2]);
    expect(existsSync(join(fallback, "ready"))).toBe(true);
    expect(existsSync(join(helperFolder(options.dataDir, [0, 120, 0]), "ready"))).toBe(false);
    expect(installedHelper(options.dataDir)).toBe(helperScript(fallback));
  });

  // Elsewhere the usual install folders are searched too, and a CI machine has Node in one.
  it.runIf(process.platform === "win32")("asks for Node 22 when Node is missing", async () => {
    const root = tempDir();
    const bin = makeNpmBin(root);
    const calls: FakeOptions["calls"] = [];
    const options: ToolOptions = {
      dataDir: join(root, "data"),
      home: join(root, "home"),
      env: { PATH: bin },
      runner: fakeRunner({ calls }),
    };
    await expect(installClaudeHelper(options)).rejects.toThrow("This needs Node.js 22 or newer.");
    expect(calls).toEqual([]);
  });

  it("says which Node is too old", async () => {
    const root = tempDir();
    const calls: FakeOptions["calls"] = [];
    const options = optionsFor(root, fakeRunner({ nodeVersion: "v20.1.0", calls }));
    await expect(installClaudeHelper(options)).rejects.toThrow("Found Node.js v20.1.0");
    expect(calls.some((call) => call.args[0] === "view")).toBe(false);
  });

  it.runIf(process.platform === "win32")("says npm is missing instead of blaming Node", async () => {
    const root = tempDir();
    const nodeBin = makeDummyNodeBin(root);
    const calls: FakeOptions["calls"] = [];
    const options: ToolOptions = {
      dataDir: join(root, "data"),
      home: join(root, "home"),
      env: { PATH: nodeBin },
      runner: fakeRunner({ calls }),
    };
    await expect(installClaudeHelper(options)).rejects.toThrow("npm is missing. Install Node.js from nodejs.org.");
    expect(calls.every((call) => call.args[0] === "--version")).toBe(true);
  });

  it("reports npm's useful error line when the download fails", async () => {
    const root = tempDir();
    const runner = fakeRunner({
      latest: "0.120.0",
      installFailure: {
        code: 1,
        stderr:
          "npm error code EAI_AGAIN\nnpm error A complete log of this run can be found in:\nnpm error C:\\Users\\x\\npm.log\n",
      },
    });
    const options = optionsFor(root, runner);
    await expect(installClaudeHelper(options)).rejects.toThrow("The download failed: npm error code EAI_AGAIN");
    expect(existsSync(join(options.dataDir, "tools", "install.lock"))).toBe(false);
  });
});

describe("updateClaudeHelper", () => {
  it("does nothing until the user has downloaded a helper", async () => {
    const root = tempDir();
    const calls: FakeOptions["calls"] = [];
    const options = optionsFor(root, fakeRunner({ calls }));
    expect(await updateClaudeHelper(options)).toBeNull();
    expect(calls).toEqual([]);
  });

  it("does nothing when the newest version isn't newer", async () => {
    const root = tempDir();
    const options = optionsFor(root, fakeRunner({ latest: "0.119.2" }));
    const folder = writeFakeHelper(helperFolder(options.dataDir, [0, 119, 2]), "0.119.2");
    await markHelperReady(options.dataDir, [0, 119, 2]);
    expect(await updateClaudeHelper(options)).toBeNull();
    expect(installedHelper(options.dataDir)).toBe(helperScript(folder));
  });

  it("switches to a newer helper once it opens a session and keeps the previous one", async () => {
    const root = tempDir();
    const runner = fakeRunner({
      latest: "0.120.0",
      install: (version, cwd) => {
        writeFakeHelper(cwd, version);
      },
    });
    const options = optionsFor(root, runner);
    const old = writeFakeHelper(join(options.dataDir, "tools"), "0.110.0");
    const current = helperFolder(options.dataDir, [0, 119, 2]);
    writeFakeHelper(current, "0.119.2");
    await markHelperReady(options.dataDir, [0, 119, 2]);

    expect(await updateClaudeHelper(options)).toEqual([0, 120, 0]);
    const newest = helperFolder(options.dataDir, [0, 120, 0]);
    expect(existsSync(join(newest, "ready"))).toBe(true);
    expect(installedHelper(options.dataDir)).toBe(helperScript(newest));
    expect(helperScript(current)).not.toBeNull();
    expect(helperScript(old)).toBeNull();
  });

  it("keeps using the old helper when the newer one fails to open a session", async () => {
    const root = tempDir();
    const runner = fakeRunner({
      latest: "0.120.0",
      install: (version, cwd) => {
        writeFakeHelper(cwd, version, BROKEN_AGENT);
      },
    });
    const options = optionsFor(root, runner);
    const current = helperFolder(options.dataDir, [0, 119, 2]);
    writeFakeHelper(current, "0.119.2");
    await markHelperReady(options.dataDir, [0, 119, 2]);

    await expect(updateClaudeHelper(options)).rejects.toThrow("0.120.0 is not usable yet (failed:");
    expect(existsSync(join(helperFolder(options.dataDir, [0, 120, 0]), "ready"))).toBe(false);
    expect(installedHelper(options.dataDir)).toBe(helperScript(current));
  });
});
