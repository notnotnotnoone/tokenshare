import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { LocalProvider } from "../types";
import { adoptShellPath, findProgram, nodeIsNewEnough, pathLine, versionOf } from "./find";
import { findTool } from "./locate";
import type { CommandRunner } from "./types";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tokenshare-tools-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTool(dir: string, name: string): string {
  mkdirSync(dir, { recursive: true });
  if (process.platform === "win32") {
    const file = join(dir, `${name}.cmd`);
    writeFileSync(file, "@echo off\r\n");
    return file;
  }
  const file = join(dir, name);
  writeFileSync(file, "#!/bin/sh\n");
  chmodSync(file, 0o755);
  return file;
}

function tool(commandPath: string, args: string[] = []): LocalProvider {
  return {
    id: "tool",
    displayName: "Tool",
    kind: "customAcp",
    commandPath,
    commandArgs: args,
    enabled: true,
  };
}

function result(over: Partial<Awaited<ReturnType<CommandRunner>>> = {}) {
  return { code: 0, signal: null, stdout: "", stderr: "", timedOut: false, ...over };
}

describe("pathLine", () => {
  it("reads PATH past whatever the shell prints", () => {
    const output = "Welcome back!\nHOME=/Users/sam\nPATH=/opt/homebrew/bin:/usr/bin\nTERM=dumb\n";
    expect(pathLine(output)).toBe("/opt/homebrew/bin:/usr/bin");
    expect(pathLine("zsh: command not found")).toBeNull();
  });
});

describe("findProgram", () => {
  it("ignores blank names", () => {
    expect(findProgram("", { env: {}, home: tempDir(), platform: "win32" })).toBeNull();
    expect(findProgram("   ", { env: {}, home: tempDir(), platform: "win32" })).toBeNull();
  });

  it("finds a program on PATH", () => {
    const bin = tempDir();
    const expected = makeTool(bin, "my-tool");
    const found = findProgram("my-tool", { env: { PATH: bin }, home: tempDir() });
    expect(found).toBe(expected);
  });

  it("finds a program in a usual install folder when PATH doesn't say", () => {
    const home = tempDir();
    const bin = join(home, ".local", "bin");
    const expected = makeTool(bin, "my-tool");
    const found = findProgram("my-tool", { env: { PATH: "" }, home });
    expect(found).toBe(expected);
  });

  it("looks on PATH before the usual folders", () => {
    const home = tempDir();
    const first = makeTool(join(home, "first"), "my-tool");
    makeTool(join(home, ".local", "bin"), "my-tool");
    expect(findProgram("my-tool", { env: { PATH: join(home, "first") }, home })).toBe(first);
  });

  it("finds an explicit path", () => {
    const bin = tempDir();
    const file = makeTool(bin, "my-tool");
    expect(findProgram(file, { env: {}, home: tempDir() })).toBe(file);
  });

  it.runIf(process.platform === "win32")("finds npm .cmd tools on Windows", () => {
    const dir = tempDir();
    const bare = join(dir, "agent");
    writeFileSync(bare, "#!/bin/sh");
    expect(findProgram(bare, { env: { PATH: "" }, home: tempDir() })).toBeNull();
    writeFileSync(join(dir, "agent.cmd"), "@echo off");
    expect(findProgram(bare, { env: { PATH: "" }, home: tempDir() })).toBe(join(dir, "agent.cmd"));
  });

  it.runIf(process.platform === "win32")("resolves an explicit .ps1 path to its .cmd sibling (SIM-08)", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "opencode.ps1"), "Write-Output hi");
    writeFileSync(join(dir, "opencode.cmd"), "@echo off");
    expect(findProgram(join(dir, "opencode.ps1"), { env: { PATH: "" }, home: tempDir() })).toBe(
      join(dir, "opencode.cmd"),
    );
  });

  it.runIf(process.platform === "win32")("keeps a .ps1 with no sibling and starts it through PowerShell", () => {
    const dir = tempDir();
    const script = join(dir, "solo.ps1");
    writeFileSync(script, "Write-Output hi");
    const env = { PATH: "" };
    expect(findProgram(script, { env, home: tempDir() })).toBe(script);
    const bin = tempDir();
    const shell = join(bin, "pwsh.cmd");
    writeFileSync(shell, "@echo off");
    const launch = findTool(tool(script, ["acp"]), {
      dataDir: tempDir(),
      env: { PATH: bin },
      home: tempDir(),
    });
    expect(launch).toEqual({
      program: shell,
      args: [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        script,
        "acp",
      ],
    });
  });

  it.runIf(process.platform === "win32")("uses the .cmd sibling directly when given .ps1", () => {
    const dir = tempDir();
    const cmd = join(dir, "opencode.cmd");
    writeFileSync(join(dir, "opencode.ps1"), "");
    writeFileSync(cmd, "@echo off");
    const launch = findTool(tool(join(dir, "opencode.ps1"), ["acp"]), {
      dataDir: tempDir(),
      env: { PATH: "" },
      home: tempDir(),
    });
    expect(launch).toEqual({ program: cmd, args: ["acp"] });
  });

  it.runIf(process.platform !== "win32")("skips a file that isn't executable on Unix", () => {
    const bin = tempDir();
    const file = join(bin, "my-tool");
    writeFileSync(file, "#!/bin/sh\n");
    chmodSync(file, 0o644);
    expect(findProgram("my-tool", { env: { PATH: bin }, home: tempDir() })).toBeNull();
    chmodSync(file, 0o755);
    expect(findProgram("my-tool", { env: { PATH: bin }, home: tempDir() })).toBe(file);
  });
});

