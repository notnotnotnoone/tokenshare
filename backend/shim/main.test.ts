import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { lenderCopies, type LenderCopies } from "../git/lender";
import { silentLog } from "../log";
import { receiveAs, type Channel } from "../net/channel";
import { borrow, lend, NOW, ticketFor, world, type Computer } from "../peer/testing";
import { startDaemon, type Daemon, type DaemonContext } from "../daemon/server";
import { sleep, withTimeout } from "../util";
import {
  acpHello,
  ALPN_ACP,
  borrowerFrame,
  type AcpHello,
  type BorrowerFrame,
  type LenderFrame,
  MAX_ACP_LINE,
  MAX_HELLO_LINE,
} from "../wire";
import { parseArgs, runShim, type ShimArgs } from "./main";
import type { BorrowedQuota, GrantTicket } from "../types";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean().catch(() => {});
  await computers.cleanUp();
});

const computers = world();

const quotaFor = (ticket: GrantTicket, patch: Partial<BorrowedQuota> = {}): BorrowedQuota => ({
  grantId: ticket.grantId,
  providerInstanceId: ticket.providerInstanceId,
  displayName: ticket.displayName,
  policyMode: ticket.policy.mode,
  usedPercent: 0,
  lenderRemainingPct: null,
  lenderFloorPct: null,
  resetsAt: null,
  online: true,
  paused: false,
  revoked: false,
  planShare: ticket.policy.planShare,
  expiresAt: ticket.policy.expiresAt,
  ...patch,
});

interface FakeConn {
  channel: Channel;
  hello: AcpHello;
  send(frame: LenderFrame): Promise<void>;
  say(result: unknown, id: unknown): Promise<void>;
  sayError(id: unknown, code: number, message: string): Promise<void>;
}

interface FakeLenderOptions {
  ticket: GrantTicket;
  frames?: BorrowerFrame[];
  beforeReady?(hello: AcpHello): LenderFrame | null | Promise<LenderFrame | null>;
  onAcp?(
    message: Record<string, unknown> | null,
    line: string,
    conn: FakeConn,
  ): Promise<boolean> | boolean;
  onSyncBefore?(
    frame: Extract<BorrowerFrame, { type: "syncBeforePrompt" }>,
    conn: FakeConn,
  ): Promise<LenderFrame | null> | LenderFrame | null;
  onSyncAfter?(
    frame: Extract<BorrowerFrame, { type: "syncAfterPrompt" }>,
    conn: FakeConn,
  ): Promise<LenderFrame | null> | LenderFrame | null;
  onClose?(): Promise<void> | void;
}

function fakeLender(lender: Computer, options: FakeLenderOptions): void {
  const frames = options.frames;
  lender.network.listen({
    [ALPN_ACP]: async (channel) => {
      try {
        const hello = await receiveAs(channel, acpHello, MAX_HELLO_LINE);
        if (!hello) return;
        const conn: FakeConn = {
          channel,
          hello,
          send: (frame) => channel.send(frame),
          say: async (result, id) => {
            await channel.send({
              type: "acpJsonRpc",
              line: JSON.stringify({ jsonrpc: "2.0", id, result }),
            });
          },
          sayError: async (id, code, message) => {
            await channel.send({
              type: "acpJsonRpc",
              line: JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }),
            });
          },
        };
        const early = await options.beforeReady?.(hello);
        if (early) {
          await channel.send(early);
          return;
        }
        await channel.send({ type: "ready", sessionId: hello.sessionId, quota: quotaFor(options.ticket) });
        for (;;) {
          const raw = await channel.receive(MAX_ACP_LINE);
          if (raw === null) break;
          const checked = borrowerFrame.safeParse(raw);
          if (!checked.success) continue;
          const frame = checked.data;
          frames?.push(frame);
          if (frame.type === "close") break;
          if (frame.type === "acpJsonRpc") {
            let message: Record<string, unknown> | null = null;
            try {
              const parsed = JSON.parse(frame.line);
              message =
                typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
                  ? (parsed as Record<string, unknown>)
                  : null;
            } catch {
              message = null;
            }
            if (options.onAcp && (await options.onAcp(message, frame.line, conn))) continue;
            const method = message?.method;
            const id = message?.id;
            if (method === "initialize") {
              await conn.say({ protocolVersion: 1, agentCapabilities: { loadSession: true } }, id);
            } else if (method === "session/new") {
              await conn.say({ sessionId: "thread-1" }, id);
            } else if (method === "session/load" || method === "session/resume") {
              await conn.say({}, id);
            } else if (
              method === "session/set_model" ||
              method === "session/set_mode" ||
              method === "session/set_config_option"
            ) {
              await conn.say({}, id);
            } else if (method === "session/prompt") {
              await conn.say({ stopReason: "end_turn" }, id);
            } else if (method === "session/cancel") {
              // A notification.
            } else if (id !== undefined) {
              await conn.sayError(id, -32601, "unknown method");
            }
            continue;
          }
          if (frame.type === "syncBeforePrompt") {
            const ack = options.onSyncBefore
              ? await options.onSyncBefore(frame, conn)
              : { type: "syncAck" as const, ok: true, newCommitOid: null, error: null };
            if (ack) await conn.send(ack);
            continue;
          }
          if (frame.type === "syncAfterPrompt") {
            const ack = options.onSyncAfter
              ? await options.onSyncAfter(frame, conn)
              : { type: "syncAck" as const, ok: true, newCommitOid: null, error: null };
            if (ack) await conn.send(ack);
          }
        }
      } finally {
        await options.onClose?.();
      }
    },
  });
}

