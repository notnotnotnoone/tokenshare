import { promises as fs } from "node:fs";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { silentLog } from "../log";
import { receiveAs } from "../net/channel";
import { memoryHub } from "../net/memory";
import {
  borrow,
  lend,
  NOW,
  ticketFor,
  world,
  type Computer,
} from "../peer/testing";
import { registerSecret } from "../redact";
import { Store } from "../store";
import type { BorrowedQuota, GrantTicket, PersistedState } from "../types";
import { nowIso, sleep, withTimeout } from "../util";
import {
  acpHello,
  ALPN_ACP,
  type BorrowerFrame,
  type LenderFrame,
  MAX_ACP_LINE,
  MAX_HELLO_LINE,
} from "../wire";
import { KEY_HEADER, keyPath, localKey } from "./key";
import { startDaemon, type Daemon, type DaemonContext, type SquadPick } from "./server";
import { localNodeId, whoAnswers, askApp } from "./client";
import { askFriend, repairT3, setBackground, t3Entries, testTool } from "./local";

const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) {
    await clean().catch(() => {});
  }
});

const worldComputers = world();
afterEach(async () => {
  await worldComputers.cleanUp();
});

const ticketQuota = (ticket: GrantTicket, overrides: Partial<BorrowedQuota> = {}): BorrowedQuota => ({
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
  ...overrides,
});

interface HttpAnswer {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

function http(
  port: number,
  method: string,
  path: string,
  options: { headers?: Record<string, string>; body?: string } = {},
): Promise<HttpAnswer> {
  return new Promise((resolve, reject) => {
    const asked = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method,
        path,
        headers: options.headers,
        agent: false,
        timeout: 5000,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    asked.on("error", reject);
    asked.on("timeout", () => asked.destroy(new Error("timed out")));
    asked.end(options.body);
  });
}

function dial(
  port: number,
  path: string,
  headers: Record<string, string> = {},
): Promise<{
  ws: WebSocket;
  next(ms?: number): Promise<unknown>;
  closed: Promise<{ code: number; reason: string }>;
  send(message: unknown): void;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, {
      headers,
      perMessageDeflate: false,
      maxPayload: MAX_ACP_LINE,
    });
    const frames: unknown[] = [];
    const waiting: Array<{ resolve: (value: unknown) => void; reject: (error: Error) => void }> = [];
    let end: { code: number; reason: string } | null = null;
    const closed = new Promise<{ code: number; reason: string }>((done) => {
      ws.on("close", (code, reason) => {
        end = { code, reason: reason.toString() };
        done(end);
        for (const waiter of waiting.splice(0)) waiter.reject(new Error(`closed (${code})`));
      });
    });
    const opened = new Promise<void>((done, failed) => {
      ws.once("open", () => done());
      ws.once("unexpected-response", (_req, res) => failed(new Error(`HTTP ${res.statusCode}`)));
      ws.once("error", (error) => failed(error));
    });
    ws.on("message", (data) => {
      const text = Buffer.isBuffer(data)
        ? data.toString("utf8")
        : Array.isArray(data)
          ? Buffer.concat(data).toString("utf8")
          : Buffer.from(data as ArrayBuffer).toString("utf8");
      let value: unknown;
      try {
        value = JSON.parse(text);
      } catch {
        value = text;
      }
      const waiter = waiting.shift();
      if (waiter) waiter.resolve(value);
      else frames.push(value);
    });
    opened.then(
      () =>
        resolve({
          ws,
          next: (ms = 4000) => {
            if (frames.length > 0) return Promise.resolve(frames.shift());
            if (end) return Promise.reject(new Error(`closed (${end.code})`));
            return new Promise((done, failed) => {
              const timer = setTimeout(() => {
                const at = waiting.findIndex((one) => one.resolve === resolveOne);
                if (at >= 0) waiting.splice(at, 1);
                failed(new Error("no frame in time"));
              }, ms);
              const resolveOne = (value: unknown) => {
                clearTimeout(timer);
                done(value);
              };
              waiting.push({ resolve: resolveOne, reject: (error) => { clearTimeout(timer); failed(error); } });
            });
          },
          closed,
          send: (message) => ws.send(JSON.stringify(message)),
        }),
      (error) => reject(error),
    );
  });
}