describe("adoptShellPath", () => {
  it("puts the login shell's PATH first and removes duplicates", async () => {
    const home = tempDir();
    let asked: readonly string[] = [];
    const runner: CommandRunner = async (_program, args) => {
      asked = args;
      return result({ stdout: "Welcome back!\nPATH=/opt/homebrew/bin:/usr/bin\n" });
    };
    const env: NodeJS.ProcessEnv = { SHELL: "/bin/zsh", PATH: "/usr/bin:/bin" };
    const updated = await adoptShellPath({ env, home, platform: "linux", runner });
    expect(asked).toEqual(["-ilc", "/usr/bin/env"]);
    expect(updated.PATH).toBe(
      [
        "/opt/homebrew/bin",
        "/usr/bin",
        "/bin",
        join(home, ".local", "bin"),
        join(home, ".claude", "local"),
        join(home, ".opencode", "bin"),
        join(home, ".bun", "bin"),
        "/usr/local/bin",
      ].join(":"),
    );
  });

  it("keeps the current PATH when the shell hangs or fails", async () => {
    const home = tempDir();
    const runner: CommandRunner = async () => result({ timedOut: true });
    const env: NodeJS.ProcessEnv = { PATH: "/bin" };
    const updated = await adoptShellPath({ env, home, platform: "darwin", runner });
    expect(updated.PATH?.startsWith("/bin:")).toBe(true);
    expect(updated.PATH).toContain(join(home, ".local", "bin"));
    expect(updated.PATH).toContain("/usr/local/bin");
  });
});

describe("versionOf", () => {
  it("keeps the clipped first line of stdout", async () => {
    const runner: CommandRunner = async () =>
      result({ stdout: `v22.1.0\nsecond line\n` });
    expect(await versionOf("node", { runner })).toBe("v22.1.0");
    const long = "x".repeat(300);
    expect(await versionOf("node", { runner: async () => result({ stdout: long }) })).toBe("x".repeat(200));
  });

  it("reads a real program's version through the default runner", async () => {
    expect(await versionOf(process.execPath)).toBe(process.version);
  });

  it("returns null when the program fails, times out or prints nothing", async () => {
    expect(
      await versionOf("node", { runner: async () => result({ code: 1, stdout: "error text" }) }),
    ).toBeNull();
    expect(
      await versionOf("node", { runner: async () => result({ timedOut: true, stdout: "v22.0.0" }) }),
    ).toBeNull();
    expect(await versionOf("node", { runner: async () => result({ stdout: "  \n" }) })).toBeNull();
    expect(
      await versionOf("node", {
        runner: async () => {
          throw new Error("spawn failed");
        },
      }),
    ).toBeNull();
  });
});

describe("nodeIsNewEnough", () => {
  it("accepts Node 22 and newer only", () => {
    expect(nodeIsNewEnough("v22.0.0")).toBe(true);
    expect(nodeIsNewEnough("22.1.0")).toBe(true);
    expect(nodeIsNewEnough("v23.4.1")).toBe(true);
    expect(nodeIsNewEnough("v20.19.0")).toBe(false);
    expect(nodeIsNewEnough("v21.9.9")).toBe(false);
    expect(nodeIsNewEnough("22")).toBe(true);
    expect(nodeIsNewEnough("v22abc")).toBe(false);
    expect(nodeIsNewEnough("")).toBe(false);
    expect(nodeIsNewEnough("v4294967296.0.0")).toBe(false);
  });
});