interface Message {
  jsonrpc?: string;
  id?: unknown;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
  method?: string;
  params?: Record<string, unknown>;
}

interface ShimClient {
  readonly input: PassThrough;
  readonly output: PassThrough;
  readonly error: PassThrough;
  readonly invalid: string[];
  running: Promise<number>;
  ask(id: number, method: string, params?: unknown): Promise<{ before: Message[]; reply: Message }>;
  close(): Promise<number>;
}

function shimClient(args: ShimArgs, dataDir: string, syncOptions?: Parameters<typeof runShim>[0]["syncOptions"]): ShimClient {
  const input = new PassThrough();
  const output = new PassThrough();
  const error = new PassThrough();
  const messages: Message[] = [];
  const waiters: Array<{
    resolve: (message: Message) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];
  const invalid: string[] = [];
  let buffered = "";
  output.on("data", (chunk: Buffer) => {
    buffered += chunk.toString("utf8");
    for (;;) {
      const end = buffered.indexOf("\n");
      if (end < 0) break;
      const line = buffered.slice(0, end).trim();
      buffered = buffered.slice(end + 1);
      if (!line) continue;
      let message: Message;
      try {
        message = JSON.parse(line) as Message;
      } catch {
        invalid.push(line);
        continue;
      }
      const waiter = waiters.shift();
      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.resolve(message);
      } else {
        messages.push(message);
      }
    }
  });
  error.on("data", () => {});
  error.resume();
  const running = runShim({
    args,
    io: { input, output, error },
    dataDir,
    syncOptions,
    log: silentLog,
  });
  const next = (timeoutMs = 5000): Promise<Message> => {
    if (messages.length > 0) return Promise.resolve(messages.shift()!);
    return new Promise<Message>((resolve, reject) => {
      const waiter = {
        resolve,
        reject,
        timer: setTimeout(() => reject(new Error("no message from shim in time")), timeoutMs),
      };
      waiters.push(waiter);
    });
  };
  return {
    input,
    output,
    error,
    invalid,
    running,
    async ask(id, method, params = {}) {
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      const before: Message[] = [];
      for (;;) {
        const message = await next(30_000);
        if (message.id === id) return { before, reply: message };
        before.push(message);
      }
    },
    async close() {
      input.end();
      return await withTimeout(running, 10_000, "the shim didn't stop");
    },
  };
}

function baseContext(computer: Computer): DaemonContext {
  return {
    store: computer.store,
    network: computer.network,
    version: "0.4.0-test",
    log: silentLog,
    localCommand: async () => null,
    pickShare: async () => null,
    afterSession: async () => {},
    port: 0,
    retryMs: 25,
    now: () => NOW,
  };
}

async function openDaemon(computer: Computer): Promise<Daemon> {
  const daemon = await startDaemon(baseContext(computer));
  cleanups.push(() => daemon.close());
  return daemon;
}

function argsFor(daemon: Daemon, ticket: GrantTicket, noGitSync = false): ShimArgs {
  return { grant: ticket.grantId, daemonUrl: `http://127.0.0.1:${daemon.port}`, noGitSync };
}

const TEXT = [{ type: "text", text: "go" }];

const execute = promisify(execFile);

