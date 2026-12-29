import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { LocalProvider } from "../types";
import { checkTool } from "./check";
import type { ToolOptions } from "./types";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tokenshare-check-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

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

function options(dir: string, extra: Partial<ToolOptions> = {}): ToolOptions {
  return {
    dataDir: join(dir, "data"),
    home: join(dir, "home"),
    env: { PATH: "" },
    now: () => 1_700_000_000_000,
    ...extra,
  };
}

function writeAgent(dir: string, source: string): string {
  const script = join(dir, `agent-${Math.random().toString(16).slice(2)}.js`);
  writeFileSync(script, source);
  return script;
}

/** Answers initialize normally, and session/new with the given JavaScript expression. */
function sessionAgent(sessionBody: string, extra = ""): string {
  return `
const rl = require("readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  ${extra}
  let body;
  if (m.method === "initialize") {
    body = { result: { protocolVersion: 1 } };
  } else {
    body = ${sessionBody};
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, ...body }) + "\\n");
});
`;
}

describe("checkTool", () => {
  it("says a tool that is not here is missing", async () => {
    const dir = tempDir();
    const check = await checkTool(tool("no-such-tool-here"), options(dir));
    expect(check).toEqual({
      status: "missing",
      detail: null,
      checkedAt: new Date(1_700_000_000_000).toISOString(),
    });
  });

  it("is ready only once it opens a session", async () => {
    const dir = tempDir();
    const statuses: string[] = [];
    for (const session of [
      `{ result: { sessionId: "s" } }`,
      `{ error: { code: -32000, message: "Authentication required" } }`,
      `{ error: { code: -32603, message: "broken" } }`,
    ]) {
      const script = writeAgent(dir, sessionAgent(session));
      const check = await checkTool(tool(process.execPath, [script]), options(dir));
      statuses.push(check.status);
      if (session.includes("-32603")) expect(check.detail).toBe("broken");
    }
    expect(statuses).toEqual(["ready", "signedOut", "failed"]);
  });

  it("reports the last line a crashed tool printed", async () => {
    const dir = tempDir();
    const script = writeAgent(dir, "console.error('missing library'); process.exit(1)");
    const crashed = await checkTool(tool(process.execPath, [script]), options(dir));
    expect(crashed.status).toBe("failed");
    expect(crashed.detail).toBe("It stopped: missing library");
  });

  it("keeps only the tail of a noisy tool's stderr", async () => {
    const dir = tempDir();
    const script = writeAgent(
      dir,
      `process.stderr.write("x".repeat(100000) + "\\n"); console.error("missing library"); process.exitCode = 1;`,
    );
    const crashed = await checkTool(tool(process.execPath, [script]), options(dir));
    expect(crashed.status).toBe("failed");
    expect(crashed.detail).toBe("It stopped: missing library");
  });

  it("does not send session/delete to a tool that advertises delete: false", async () => {
    const dir = tempDir();
    const marker = join(dir, "delete-sent");
    const script = writeAgent(
      dir,
      `
const fs = require("fs");
const rl = require("readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const m = JSON.parse(line);
  let body;
  if (m.method === "initialize") {
    body = { result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { delete: false } } } };
  } else if (m.method === "session/new") {
    body = { result: { sessionId: "s" } };
  } else {
    fs.writeFileSync(${JSON.stringify(marker)}, "sent");
    body = { error: { code: -32000, message: "Authentication required" } };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, ...body }) + "\\n");
});
`,
    );
    const check = await checkTool(tool(process.execPath, [script]), options(dir));
    expect(check.status).toBe("ready");
    expect(existsSync(marker)).toBe(false);
  });

  it("turns down a tool that only speaks a newer protocol", async () => {
    const dir = tempDir();
    const script = writeAgent(
      dir,
      `
require("readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  const result = m.method === "initialize" ? { protocolVersion: 2 } : { sessionId: "s" };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\\n");
});
`,
    );
    expect(await checkTool(tool(process.execPath, [script]), options(dir))).toMatchObject({ status: "failed", detail: "It needs a newer TokenShare." });
  });

  it("does not turn a failed session/delete into signedOut", async () => {
    const dir = tempDir();
    const marker = join(dir, "delete-sent");
    const script = writeAgent(
      dir,
      `
const fs = require("fs");
const rl = require("readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const m = JSON.parse(line);
  let body;
  if (m.method === "initialize") {
    body = { result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { delete: true } } } };
  } else if (m.method === "session/new") {
    body = { result: { sessionId: "s" } };
  } else {
    fs.writeFileSync(${JSON.stringify(marker)}, "sent");
    body = { error: { code: -32000, message: "Authentication required" } };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, ...body }) + "\\n");
});
`,
    );
    const check = await checkTool(tool(process.execPath, [script]), options(dir));
    expect(check.status).toBe("ready");
    expect(existsSync(marker)).toBe(true);
  });

  it("reports a non-auth -32000 error as failed with its message", async () => {
    const dir = tempDir();
    const marker = join(dir, "session-sent");
    const script = writeAgent(
      dir,
      `
const fs = require("fs");
const rl = require("readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method !== "initialize") fs.writeFileSync(${JSON.stringify(marker)}, "sent");
  const body = { error: { code: -32000, message: "Rate limit exceeded" } };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, ...body }) + "\\n");
});
`,
    );
    const check = await checkTool(tool(process.execPath, [script]), options(dir));
    expect(check.status).toBe("failed");
    expect(check.detail).toBe("Rate limit exceeded");
    expect(existsSync(marker)).toBe(false);
  });

  it("stops at initialize when it reports signed out", async () => {
    const dir = tempDir();
    const marker = join(dir, "session-sent");
    const script = writeAgent(
      dir,
      `
const fs = require("fs");
const rl = require("readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method !== "initialize") fs.writeFileSync(${JSON.stringify(marker)}, "sent");
  const body = { error: { code: -32000, message: "Authentication required" } };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, ...body }) + "\\n");
});
`,
    );
    const check = await checkTool(tool(process.execPath, [script]), options(dir));
    expect(check.status).toBe("signedOut");
    expect(existsSync(marker)).toBe(false);
  });

  it("ignores an authenticating status update during initialize", async () => {
    const dir = tempDir();
    const script = writeAgent(
      dir,
      `
const rl = require("readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") {
    const update = { jsonrpc: "2.0", method: "auth/status_update", params: { state: "authenticating" } };
    const hello = { jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } };
    process.stdout.write(JSON.stringify(update) + "\\n" + JSON.stringify(hello) + "\\n");
  } else {
    const session = { jsonrpc: "2.0", id: m.id, result: { sessionId: "s" } };
    process.stdout.write(JSON.stringify(session) + "\\n");
  }
});
`,
    );
    const check = await checkTool(tool(process.execPath, [script]), options(dir));
    expect(check.status).toBe("ready");
  });

  it("stops at initialize when an auth update says unauthenticated", async () => {
    const dir = tempDir();
    const marker = join(dir, "session-sent");
    const script = writeAgent(
      dir,
      `
const fs = require("fs");
const rl = require("readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method !== "initialize") fs.writeFileSync(${JSON.stringify(marker)}, "sent");
  const update = { jsonrpc: "2.0", method: "auth/status_update", params: { state: "unauthenticated" } };
  const hello = { jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } };
  process.stdout.write(JSON.stringify(update) + "\\n" + JSON.stringify(hello) + "\\n");
});
`,
    );
    const check = await checkTool(tool(process.execPath, [script]), options(dir));
    expect(check.status).toBe("signedOut");
    expect(existsSync(marker)).toBe(false);
  });

  it("fails when session/new returns no session id", async () => {
    const dir = tempDir();
    const script = writeAgent(dir, sessionAgent(`{ result: {} }`));
    const check = await checkTool(tool(process.execPath, [script]), options(dir));
    expect(check.status).toBe("failed");
    expect(check.detail).toBe("It answered without opening a session.");
  });

  it("is signed out when session/new asks for sign in", async () => {
    const dir = tempDir();
    const script = writeAgent(dir, sessionAgent(`{ error: { code: -32000, message: "Please sign in" } }`));
    const check = await checkTool(tool(process.execPath, [script]), options(dir));
    expect(check.status).toBe("signedOut");
  });

  it("times out when a tool never answers, and kills it", async () => {
    const dir = tempDir();
    const script = writeAgent(
      dir,
      `process.stdin.resume(); process.stdin.on("data", () => {}); setInterval(() => {}, 1000);`,
    );
    const started = Date.now();
    const check = await checkTool(tool(process.execPath, [script]), {
      ...options(dir),
      timeouts: { checkMs: 150, exitMs: 200, stderrMs: 100 },
    });
    expect(check.status).toBe("failed");
    expect(check.detail).toBe("It started but didn't answer in time.");
    expect(Date.now() - started).toBeLessThan(5000);
    expect(readdirSync(join(dir, "data", "checks"))).toEqual([]);
  });

  it("caps a runaway reply line", async () => {
    const dir = tempDir();
    const script = writeAgent(dir, `process.stdout.write("{" + "x".repeat(2 * 1024 * 1024));`);
    const check = await checkTool(tool(process.execPath, [script]), options(dir));
    expect(check.status).toBe("failed");
    expect(check.detail).toBe("It sent a reply that was too long.");
  });

  it("removes its temporary check folder", async () => {
    const dir = tempDir();
    const script = writeAgent(dir, "console.error('nope'); process.exit(1)");
    await checkTool(tool(process.execPath, [script]), options(dir));
    expect(readdirSync(join(dir, "data", "checks"))).toEqual([]);
  });
});