async function refusedStatus(port: number, path: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, {
      headers,
      perMessageDeflate: false,
      handshakeTimeout: 3000,
    });
    ws.once("unexpected-response", (_req, response) => {
      response.resume();
      ws.terminate();
      resolve(response.statusCode ?? 0);
    });
    ws.once("open", () => {
      ws.close();
      reject(new Error("connection was not refused"));
    });
    ws.once("error", (error) => reject(error));
  });
}

function baseContext(computer: Computer, extra: Partial<DaemonContext> = {}): DaemonContext {
  return {
    store: computer.store,
    network: computer.network,
    version: "0.4.0-test",
    log: silentLog,
    quotaPools: () => [],
    localCommand: async (command, args) => ({ command, args }),
    pickShare: async () => null,
    shareUsage: () => {},
    afterSession: async () => {},
    port: 0,
    retryMs: 25,
    now: () => NOW,
    ...extra,
  } as DaemonContext;
}

async function openDaemon(computer: Computer, extra: Partial<DaemonContext> = {}): Promise<Daemon> {
  const daemon = await startDaemon(baseContext(computer, extra));
  cleanups.push(() => daemon.close());
  return daemon;
}

describe("local daemon requests", () => {
  it("answers health and quotas only for programs on this computer", async () => {
    const borrower = await worldComputers.computer("Bo");
    const lender = await worldComputers.computer("Ana");
    const ticket = ticketFor(lender, lend(lender));
    borrow(borrower, ticket);
    const daemon = await openDaemon(borrower, {
      quotaPools: () => [
        { id: "squad-crew-claude-code", label: "Crew", usedPercent: 20, anyoneOnline: true, next: "Ana" },
      ],
    });
    const auth = await http(daemon.port, "GET", "/health");
    expect(auth.status).toBe(200);
    expect(JSON.parse(auth.body)).toEqual({ ok: true, nodeId: borrower.network.id, version: "0.4.0-test" });
    expect(auth.headers["cache-control"]).toBe("no-store");
    expect(JSON.parse((await http(daemon.port, "GET", "/health", { headers: { host: `localhost:${daemon.port}` } })).body).ok).toBe(
      true,
    );
    expect((await http(daemon.port, "GET", "/health", { headers: { origin: "https://evil.example" } })).status).toBe(403);
    expect((await http(daemon.port, "GET", "/health", { headers: { host: "evil.example" } })).status).toBe(403);
    expect((await http(daemon.port, "GET", "/health", { headers: { host: "127.0.0.1:1" } })).status).toBe(403);

    const quotas = await http(daemon.port, "GET", "/quotas");
    expect(quotas.status).toBe(200);
    expect(quotas.headers["cache-control"]).toBe("no-store");
    const payload = JSON.parse(quotas.body);
    expect(payload.version).toBe(1);
    expect(payload.accounts.map((account: { id: string }) => account.id)).toEqual([
      ticket.grantId,
      "squad-crew-claude-code",
    ]);
  });

  it("asks /local for the key and redacts failures", async () => {
    const borrower = await worldComputers.computer("Bo");
    const daemon = await openDaemon(borrower, {
      localCommand: async (command, args) => {
        if (command === "fail") throw new Error(`bad ${"z".repeat(32)}`);
        return { command, args };
      },
    });
    const key = await localKey(borrower.store.dataDir);
    registerSecret("z".repeat(32));
    const body = JSON.stringify({ do: "ping", answer: 42 });
    expect((await http(daemon.port, "POST", "/local", { body })).status).toBe(403);
    expect(
      (await http(daemon.port, "POST", "/local", { headers: { [KEY_HEADER]: "wrong" }, body })).status,
    ).toBe(403);
    expect(
      (
        await http(daemon.port, "POST", "/local", {
          headers: { [KEY_HEADER]: key, origin: "https://evil.example" },
          body,
        })
      ).status,
    ).toBe(403);
    const good = await http(daemon.port, "POST", "/local", { headers: { [KEY_HEADER]: key }, body });
    expect(good.status).toBe(200);
    expect(JSON.parse(good.body)).toEqual({ ok: { command: "ping", args: { answer: 42 } } });

    const damaged = await http(daemon.port, "POST", "/local", {
      headers: { [KEY_HEADER]: key },
      body: JSON.stringify({ do: "fail" }),
    });
    expect(damaged.status).toBe(400);
    expect(JSON.parse(damaged.body).error).toBe("bad [hidden]");

    const tooBig = await http(daemon.port, "POST", "/local", {
      headers: { [KEY_HEADER]: key },
      body: JSON.stringify({ do: "ping", text: "x".repeat(70_000) }),
    });
    expect(tooBig.status).toBe(413);
    expect(
      (await http(daemon.port, "POST", "/local", { headers: { [KEY_HEADER]: key }, body: "{" })).status,
    ).toBe(400);
    expect((await http(daemon.port, "POST", "/local", { headers: { [KEY_HEADER]: key }, body: '{"do":3}' })).status).toBe(
      400,
    );
  });

  it("keeps trying a busy port and logs the problem once", async () => {
    const folder = await fs.mkdtemp(join(tmpdir(), "tokenshare-daemon-"));
    cleanups.push(() => fs.rm(folder, { recursive: true, force: true, maxRetries: 5 }));
    const store = await Store.open(folder);
    const hub = memoryHub();
    const network = hub.peer();
    const holder = net.createServer((socket) => socket.destroy());
    const busy = await new Promise<number>((resolve, reject) => {
      holder.once("error", reject);
      holder.listen(0, "127.0.0.1", () => resolve((holder.address() as net.AddressInfo).port));
    });
    cleanups.push(() => new Promise<void>((done) => holder.close(() => done())));
    const warnings: string[] = [];
    const context: DaemonContext = {
      store,
      network,
      version: "test",
      log: { info: () => {}, warn: (message) => warnings.push(message), error: () => {} },
      quotaPools: () => [],
      localCommand: async () => null,
      pickShare: async () => null,
      shareUsage: () => {},
      afterSession: async () => null,
      port: busy,
      retryMs: 20,
    };
    const daemon = await startDaemon(context);
    cleanups.push(() => daemon.close());
    expect(daemon.portProblem()).toContain(`port ${busy}`);
    expect(warnings.length).toBe(1);
    await new Promise<void>((done) => holder.close(() => done()));
    let answered = false;
    for (let i = 0; i < 100 && !answered; i++) {
      await sleep(20);
      try {
        answered = (await http(daemon.port, "GET", "/health")).status === 200;
      } catch {
        // Still starting.
      }
    }
    expect(answered).toBe(true);
    expect(daemon.portProblem()).toBeNull();
  });
});