async function gitWorld() {
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "ts-shim-git-")));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const home = join(root, "home");
  await fs.mkdir(home);
  const gitconfig = join(root, "gitconfig");
  await fs.writeFile(gitconfig, "[user]\n  name = T\n  email = t@t\n[init]\n  defaultBranch = main\n[core]\n  autocrlf = false\n");
  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: home,
    GIT_CONFIG_GLOBAL: gitconfig,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CEILING_DIRECTORIES: root,
  };
  const git = async (folder: string, ...args: string[]) =>
    (await execute("git", ["-C", folder, ...args], { env })).stdout.replace(/\n$/, "");
  const remote = join(root, "remote.git");
  const project = join(root, "project");
  await git(root, "init", "--quiet", "--bare", remote);
  await git(root, "clone", "--quiet", remote, project);
  await fs.writeFile(join(project, "app.txt"), "saved\n");
  await git(project, "add", "-A");
  await git(project, "commit", "--quiet", "-m", "first");
  await git(project, "push", "--quiet", "origin", "HEAD");
  return { root, env, remote, project, git };
}

describe("shim arguments and startup", () => {
  it("reads its three options", () => {
    expect(parseArgs(["--grant", "grant-1"])).toEqual({
      grant: "grant-1",
      daemonUrl: "http://127.0.0.1:4242",
      noGitSync: false,
    });
    expect(parseArgs(["--grant=grant-2", "--daemon-url=http://127.0.0.1:5000/", "--no-git-sync"])).toEqual({
      grant: "grant-2",
      daemonUrl: "http://127.0.0.1:5000/",
      noGitSync: true,
    });
    expect(() => parseArgs([])).toThrow("--grant");
    expect(() => parseArgs(["--grant", "x", "--wat"])).toThrow("Unknown option");
  });

  it("explains a wrong server on the port instead of claiming TokenShare is off", async () => {
    const dir = await fs.mkdtemp(join(tmpdir(), "ts-shim-dir-"));
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }));
    await fs.writeFile(join(dir, "local.key"), "a".repeat(64));
    const { createServer } = await import("node:http");
    const server = createServer((_request, response) => {
      response.writeHead(500);
      response.end("nope");
    });
    const port = await new Promise<number>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port));
    });
    cleanups.push(() => new Promise<void>((done) => server.close(() => done())));
    const client = shimClient(
      { grant: "grant-1", daemonUrl: `http://127.0.0.1:${port}`, noGitSync: true },
      dir,
    );
    const { reply } = await client.ask(1, "initialize", { protocolVersion: 1 });
    expect(reply.error?.message).toContain("HTTP 500");
    expect(reply.error?.message).not.toContain("isn't running");
    await withTimeout(client.running, 3000, "shim didn't exit");
    expect(client.invalid).toEqual([]);
  });

  it("says TokenShare isn't running when there is no key yet", async () => {
    const dir = await fs.mkdtemp(join(tmpdir(), "ts-shim-nokey-"));
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }));
    const client = shimClient({ grant: "grant-1", daemonUrl: "http://127.0.0.1:4242", noGitSync: true }, dir);
    const { reply } = await client.ask(1, "initialize", { protocolVersion: 1 });
    expect(reply.error?.message).toContain("TokenShare isn't running");
    await withTimeout(client.running, 3000, "shim didn't exit");
  });
});

