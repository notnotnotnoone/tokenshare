import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Log } from "../log";
import { AcpChildHandle, type Launch } from "./runner";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ts-acp-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

const node = process.execPath;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function script(name: string, source: string): Launch {
  const path = join(dir, name);
  writeFileSync(path, source);
  return { program: node, args: [path] };
}

async function until(condition: () => boolean, ms = 15000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (condition()) return;
    await sleep(20);
  }
  if (!condition()) throw new Error("timed out waiting for condition");
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitDead(pid: number, ms = 5000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!alive(pid)) return true;
    await sleep(20);
  }
  return !alive(pid);
}

function killLeftover(pid: number | undefined): void {
  if (pid && alive(pid)) {
    try {
      process.kill(pid);
    } catch {
      // Already gone.
    }
  }
}

const ECHO_TOOL = String.raw`
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { echo: line } }) + "\n");
});
rl.on("close", () => process.exit(0));
`;

const HANG_TOOL = String.raw`
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const helper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
fs.writeFileSync(process.env.PID_FILE, JSON.stringify({ tool: process.pid, helper: helper.pid }));
process.stdin.resume();
process.on("SIGTERM", () => {});
setInterval(() => {}, 1000);
`;

describe("AcpChildHandle", () => {
  it("writes lines, reads replies and stops after the child has exited", async () => {
    const handle = await AcpChildHandle.spawn(script("echo.js", ECHO_TOOL), dir);
    try {
      await handle.sendLine('{"hello":"world"}');
      const first = await handle.nextLine();
      expect(JSON.parse(first!)).toEqual({ jsonrpc: "2.0", id: 1, result: { echo: '{"hello":"world"}' } });

      await handle.sendLine('{"withNewline":true}\n');
      const second = await handle.nextLine();
      expect(JSON.parse(second!).result.echo).toBe('{"withNewline":true}');

      const exit = await handle.stop();
      expect(exit.code !== null || exit.signal !== null).toBe(true);
      expect(handle.exitCode).toBe(exit.code);
      expect(handle.exitSignal).toBe(exit.signal);
      expect(await handle.nextLine()).toBeNull();
      await expect(handle.sendLine("more")).rejects.toThrow("stopped working");
    } finally {
      await handle.stop();
    }
  });

  it("delivers a final line without a newline when the tool exits", async () => {
    const handle = await AcpChildHandle.spawn(
      script(
        "partial.js",
        String.raw`
process.stdout.write('{"partial":true}');
setTimeout(() => process.exit(0), 30);
`,
      ),
      dir,
    );
    const lines: string[] = [];
    for await (const line of handle.lines()) lines.push(line);
    expect(lines).toEqual(['{"partial":true}']);
    expect((await handle.exited).code).toBe(0);
  });

  it("keeps reading after non-UTF-8 bytes on stdout and stderr", async () => {
    const handle = await AcpChildHandle.spawn(
      script(
        "badutf8.js",
        String.raw`
process.stdout.write(Buffer.from([0x7b, 0xff, 0xfe, 0x7d, 0x0a]));
process.stdout.write('{"ok":true}\n');
process.stderr.write(Buffer.from([0xff, 0xfe, 0x0a]));
process.stderr.write("real error\n");
process.stdin.resume();
process.stdin.on("end", () => process.exit(0));
`,
      ),
      dir,
    );
    try {
      const first = await handle.nextLine();
      expect(first).toContain("\uFFFD");
      const second = await handle.nextLine();
      expect(JSON.parse(second!)).toEqual({ ok: true });
      await until(() => handle.stderrTail.some((line) => line.includes("real error")));
      expect(handle.stderrTail.join("\n")).toContain("\uFFFD");
      expect(handle.stderrTail.join("\n")).toContain("real error");
    } finally {
      await handle.stop();
    }
  });

  it("keeps only a bounded, redacted tail of stderr", async () => {
    const tool = script(
      "noisy.js",
      String.raw`
const lines = [];
for (let i = 1; i <= 30; i++) lines.push("error " + i + (i === 30 ? " sk-ant-aaaaaaaaaaaaaaaaaaaa" : ""));
process.stderr.write(lines.join("\n") + "\n");
process.stdin.resume();
process.stdin.on("end", () => process.exit(0));
`,
    );
    const handle = await AcpChildHandle.spawn(tool, dir, { stderrLines: 5, stderrBytes: 4096 });
    try {
      await until(() => handle.stderrTail.at(-1)?.startsWith("error 30") ?? false);
      expect(handle.stderrTail).toEqual(["error 26", "error 27", "error 28", "error 29", "error 30 sk-[hidden]"]);
      expect(handle.stderrSummary()).not.toContain("aaaaaaaaaaaaaaaaaaaa");
      expect(handle.stderrSummary(20)).toHaveLength(20);
    } finally {
      await handle.stop();
    }
  });

  it("keeps the stderr tail within its byte budget", async () => {
    const a = "a".repeat(80);
    const b = "b".repeat(80);
    const handle = await AcpChildHandle.spawn(
      script(
        "bytes.js",
        String.raw`
process.stderr.write("${a}\n");
process.stderr.write("${b}\n");
process.stdin.resume();
process.stdin.on("end", () => process.exit(0));
`,
      ),
      dir,
      { stderrLines: 20, stderrBytes: 100 },
    );
    try {
      await until(() => handle.stderrTail.at(-1) === b);
      expect(handle.stderrTail).toEqual([b]);
    } finally {
      await handle.stop();
    }
  });

  it("logs a non-zero exit with its redacted stderr", async () => {
    const warnings: string[] = [];
    const log: Log = {
      info: () => {},
      warn: (message) => void warnings.push(message),
      error: () => {},
    };
    const handle = await AcpChildHandle.spawn(
      script(
        "crash.js",
        String.raw`
process.stderr.write("first problem\n");
process.stderr.write("missing library sk-ant-aaaaaaaaaaaaaaaaaaaa\n");
process.exit(3);
`,
      ),
      dir,
      { log },
    );
    const exit = await handle.exited;
    expect(exit.code).toBe(3);
    await until(() => warnings.length > 0);
    expect(warnings[0]).toContain("stopped working");
    expect(warnings[0]).toContain("code 3");
    expect(warnings[0]).toContain("missing library sk-[hidden]");
    expect(handle.stderrSummary()).toContain("missing library sk-[hidden]");
  });

  it("stops a hanging tool and everything it started", async () => {
    const pidFile = join(dir, "pids.json");
    const handle = await AcpChildHandle.spawn(script("hang.js", HANG_TOOL), dir, {
      env: { ...process.env, PID_FILE: pidFile },
      graceMs: 200,
      killWaitMs: 200,
    });
    let pids: { tool: number; helper: number } | undefined;
    let stopped = false;
    try {
      await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim().endsWith("}"));
      const parsed: { tool: number; helper: number } = JSON.parse(readFileSync(pidFile, "utf8"));
      pids = parsed;
      expect(handle.pid).toBe(parsed.tool);
      expect(alive(parsed.tool)).toBe(true);
      expect(alive(parsed.helper)).toBe(true);

      const exit = await handle.stop();
      stopped = true;
      expect(exit.code !== 0 || exit.signal !== null).toBe(true);
      expect(await waitDead(parsed.tool)).toBe(true);
      expect(await waitDead(parsed.helper)).toBe(true);
    } finally {
      if (!stopped) await handle.stop().catch(() => {});
      killLeftover(pids?.tool);
      killLeftover(pids?.helper);
    }
  });

  it("kills helpers a tool leaves behind when it closes itself", async () => {
    const pidFile = join(dir, "pids.json");
    const handle = await AcpChildHandle.spawn(
      script(
        "graceful.js",
        String.raw`
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const helper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
fs.writeFileSync(process.env.PID_FILE, JSON.stringify({ tool: process.pid, helper: helper.pid }));
process.stdin.resume();
process.stdin.on("end", () => process.exit(0));
`,
      ),
      dir,
      { env: { ...process.env, PID_FILE: pidFile }, graceMs: 1000 },
    );
    let pids: { tool: number; helper: number } | undefined;
    let stopped = false;
    try {
      await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim().endsWith("}"));
      const parsed: { tool: number; helper: number } = JSON.parse(readFileSync(pidFile, "utf8"));
      pids = parsed;
      expect(alive(parsed.helper)).toBe(true);
      await handle.stop();
      stopped = true;
      expect(await waitDead(parsed.tool)).toBe(true);
      expect(await waitDead(parsed.helper)).toBe(true);
    } finally {
      if (!stopped) await handle.stop().catch(() => {});
      killLeftover(pids?.tool);
      killLeftover(pids?.helper);
    }
  });

  it.runIf(process.platform === "win32")("starts a .cmd tool and kills its whole tree", async () => {
    const pidFile = join(dir, "pids.json");
    const inner = join(dir, "inner.js");
    writeFileSync(inner, HANG_TOOL);
    const cmd = join(dir, "tool.cmd");
    writeFileSync(cmd, `@echo off\r\n"${node}" "${inner}"\r\n`);

    const handle = await AcpChildHandle.spawn({ program: cmd, args: [] }, dir, {
      env: { ...process.env, PID_FILE: pidFile },
      graceMs: 200,
      killWaitMs: 200,
    });
    let pids: { tool: number; helper: number } | undefined;
    let stopped = false;
    try {
      await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim().endsWith("}"));
      const parsed: { tool: number; helper: number } = JSON.parse(readFileSync(pidFile, "utf8"));
      pids = parsed;
      const cmdPid = handle.pid!;
      expect(alive(cmdPid)).toBe(true);
      expect(alive(parsed.tool)).toBe(true);
      expect(alive(parsed.helper)).toBe(true);

      await handle.stop();
      stopped = true;
      expect(await waitDead(cmdPid)).toBe(true);
      expect(await waitDead(parsed.tool)).toBe(true);
      expect(await waitDead(parsed.helper)).toBe(true);
    } finally {
      if (!stopped) await handle.stop().catch(() => {});
      killLeftover(handle.pid);
      killLeftover(pids?.tool);
      killLeftover(pids?.helper);
    }
  });

  it("reports a line over the limit as a read error instead of buffering it", async () => {
    const handle = await AcpChildHandle.spawn(
      script(
        "big.js",
        String.raw`
process.stdout.write("ok line\n");
process.stdout.write("x".repeat(500) + "\n");
process.stdout.write("y".repeat(50000) + "\n");
process.stdout.write("after\n");
process.stdin.resume();
process.stdin.on("end", () => process.exit(0));
`,
      ),
      dir,
      { maxLineBytes: 64 },
    );
    try {
      expect(await handle.nextLine()).toBe("ok line");
      expect(await handle.nextLine()).toBeNull();
      expect(handle.readError?.message).toMatch(/too long/);
      expect(handle.exitCode).toBeNull();
    } finally {
      await handle.stop();
    }
  });

  it("does not lose lines when the bounded output queue fills", async () => {
    const handle = await AcpChildHandle.spawn(
      script(
        "many.js",
        String.raw`
for (let i = 1; i <= 600; i++) process.stdout.write("line " + i + " " + "x".repeat(200) + "\n");
process.stdin.resume();
process.stdin.on("end", () => process.exit(0));
`,
      ),
      dir,
    );
    try {
      await sleep(120);
      const lines: string[] = [];
      while (lines.length < 600) {
        const line = await handle.nextLine();
        if (line === null) break;
        lines.push(line);
      }
      expect(lines).toHaveLength(600);
      expect(lines[0].startsWith("line 1 ")).toBe(true);
      expect(lines[599].startsWith("line 600 ")).toBe(true);
    } finally {
      await handle.stop();
    }
  });

  it.runIf(process.platform === "win32")("kills grandchildren on Windows even when the root exits immediately on stdin EOF", async () => {
    const pidFile = join(dir, "eof-pids.json");
    const handle = await AcpChildHandle.spawn(
      script(
        "eof-orphan.js",
        String.raw`
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const helper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
fs.writeFileSync(process.env.PID_FILE, JSON.stringify({ tool: process.pid, helper: helper.pid }));
process.stdin.resume();
process.stdin.on("end", () => process.exit(0));
`,
      ),
      dir,
      { env: { ...process.env, PID_FILE: pidFile } },
    );
    let pids: { tool: number; helper: number } | undefined;
    let stopped = false;
    try {
      await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim().endsWith("}"));
      const parsed: { tool: number; helper: number } = JSON.parse(readFileSync(pidFile, "utf8"));
      pids = parsed;
      expect(alive(parsed.helper)).toBe(true);
      await handle.stop();
      stopped = true;
      expect(await waitDead(parsed.tool)).toBe(true);
      expect(await waitDead(parsed.helper)).toBe(true);
    } finally {
      if (!stopped) await handle.stop().catch(() => {});
      killLeftover(pids?.tool);
      killLeftover(pids?.helper);
    }
  });

  it("keeps draining stdout after an oversized line when the queue was already full", async () => {
    const handle = await AcpChildHandle.spawn(
      script(
        "big-full-queue.js",
        String.raw`
for (let i = 1; i <= 300; i++) process.stdout.write("line " + i + "\n");
process.stdout.write("x".repeat(200) + "\n");
for (let i = 1; i <= 200; i++) process.stdout.write("after " + i + " " + "z".repeat(1000) + "\n");
process.stdout.write("DONE\n");
process.exit(0);
`,
      ),
      dir,
      { maxLineBytes: 64 },
    );
    try {
      await until(() => handle.readError !== null);
      const exit = await Promise.race([handle.exited, sleep(3000).then(() => null)]);
      expect(exit).not.toBeNull();
    } finally {
      await handle.stop();
    }
  });

  it("fails with a plain error when the program cannot start", async () => {
    await expect(AcpChildHandle.spawn({ program: join(dir, "no-such-tool-here") }, dir)).rejects.toThrow(
      /Couldn't start/,
    );
  });
});