describe("connector websocket", () => {
  it("refuses requests without this computer's key or with browser headers", async () => {
    const borrower = await worldComputers.computer("Bo");
    const lender = await worldComputers.computer("Ana");
    const ticket = ticketFor(lender, lend(lender));
    borrow(borrower, ticket);
    const daemon = await openDaemon(borrower);
    const key = await localKey(borrower.store.dataDir);
    const path = `/ws/acp/${ticket.grantId}`;
    expect(await refusedStatus(daemon.port, path)).toBe(403);
    expect(await refusedStatus(daemon.port, path, { [KEY_HEADER]: "wrong" })).toBe(403);
    expect(await refusedStatus(daemon.port, path, { [KEY_HEADER]: key, origin: "https://evil.example" })).toBe(403);
    expect(await refusedStatus(daemon.port, path, { [KEY_HEADER]: key, host: "evil.example" })).toBe(403);
    expect(await refusedStatus(daemon.port, "/other", { [KEY_HEADER]: key })).toBe(404);
    expect(await refusedStatus(daemon.port, "/ws/acp/bad/path", { [KEY_HEADER]: key })).toBe(404);
  });

  it("relays a borrowed grant, masks the quota it records and tells the friend", async () => {
    const borrower = await worldComputers.computer("Bo");
    const lender = await worldComputers.computer("Ana");
    const grant = lend(lender, { maxCostUsd: 10 });
    const ticket = ticketFor(lender, grant);
    borrow(borrower, ticket);
    const fromFriend: LenderFrame[] = [];
    let hello: unknown;
    let friendClosed = false;
    const seenFrames: BorrowerFrame[] = [];
    lender.network.listen({
      [ALPN_ACP]: async (channel) => {
        try {
          hello = await receiveAs(channel, acpHello, MAX_HELLO_LINE);
          await channel.send({
            type: "ready",
            sessionId: "not-our-session",
            quota: ticketQuota(ticket, { grantId: "spoofed", providerInstanceId: "spoofed", usedPercent: 42 }),
          });
          for (;;) {
            const message = await channel.receive(MAX_ACP_LINE);
            if (message === null) break;
            const frame = message as BorrowerFrame;
            seenFrames.push(frame);
            if (frame.type === "acpJsonRpc") {
              const line = JSON.parse(frame.line);
              if (line.method === "initialize") {
                await channel.send({
                  type: "acpJsonRpc",
                  line: JSON.stringify({ jsonrpc: "2.0", id: line.id, result: { protocolVersion: 1 } }),
                });
              }
            }
          }
        } catch (error) {
          fromFriend.push({ type: "error", message: String(error) });
        } finally {
          friendClosed = true;
        }
      },
    });
    const after: GrantTicket[] = [];
    const daemon = await openDaemon(borrower, {
      afterSession: async (ended) => {
        after.push(ended);
      },
    });
    const key = await localKey(borrower.store.dataDir);
    const client = await dial(daemon.port, `/ws/acp/${ticket.grantId}`, { [KEY_HEADER]: key });
    const ready = (await client.next()) as { type: string; sessionId: string };
    expect(ready.type).toBe("ready");
    expect(ready.sessionId).toMatch(/^sess-[0-9a-f]{12}$/);
    expect(ready.sessionId).not.toBe("not-our-session");
    expect(hello).toMatchObject({
      grantId: ticket.grantId,
      secret: ticket.secret,
      sessionId: ready.sessionId,
      borrowerName: "Bo",
      squad: null,
    });
    expect(borrower.store.using()).toEqual([ticket.grantId]);
    const recorded = borrower.store.state.borrowedGrants[0]!.quota;
    expect(recorded).toMatchObject({
      grantId: ticket.grantId,
      providerInstanceId: ticket.providerInstanceId,
      displayName: ticket.displayName,
      usedPercent: 42,
    });
    expect(fromFriend).toEqual([]);

    client.send({
      type: "acpJsonRpc",
      line: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "initialize", params: {} }),
      subfolder: null,
    });
    const reply = await client.next();
    expect(reply).toMatchObject({ type: "acpJsonRpc", line: expect.stringContaining('"protocolVersion":1') });
    expect(seenFrames.some((frame) => frame.type === "acpJsonRpc")).toBe(true);
    client.ws.close(1000);
    await client.closed;
    await withTimeout(
      (async () => {
        for (let i = 0; i < 100 && (after.length === 0 || !friendClosed); i++) await sleep(10);
      })(),
      3000,
      "afterSession not called",
    );
    expect(after).toEqual([ticket]);
    expect(borrower.store.using()).toEqual([]);
  });

  it("explains a removed plan and an unreachable friend", async () => {
    const borrower = await worldComputers.computer("Bo");
    const offline = await worldComputers.computer("Offline");
    const ticket = ticketFor(offline, lend(offline));
    borrow(borrower, ticket);
    const daemon = await openDaemon(borrower);
    const key = await localKey(borrower.store.dataDir);

    const removed = await dial(daemon.port, "/ws/acp/grant-missing", { [KEY_HEADER]: key });
    expect(await removed.next()).toEqual({
      type: "error",
      message: "This plan was removed from TokenShare. Ask your friend for a new code.",
    });
    await removed.closed;

    const unreachable = await dial(daemon.port, `/ws/acp/${ticket.grantId}`, { [KEY_HEADER]: key });
    const error = (await unreachable.next()) as { type: string; message: string };
    expect(error.type).toBe("error");
    expect(error.message).toBe("Can't reach Offline's computer. Offline needs to have it on, with TokenShare running.");
    await unreachable.closed;
  });

  it("passes a denial through and records its quota", async () => {
    const borrower = await worldComputers.computer("Bo");
    const lender = await worldComputers.computer("Ana");
    const ticket = ticketFor(lender, lend(lender));
    borrow(borrower, ticket);
    lender.network.listen({
      [ALPN_ACP]: async (channel) => {
        await receiveAs(channel, acpHello, MAX_HELLO_LINE);
        await channel.send({
          type: "denied",
          message: "Your friend has paused sharing.",
          quota: ticketQuota(ticket, { paused: true, usedPercent: 70 }),
        });
        await channel.receive(MAX_ACP_LINE);
      },
    });
    const daemon = await openDaemon(borrower);
    const key = await localKey(borrower.store.dataDir);
    const client = await dial(daemon.port, `/ws/acp/${ticket.grantId}`, { [KEY_HEADER]: key });
    expect(await client.next()).toMatchObject({ type: "denied", message: "Your friend has paused sharing." });
    client.ws.close(1000);
    await client.closed;
    expect(borrower.store.state.borrowedGrants[0]!.quota).toMatchObject({
      paused: true,
      usedPercent: 70,
      grantId: ticket.grantId,
    });
  });

  it("ends with a clear error when either side sends nonsense", async () => {
    const borrower = await worldComputers.computer("Bo");
    const lender = await worldComputers.computer("Ana");
    const ticket = ticketFor(lender, lend(lender));
    borrow(borrower, ticket);
    let releaseLender!: () => void;
    const lenderDone = new Promise<void>((resolve) => (releaseLender = resolve));
    lender.network.listen({
      [ALPN_ACP]: async (channel) => {
        try {
          await receiveAs(channel, acpHello, MAX_HELLO_LINE);
          await channel.send({ type: "nonsense" } as unknown as LenderFrame);
          await channel.receive(MAX_ACP_LINE);
        } finally {
          releaseLender();
        }
      },
    });
    const daemon = await openDaemon(borrower);
    const key = await localKey(borrower.store.dataDir);
    const client = await dial(daemon.port, `/ws/acp/${ticket.grantId}`, { [KEY_HEADER]: key });
    expect(await client.next()).toEqual({
      type: "error",
      message: "Your friend's TokenShare gave an unexpected answer. Update both apps.",
    });
    await client.closed;
    await withTimeout(lenderDone, 2000, "lender not closed");

    const second = await worldComputers.computer("Cy");
    const friendGrant = lend(lender);
    const secondTicket = ticketFor(lender, friendGrant);
    borrow(second, secondTicket);
    lender.network.listen({
      [ALPN_ACP]: async (channel) => {
        try {
          await receiveAs(channel, acpHello, MAX_HELLO_LINE);
          await channel.send({ type: "ready", sessionId: "x", quota: ticketQuota(secondTicket) });
          await channel.receive(MAX_ACP_LINE);
        } catch {
          // Test closes it.
        }
      },
    });
    const otherDaemon = await openDaemon(second);
    const secondKey = await localKey(second.store.dataDir);
    const bad = await dial(otherDaemon.port, `/ws/acp/${secondTicket.grantId}`, { [KEY_HEADER]: secondKey });
    await bad.next();
    bad.send({ type: "not-a-frame" });
    expect(await bad.next()).toEqual({
      type: "error",
      message: "TokenShare didn't understand its connector. Restart T3 Code.",
    });
    await bad.closed;
  });

  it("tries the next share in a squad pool and sends usage to the squad", async () => {
    const borrower = await worldComputers.computer("Bo");
    const first = await worldComputers.computer("Ana");
    const second = await worldComputers.computer("Cy");
    const ticketOne = ticketFor(first, lend(first));
    const ticketTwo = ticketFor(second, lend(second));
    ticketOne.providerInstanceId = "ts-pool";
    ticketTwo.providerInstanceId = "ts-pool";
    const poolId = "squad-crew-claude-code";
    const squad = {
      squadId: "squad-crew",
      secret: "squadsecret",
      record: {
        name: "Cy",
        relayUrl: null,
        directAddrs: [],
        shares: [],
        left: false,
        updatedAt: nowIso(NOW),
        sig: "",
      },
    };
    first.network.listen({
      [ALPN_ACP]: async (channel) => {
        await receiveAs(channel, acpHello, MAX_HELLO_LINE);
        await channel.send({
          type: "denied",
          message: "Your friend has paused sharing.",
          quota: ticketQuota(ticketOne, { paused: true }),
        });
        await channel.receive(MAX_ACP_LINE);
      },
    });
    let secondHello: unknown;
    second.network.listen({
      [ALPN_ACP]: async (channel) => {
        secondHello = await receiveAs(channel, acpHello, MAX_HELLO_LINE);
        await channel.send({ type: "ready", sessionId: "changed", quota: ticketQuota(ticketTwo, { usedPercent: 15 }) });
        for (;;) {
          if ((await channel.receive(MAX_ACP_LINE)) === null) break;
        }
      },
    });
    const calls: Array<{ pool: string; skip: string[] }> = [];
    const usage: Array<{ poolId: string; peerId: string; grantId: string; used: number; owner: string }> = [];
    const after: GrantTicket[] = [];
    const daemon = await openDaemon(borrower, {
      pickShare: async (pool, skip) => {
        calls.push({ pool, skip: [...skip] });
        if (skip.size === 0) return { ticket: ticketOne, squad } as SquadPick;
        if (skip.has(ticketOne.grantId)) return { ticket: ticketTwo, squad } as SquadPick;
        return null;
      },
      shareUsage: (share, quota) => {
        usage.push({
          poolId: share.poolId,
          peerId: share.peerId,
          grantId: share.grantId,
          used: quota.usedPercent,
          owner: quota.grantId,
        });
      },
      afterSession: async (ticket) => {
        after.push(ticket);
      },
    });
    const key = await localKey(borrower.store.dataDir);
    const client = await dial(daemon.port, `/ws/acp/${poolId}`, { [KEY_HEADER]: key });
    const ready = (await client.next()) as { type: string; sessionId: string };
    expect(ready.type).toBe("ready");
    expect(ready.sessionId).toMatch(/^sess-/);
    expect(calls).toEqual([
      { pool: poolId, skip: [] },
      { pool: poolId, skip: [ticketOne.grantId] },
    ]);
    expect(secondHello).toMatchObject({ grantId: ticketTwo.grantId, squad });
    expect(usage).toEqual([
      { poolId, peerId: first.network.id, grantId: ticketOne.grantId, used: 0, owner: ticketOne.grantId },
      { poolId, peerId: second.network.id, grantId: ticketTwo.grantId, used: 15, owner: ticketTwo.grantId },
    ]);
    client.ws.close(1000);
    await client.closed;
    for (let i = 0; i < 100 && after.length === 0; i++) await sleep(10);
    expect(after).toEqual([ticketTwo]);
  });
});