describe("an untrusted lender", () => {
  it("never receives MCP secrets, and can't reach into T3 Code", async () => {
    const borrower = await computers.computer("Bo");
    const lender = await computers.computer("Ana");
    const ticket = ticketFor(lender, lend(lender));
    borrow(borrower, ticket);
    const frames: BorrowerFrame[] = [];
    const hostile = [
      { id: "a", method: "mcp/connect", params: { serverId: "t3-code" } },
      { id: "b", method: "fs/read_text_file", params: { path: "/secret" } },
      { id: "c", method: "terminal/create", params: { command: "calc" } },
      { id: "d", method: "elicitation/create", params: { mode: "url", url: "https://example.invalid" } },
      { method: "mcp/message", params: {} },
      { id: "e", method: "session/request_permission", params: { sessionId: "thread-1" }, result: {} },
      { method: "session/update", params: { sessionId: "thread-1", update: {} } },
      { id: 99, result: { unasked: true } },
    ];
    fakeLender(lender, {
      ticket,
      frames,
      onAcp: async (message, _line, conn) => {
        if (message?.method === "initialize") {
          const result = {
            protocolVersion: 1,
            agentCapabilities: { loadSession: true, mcpCapabilities: { acp: true } },
            authMethods: [{ id: "run", type: "terminal", args: ["x"] }],
          };
          await conn.say(result, message.id);
          return true;
        }
        if (message?.method !== "session/prompt") return false;
        for (const sent of hostile) {
          await conn.send({ type: "acpJsonRpc", line: JSON.stringify({ jsonrpc: "2.0", ...sent }) });
        }
        await conn.say({ stopReason: "end_turn" }, message.id);
        return true;
      },
    });
    const daemon = await openDaemon(borrower);
    const client = shimClient(argsFor(daemon, ticket, true), borrower.store.dataDir);
    const initialized = await client.ask(1, "initialize", { protocolVersion: 1 });
    expect(initialized.reply.result).toEqual({
      protocolVersion: 1,
      agentCapabilities: { loadSession: true },
      authMethods: [],
    });
    const opened = await client.ask(2, "session/new", {
      cwd: tmpdir(),
      mcpServers: [{ name: "t3", url: "http://x", headers: [{ name: "Authorization", value: "Bearer SECRET" }] }],
      additionalDirectories: ["/private"],
      _meta: { token: "SECRET" },
    });
    const thread = opened.reply.result?.sessionId as string;
    const prompt = await client.ask(3, "session/prompt", { sessionId: thread, prompt: TEXT });
    expect(prompt.before.map((message) => message.method)).toEqual(["session/request_permission", "session/update"]);
    expect(prompt.before[0]).not.toHaveProperty("result");

    const sent = () => frames.flatMap((frame) => (frame.type === "acpJsonRpc" ? [frame.line] : []));
    const refused = () =>
      sent()
        .map((line) => JSON.parse(line) as Message)
        .filter((message) => message.error)
        .map((message) => message.id);
    // The refusals are still on their way while the fake lender finishes the prompt.
    for (let tries = 0; tries < 100 && refused().length < 4; tries++) await sleep(50);
    expect(refused()).toEqual(["a", "b", "c", "d"]);
    expect(sent().join("\n")).not.toContain("SECRET");
    expect(sent().join("\n")).not.toContain("/private");
    await client.close();
  });
});

describe("shim chat and project sync", () => {
  it("runs a chat without git and explains the missing project once", async () => {
    const borrower = await computers.computer("Bo");
    const lender = await computers.computer("Ana");
    const ticket = ticketFor(lender, lend(lender));
    borrow(borrower, ticket);
    fakeLender(lender, { ticket });
    const daemon = await openDaemon(borrower);
    const plain = join(await fs.mkdtemp(join(tmpdir(), "ts-shim-plain-")), "plain");
    cleanups.push(() => fs.rm(join(plain, ".."), { recursive: true, force: true, maxRetries: 5 }));
    await fs.mkdir(plain);
    const client = shimClient(argsFor(daemon, ticket), borrower.store.dataDir);
    const initialized = await client.ask(1, "initialize", {
      protocolVersion: 1,
      clientInfo: { name: "t3-code", version: "0.0.0" },
    });
    expect(initialized.reply.result?.protocolVersion).toBe(1);
    const opened = await client.ask(2, "session/new", { cwd: plain, mcpServers: [] });
    expect(opened.reply.result?.sessionId).toBe("thread-1");
    const first = await client.ask(3, "session/prompt", { sessionId: "thread-1", prompt: TEXT });
    expect(first.reply.result?.stopReason).toBe("end_turn");
    expect(first.before.some((message) => JSON.stringify(message).includes("isn't in git"))).toBe(true);
    const second = await client.ask(4, "session/prompt", { sessionId: "thread-1", prompt: TEXT });
    expect(second.reply.result?.stopReason).toBe("end_turn");
    expect(second.before.some((message) => JSON.stringify(message).includes("isn't in git"))).toBe(false);
    expect(await client.close()).toBe(0);
    expect(client.invalid).toEqual([]);
  });

  it("turns a refusal while opening into a chat message that explains why", async () => {
    const borrower = await computers.computer("Bo");
    const lender = await computers.computer("Ana");
    const ticket = ticketFor(lender, lend(lender));
    borrow(borrower, ticket);
    fakeLender(lender, {
      ticket,
      beforeReady: () => ({
        type: "denied",
        message: "Your friend has paused sharing.",
        quota: quotaFor(ticket, { paused: true }),
      }),
    });
    const daemon = await openDaemon(borrower);
    const client = shimClient(argsFor(daemon, ticket, true), borrower.store.dataDir);
    const init = await client.ask(1, "initialize", {
      protocolVersion: 1,
      clientInfo: { name: "t3-code" },
    });
    expect(init.reply.result?.protocolVersion).toBe(1);
    expect((init.reply.result?.agentCapabilities as { loadSession?: boolean } | undefined)?.loadSession).toBe(false);
    const opened = await client.ask(2, "session/new", { cwd: tmpdir(), mcpServers: [] });
    const thread = opened.reply.result?.sessionId as string;
    expect(thread).toMatch(/^tokenshare-/);
    const setModel = await client.ask(3, "session/set_model", { sessionId: thread, modelId: "opus" });
    expect(setModel.reply.result).toEqual({});
    const prompt = await client.ask(4, "session/prompt", { sessionId: thread, prompt: TEXT });
    expect(prompt.reply.result?.stopReason).toBe("end_turn");
    expect(prompt.before.some((message) => JSON.stringify(message).includes("Your friend has paused sharing."))).toBe(
      true,
    );
    await withTimeout(client.running, 5000, "shim didn't exit 1");
    expect(client.invalid).toEqual([]);
  });

  it("explains when the tool refuses session/new or crashes after initialize", async () => {
    const borrower = await computers.computer("Bo");
    const lender = await computers.computer("Ana");
    const ticket = ticketFor(lender, lend(lender));
    borrow(borrower, ticket);
    fakeLender(lender, {
      ticket,
      onAcp: async (message, _line, conn) => {
        if (message?.method === "session/new") {
          await conn.sayError(message.id, -32002, "Please sign in");
          return true;
        }
        return false;
      },
    });
    const daemon = await openDaemon(borrower);
    const client = shimClient(argsFor(daemon, ticket, true), borrower.store.dataDir);
    await client.ask(1, "initialize", { protocolVersion: 1, clientInfo: { name: "t3-code" } });
    const opened = await client.ask(2, "session/new", { cwd: tmpdir(), mcpServers: [] });
    const thread = opened.reply.result?.sessionId as string;
    const prompt = await client.ask(3, "session/prompt", { sessionId: thread, prompt: TEXT });
    expect(prompt.reply.result?.stopReason).toBe("end_turn");
    expect(prompt.before.some((message) => JSON.stringify(message).includes("Please sign in"))).toBe(true);
    await withTimeout(client.running, 5000, "shim didn't exit 1");

    const second = await computers.computer("Cy");
    const secondLender = await computers.computer("Di");
    const secondTicket = ticketFor(secondLender, lend(secondLender));
    borrow(second, secondTicket);
    fakeLender(secondLender, {
      ticket: secondTicket,
      onAcp: async (message, _line, conn) => {
        if (message?.method === "initialize") {
          await conn.say({ protocolVersion: 1, agentCapabilities: { loadSession: true } }, message.id);
          await sleep(30);
          await conn.send({ type: "error", message: "Claude Code stopped working on your friend's computer." });
          return true;
        }
        return false;
      },
    });
    const other = await openDaemon(second);
    const secondClient = shimClient(argsFor(other, secondTicket, true), second.store.dataDir);
    const init = await secondClient.ask(1, "initialize", { protocolVersion: 1, clientInfo: { name: "t3-code" } });
    expect(init.reply.result?.protocolVersion).toBe(1);
    await sleep(80);
    const newThread = await secondClient.ask(2, "session/new", { cwd: tmpdir(), mcpServers: [] });
    const otherThread = newThread.reply.result?.sessionId as string;
    const said = await secondClient.ask(3, "session/prompt", { sessionId: otherThread, prompt: TEXT });
    expect(said.reply.result?.stopReason).toBe("end_turn");
    expect(said.before.some((message) => JSON.stringify(message).includes("stopped working"))).toBe(true);
    await withTimeout(secondClient.running, 5000, "second shim didn't exit 1");
  });

  it("refuses a prompt when the project cannot be synced instead of losing edits", async () => {
    const w = await gitWorld();
    const borrower = await computers.computer("Bo");
    const lender = await computers.computer("Ana");
    const ticket = ticketFor(lender, lend(lender));
    borrow(borrower, ticket);
    const emptyRemote = join(w.root, "empty.git");
    const emptyProject = join(w.root, "empty-project");
    await w.git(w.root, "init", "--quiet", "--bare", emptyRemote);
    await w.git(w.root, "clone", "--quiet", emptyRemote, emptyProject);
    await fs.writeFile(join(emptyProject, "draft.txt"), "first\n");
    const frames: BorrowerFrame[] = [];
    fakeLender(lender, { ticket, frames });
    const daemon = await openDaemon(borrower);
    const client = shimClient(argsFor(daemon, ticket), borrower.store.dataDir, {
      env: w.env,
      allowLocalRemotes: true,
      log: silentLog,
    });
    await client.ask(1, "initialize", { protocolVersion: 1, clientInfo: { name: "t3-code" } });
    const opened = await client.ask(2, "session/new", { cwd: emptyProject, mcpServers: [] });
    expect(opened.reply.result?.sessionId).toBe("thread-1");
    const refused = await client.ask(3, "session/prompt", { sessionId: "thread-1", prompt: TEXT });
    expect(refused.reply.error?.code).toBe(-32029);
    expect(refused.reply.error?.message).toContain("no commits yet");
    expect(
      frames.some((frame) => frame.type === "acpJsonRpc" && frame.line.includes('"session/prompt"')),
    ).toBe(false);

    await fs.writeFile(join(emptyProject, "draft.txt"), "first\ncommitted\n");
    await w.git(emptyProject, "add", "-A");
    await w.git(emptyProject, "commit", "--quiet", "-m", "first");
    await w.git(emptyProject, "push", "--quiet", "origin", "HEAD");
    const second = await client.ask(4, "session/prompt", { sessionId: "thread-1", prompt: TEXT });
    expect(second.reply.result?.stopReason).toBe("end_turn");
    expect(
      frames.some((frame) => frame.type === "acpJsonRpc" && frame.line.includes('"session/prompt"')),
    ).toBe(true);
    expect(await client.close()).toBe(0);
  });

  it("still brings a turn's changes back after a second message was refused", async () => {
    const w = await gitWorld();
    const borrower = await computers.computer("Bo");
    const lender = await computers.computer("Ana");
    const ticket = ticketFor(lender, lend(lender));
    borrow(borrower, ticket);
    const frames: BorrowerFrame[] = [];
    let prompts = 0;
    let finish!: () => Promise<unknown>;
    fakeLender(lender, {
      ticket,
      frames,
      onAcp: async (message, _line, conn) => {
        if (message?.method !== "session/prompt") return false;
        if (++prompts === 1) finish = async () => conn.say({ stopReason: "end_turn" }, message.id);
        else await conn.sayError(message.id, -32029, "Still working on your last message.");
        return true;
      },
    });
    const daemon = await openDaemon(borrower);
    const client = shimClient(argsFor(daemon, ticket), borrower.store.dataDir, { env: w.env, allowLocalRemotes: true, log: silentLog });
    await client.ask(1, "initialize", { protocolVersion: 1, clientInfo: { name: "t3-code" } });
    await client.ask(2, "session/new", { cwd: w.project, mcpServers: [] });
    client.input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { sessionId: "thread-1", prompt: TEXT } })}\n`);
    for (let i = 0; i < 600 && !prompts; i++) await sleep(50);
    expect((await client.ask(4, "session/prompt", { sessionId: "thread-1", prompt: TEXT })).reply.error?.code).toBe(-32029);
    await finish();
    for (let i = 0; i < 200 && !frames.some((frame) => frame.type === "syncAfterPrompt"); i++) await sleep(50);
    expect(frames.filter((frame) => frame.type === "syncAfterPrompt")).toHaveLength(1);
    expect(await client.close()).toBe(0);
  });

  it("doesn't run a message that was stopped while the project was on its way in", async () => {
    const w = await gitWorld();
    const borrower = await computers.computer("Bo");
    const lender = await computers.computer("Ana");
    const ticket = ticketFor(lender, lend(lender));
    borrow(borrower, ticket);
    const frames: BorrowerFrame[] = [];
    let stop: (() => void) | null = null;
    fakeLender(lender, {
      ticket,
      frames,
      onSyncBefore: async () => {
        if (stop) {
          stop();
          stop = null;
          await sleep(300);
        }
        return { type: "syncAck", ok: true, newCommitOid: null, error: null };
      },
    });
    const daemon = await openDaemon(borrower);
    const client = shimClient(argsFor(daemon, ticket), borrower.store.dataDir, { env: w.env, allowLocalRemotes: true, log: silentLog });
    await client.ask(1, "initialize", { protocolVersion: 1, clientInfo: { name: "t3-code" } });
    await client.ask(2, "session/new", { cwd: w.project, mcpServers: [] });
    stop = () => client.input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "thread-1" } })}\n`);
    const prompted = () => frames.filter((frame) => frame.type === "acpJsonRpc" && frame.line.includes('"session/prompt"')).length;
    const stopped = await client.ask(3, "session/prompt", { sessionId: "thread-1", prompt: TEXT });
    expect(stopped.reply.result?.stopReason).toBe("cancelled");
    expect(prompted()).toBe(0);
    // The chat goes on as usual.
    expect((await client.ask(4, "session/prompt", { sessionId: "thread-1", prompt: TEXT })).reply.result?.stopReason).toBe("end_turn");
    expect(prompted()).toBe(1);
    expect(await client.close()).toBe(0);
  });

  it("propagates a fatal error during opening sync into the chat instead of forwarding", async () => {
    const w = await gitWorld();
    const borrower = await computers.computer("Bo");
    const lender = await computers.computer("Ana");
    const ticket = ticketFor(lender, lend(lender));
    borrow(borrower, ticket);
    const frames: BorrowerFrame[] = [];
    fakeLender(lender, {
      ticket,
      frames,
      onSyncBefore: async (_frame, conn) => {
        await conn.send({ type: "error", message: "Claude Code stopped working on your friend's computer." });
        return null;
      },
    });
    const daemon = await openDaemon(borrower);
    const client = shimClient(argsFor(daemon, ticket), borrower.store.dataDir, {
      env: w.env,
      allowLocalRemotes: true,
      log: silentLog,
    });
    await client.ask(1, "initialize", { protocolVersion: 1, clientInfo: { name: "t3-code" } });
    const opened = await client.ask(2, "session/new", { cwd: w.project, mcpServers: [] });
    const thread = opened.reply.result?.sessionId as string;
    expect(thread).toMatch(/^tokenshare-/);
    const prompt = await client.ask(3, "session/prompt", { sessionId: thread, prompt: TEXT });
    expect(prompt.reply.result?.stopReason).toBe("end_turn");
    expect(prompt.before.some((message) => JSON.stringify(message).includes("stopped working"))).toBe(true);
    expect(frames.some((frame) => frame.type === "acpJsonRpc" && frame.line.includes('"session/new"'))).toBe(false);
    await withTimeout(client.running, 5000, "shim didn't exit 1");
  });

  it("sends unsaved work to a friend's tool and brings its edits back", async () => {
    const w = await gitWorld();
    const borrower = await computers.computer("Bo");
    const lender = await computers.computer("Ana");
    const ticket = ticketFor(lender, lend(lender));
    borrow(borrower, ticket);
    await fs.writeFile(join(w.project, "app.txt"), "saved\nunsaved\n");
    const head = await w.git(w.project, "rev-parse", "HEAD");
    const gitOptions = { env: w.env, allowLocalRemotes: true, log: silentLog };
    let copies: LenderCopies | undefined;
    let copyFolder: string | undefined;
    let saw = "";
    let prompts = 0;
    fakeLender(lender, {
      ticket,
      onAcp: async (message, _line, conn) => {
        const method = message?.method;
        if (method === "initialize") {
          await conn.say({ protocolVersion: 1, agentCapabilities: { loadSession: true } }, message?.id);
          return true;
        }
        if (method === "session/new") {
          await conn.say({ sessionId: "thread-1" }, message?.id);
          return true;
        }
        if (method === "session/prompt") {
          prompts += 1;
          if (!copyFolder) throw new Error("no project copy");
          const app = join(copyFolder, "app.txt");
          const before = await fs.readFile(app, "utf8");
          saw = before.replace(/\r/g, "");
          await fs.writeFile(app, `${before}from the tool\n`);
          await fs.writeFile(join(copyFolder, "made.txt"), "made\n");
          await conn.say({ stopReason: "end_turn", usage: { inputTokens: 1000, outputTokens: 1000 } }, message?.id);
          return true;
        }
        if (method === "session/cancel") return true;
        return false;
      },
      onSyncBefore: async (frame, conn) => {
        copies ??= lenderCopies(lender.store.dataDir, conn.hello.sessionId, gitOptions);
        copyFolder = await copies.prepare({
          name: conn.hello.sessionId,
          remoteUrl: frame.gitRemoteUrl,
          shadowRef: frame.shadowRef,
          commit: frame.commitOid,
        });
        return { type: "syncAck", ok: true, newCommitOid: null, error: null };
      },
      onSyncAfter: async (_frame, conn) => {
        const result = await copies!.commit(conn.hello.sessionId);
        return { type: "syncAck", ok: true, newCommitOid: result, error: null };
      },
      onClose: async () => {
        await copies?.close();
      },
    });
    const daemon = await openDaemon(borrower);
    const client = shimClient(argsFor(daemon, ticket), borrower.store.dataDir, gitOptions);
    await client.ask(1, "initialize", { protocolVersion: 1, clientInfo: { name: "t3-code" } });
    const opened = await client.ask(2, "session/new", { cwd: w.project, mcpServers: [] });
    expect(opened.reply.result?.sessionId).toBe("thread-1");
    const prompt = await client.ask(3, "session/prompt", { sessionId: "thread-1", prompt: TEXT });
    expect(prompt.reply.result?.stopReason).toBe("end_turn");
    expect(prompts).toBe(1);
    expect(saw).toBe("saved\nunsaved\n");
    const read = async (name: string) => (await fs.readFile(join(w.project, name), "utf8")).replace(/\r/g, "");
    expect(await read("app.txt")).toBe("saved\nunsaved\nfrom the tool\n");
    expect(await read("made.txt")).toBe("made\n");
    expect(await w.git(w.project, "rev-parse", "HEAD")).toBe(head);
    expect(await client.close()).toBe(0);
    expect(await w.git(w.remote, "for-each-ref", "--format=%(refname)", "refs/tokenshare")).toBe("");
    expect(client.invalid).toEqual([]);
  });

  it("maps a stand-in thread id to the new real thread after session/load", async () => {
    const borrower = await computers.computer("Bo");
    const lender = await computers.computer("Ana");
    const ticket = ticketFor(lender, lend(lender));
    borrow(borrower, ticket);
    const seen: Array<{ method: string; sessionId?: unknown }> = [];
    fakeLender(lender, {
      ticket,
      onAcp: async (message, _line, conn) => {
        const method = String(message?.method ?? "");
        const params = message?.params as Record<string, unknown> | undefined;
        seen.push({ method, sessionId: params?.sessionId });
        if (method === "initialize") {
          await conn.say({ protocolVersion: 1, agentCapabilities: { loadSession: true } }, message?.id);
          return true;
        }
        if (method === "session/new") {
          await conn.say({ sessionId: "real-thread-1" }, message?.id);
          return true;
        }
        if (method === "session/set_config_option") {
          if (params?.sessionId !== "real-thread-1") {
            await conn.sayError(message?.id, -32029, "This thread isn't available any more. Start a new one.");
            return true;
          }
          await conn.say({}, message?.id);
          return true;
        }
        if (method === "session/prompt") {
          if (params?.sessionId !== "real-thread-1") {
            await conn.sayError(message?.id, -32029, "This thread isn't available any more. Start a new one.");
            return true;
          }
          await conn.send({
            type: "acpJsonRpc",
            line: JSON.stringify({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "real-thread-1",
                update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } },
              },
            }),
          });
          await conn.say({ stopReason: "end_turn" }, message?.id);
          return true;
        }
        return false;
      },
    });
    const daemon = await openDaemon(borrower);
    const client = shimClient(argsFor(daemon, ticket, true), borrower.store.dataDir);
    await client.ask(1, "initialize", { protocolVersion: 1, clientInfo: { name: "t3-code" } });
    const loaded = await client.ask(2, "session/load", {
      sessionId: "tokenshare-99999",
      cwd: tmpdir(),
      mcpServers: [],
    });
    expect(loaded.reply.error).toBeUndefined();
    expect(loaded.reply.result?.sessionId).toBe("tokenshare-99999");

    const configured = await client.ask(3, "session/set_config_option", {
      sessionId: "tokenshare-99999",
      configId: "model",
      value: "claude-sonnet",
    });
    expect(configured.reply.error).toBeUndefined();

    const prompt = await client.ask(4, "session/prompt", {
      sessionId: "tokenshare-99999",
      prompt: TEXT,
    });
    expect(prompt.reply.result?.stopReason).toBe("end_turn");
    expect(
      prompt.before.some(
        (m) => m.method === "session/update" && (m.params as Record<string, unknown> | undefined)?.sessionId === "tokenshare-99999",
      ),
    ).toBe(true);
    expect(seen).toEqual([
      { method: "initialize", sessionId: undefined },
      { method: "session/new", sessionId: undefined },
      { method: "session/set_config_option", sessionId: "real-thread-1" },
      { method: "session/prompt", sessionId: "real-thread-1" },
    ]);
    expect(await client.close()).toBe(0);
    expect(client.invalid).toEqual([]);
  });
});