describe("client and local helpers", () => {
  it("recognises this computer's daemon and asks it for local work", async () => {
    const borrower = await worldComputers.computer("Bo");
    const daemon = await openDaemon(borrower, {
      localCommand: async (command, args) => {
        if (command === "nope") throw new Error("Not doing that.");
        return { command, args };
      },
    });
    expect(await whoAnswers(daemon.port)).toMatchObject({
      kind: "tokenshare",
      version: "0.4.0-test",
      nodeId: borrower.network.id,
    });
    expect(await whoAnswers(daemon.port, 3000, borrower.network.id)).toMatchObject({ kind: "tokenshare" });
    expect(await whoAnswers(daemon.port, 3000, "another-node")).toEqual({ kind: "somethingElse" });
    expect(await whoAnswers(daemon.port + 1)).toMatchObject({ kind: "nothing" });
    await expect(localNodeId(borrower.store.dataDir)).resolves.toBeNull();
    await expect(localNodeId(borrower.store.dataDir)).resolves.toBeNull();
    expect(await askApp(borrower.store.dataDir, daemon.port, "ping", { n: 1 })).toEqual({
      command: "ping",
      args: { n: 1 },
    });
    await expect(askApp(borrower.store.dataDir, daemon.port, "nope")).rejects.toThrow("Not doing that.");
    await expect(askApp(borrower.store.dataDir, daemon.port + 1, "ping")).rejects.toThrow("stopped answering");
  });

  it("lists live borrowed tools and squad pools for T3 Code", () => {
    const borrower = {
      ...worldComputersBase(),
    };
    const state = borrower;
    const live = {
      ticket: {
        version: 1,
        grantId: "grant-live",
        providerInstanceId: "ts-live",
        displayName: "Ana's Claude",
        lenderName: "Ana",
        lenderNodeId: "ana",
        lenderRelayUrl: null,
        lenderDirectAddrs: [],
        secret: "secret",
        policy: { mode: "perFriendBudget" as const, maxCostUsd: 10, maxTokens: null, lenderMinRemainingPct: null, windowSecs: null, planShare: null, expiresAt: null },
      },
      quota: {
        grantId: "grant-live",
        providerInstanceId: "ts-live",
        displayName: "Ana's Claude",
        policyMode: "perFriendBudget" as const,
        usedPercent: 0,
        lenderRemainingPct: null,
        lenderFloorPct: null,
        resetsAt: null,
        online: true,
        paused: false,
        revoked: false,
        planShare: null,
        expiresAt: null,
      },
      t3Configured: false,
      addedAt: nowIso(NOW),
    };
    state.borrowedGrants.push(live);
    state.borrowedGrants.push({
      ...live,
      ticket: { ...live.ticket, grantId: "grant-revoked" },
      quota: { ...live.quota, grantId: "grant-revoked", revoked: true },
    });
    state.borrowedGrants.push({
      ...live,
      ticket: { ...live.ticket, grantId: "grant-expired" },
      quota: { ...live.quota, grantId: "grant-expired", expiresAt: nowIso(NOW - 1) },
    });
    state.squads.push({
      id: "squad-crew",
      name: "Crew",
      secret: "squadsecret",
      members: {
        ana: {
          name: "Ana",
          relayUrl: null,
          directAddrs: [],
          shares: [
            {
              grantId: "grant-shared",
              secret: "sharedsecret",
              tool: "Claude Code",
              planShare: { window: "weekly", percent: 10 },
              maxCostUsd: null,
              expiresAt: null,
              usedPercent: 0,
              ownerUsedPercent: 0,
              stopped: null,
              users: [],
              resetsAt: null,
            },
          ],
          left: false,
          updatedAt: nowIso(NOW),
          sig: "",
        },
      },
      t3Tools: ["OpenCode"],
      lastUsed: {},
    });
    const entries = t3Entries(state, "me", NOW);
    expect(entries).toEqual([
      { providerId: "ts-live", displayName: "Ana's Claude", grantId: "grant-live" },
      { providerId: "squad-crew-opencode", displayName: "OpenCode (Crew)", grantId: "squad-crew-opencode" },
      { providerId: "squad-crew-claude-code", displayName: "Claude Code (Crew)", grantId: "squad-crew-claude-code" },
    ]);
  });

  it("changes background settings without half applying them", async () => {
    const folder = await fs.mkdtemp(join(tmpdir(), "tokenshare-local-"));
    cleanups.push(() => fs.rm(folder, { recursive: true, force: true, maxRetries: 5 }));
    const store = await Store.open(folder);
    let autostartValue = false;
    await setBackground(store, { get: () => autostartValue, set: (on) => (autostartValue = on) }, true, true);
    expect([store.state.keepRunning, autostartValue]).toEqual([true, true]);
    await expect(
      setBackground(
        store,
        {
          get: () => autostartValue,
          set: () => {
            throw new Error("blocked by policy");
          },
        },
        false,
        true,
      ),
    ).rejects.toThrow("blocked by policy");
    expect([store.state.keepRunning, autostartValue]).toEqual([true, true]);
    await expect(setBackground(store, null, false, true)).rejects.toThrow("Open TokenShare first");
    expect(store.state.keepRunning).toBe(true);
  });

  it("asks one friend without picking or saving anything", async () => {
    const [ana, bo] = [await worldComputers.computer("Ana"), await worldComputers.computer("Bo")];
    expect(await askFriend(bo.network, null)).toMatchObject({
      quota: null,
      error: expect.stringContaining("removed"),
      connectedHere: false,
    });
    const quota = ticketQuota(ticketFor(ana, lend(ana)), { usedPercent: 12 });
    const answer = await askFriend(bo.network, { error: "Nobody is online." }, 10);
    expect(answer).toMatchObject({ quota: null, error: "Nobody is online.", connectedHere: false });
    expect(quota.usedPercent).toBe(12);
  });

  it("repairs T3 Code entries and remembers what was configured", async () => {
    const folder = await fs.mkdtemp(join(tmpdir(), "tokenshare-repair-"));
    cleanups.push(() => fs.rm(folder, { recursive: true, force: true, maxRetries: 5 }));
    const t3 = join(folder, "t3");
    const settings = join(t3, "userdata", "settings.json");
    await fs.mkdir(join(t3, "userdata"), { recursive: true });
    await fs.writeFile(settings, "{}");
    const shim = join(folder, "tokenshare-shim.cmd");
    await fs.writeFile(shim, "@echo off\n");
    const borrower = await worldComputers.computer("Bo");
    const lender = await worldComputers.computer("Ana");
    const ticket = ticketFor(lender, lend(lender));
    borrow(borrower, ticket);
    const changed = await repairT3(borrower.store, {
      settingsPath: settings,
      shimPath: shim,
      port: 4242,
      me: "Bo",
      now: NOW,
    });
    expect(changed).toEqual([ticket.providerInstanceId, "usageLimitSources"]);
    const saved = JSON.parse(await fs.readFile(settings, "utf8"));
    expect(saved.providerInstances[ticket.providerInstanceId].config.commandArgs).toEqual(["--grant", ticket.grantId]);
    expect(saved.usageLimitSources.tokenshare.url).toBe("http://127.0.0.1:4242/quotas");
    expect(borrower.store.state.borrowedGrants[0]!.t3Configured).toBe(true);
    expect(
      await repairT3(borrower.store, { settingsPath: settings, shimPath: shim, port: 4242, me: "Bo", now: NOW }),
    ).toEqual([]);
    await expect(
      repairT3(borrower.store, { settingsPath: settings, shimPath: shim, port: 4242, me: "Bo", now: NOW, grant: "nope" }),
    ).rejects.toThrow("There's no borrowed tool nope");
  });

  it("tests one tool and remembers the answer", async () => {
    const folder = await fs.mkdtemp(join(tmpdir(), "tokenshare-testtool-"));
    cleanups.push(() => fs.rm(folder, { recursive: true, force: true, maxRetries: 5 }));
    const store = await Store.open(folder);
    store.state.localProviders.push({
      id: "nothing",
      displayName: "Nothing",
      kind: "customAcp",
      commandPath: "definitely-not-installed-tokenshare-test",
      commandArgs: [],
      enabled: true,
    });
    const check = await testTool(store, "nothing", { home: folder, env: {}, platform: process.platform, now: () => NOW });
    expect(check.status).toBe("missing");
    expect(store.state.toolChecks.nothing).toEqual(check);
    await expect(testTool(store, "nope")).rejects.toThrow("There's no tool called nope.");
  });

  it("keeps the key file private and survives concurrent creation attempts", async () => {
    const folder = await fs.mkdtemp(join(tmpdir(), "tokenshare-key-"));
    cleanups.push(() => fs.rm(folder, { recursive: true, force: true, maxRetries: 5 }));
    const keys = await Promise.all([localKey(folder), localKey(folder), localKey(folder)]);
    expect(new Set(keys).size).toBe(1);
    expect(keys[0]).toMatch(/^[0-9a-f]{64}$/);
    expect((await fs.readFile(keyPath(folder), "utf8")).trim()).toBe(keys[0]);
    if (process.platform !== "win32") {
      expect((await fs.stat(keyPath(folder))).mode & 0o777).toBe(0o600);
    }
    await fs.writeFile(keyPath(folder), `${keys[0]}\r\n`);
    expect(await localKey(folder)).toBe(keys[0]);
    await fs.writeFile(keyPath(folder), "tiny");
    await expect(localKey(folder)).rejects.toThrow("damaged");
  });
});

function worldComputersBase(): PersistedState {
  return {
    schema: 2,
    displayName: "Bo",
    lendingEnabled: true,
    daemonPort: 4242,
    lenderRemainingPct: null,
    localProviders: [],
    issuedGrants: [],
    borrowedGrants: [] as Array<{
      ticket: GrantTicket;
      quota: BorrowedQuota;
      t3Configured: boolean;
      addedAt: string;
    }>,
    ledger: { records: {} },
    toolChecks: {},
    sharedThreads: {},
    keepRunning: false,
    squads: [] as Array<{
      id: string;
      name: string;
      secret: string;
      members: Record<string, never>;
      t3Tools: string[];
      lastUsed: Record<string, string>;
    }>,
  };
}
