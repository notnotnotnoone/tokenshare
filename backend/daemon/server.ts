// The daemon on 127.0.0.1: T3 Code reads quotas from it, the connector reaches friends through it,
// and the `tokenshare` command asks it to check and repair things.
import { promises as fs } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { WebSocketServer } from "ws";
import { z } from "zod";
import { buildT3QuotasPayload, type PoolAccount } from "../domain/quotas";
import { silentLog, type Log } from "../log";
import type { Network } from "../net/channel";
import { redact } from "../redact";
import type { Store } from "../store";
import type { BorrowedQuota, GrantTicket } from "../types";
import { errorText, safeEqual, withTimeout } from "../util";
import { MAX_ACP_LINE, type AcpHello } from "../wire";
import { KEY_HEADER, keyPath, localKey, onlyThisUser } from "./key";
import { relay } from "./relay";

const MAX_BODY = 64 * 1024;
const MAX_SESSIONS = 64;
const RETRY_MS = 5_000;

export interface SquadPick {
  ticket: GrantTicket;
  /** Proof of membership for the friend's computer. */
  squad: NonNullable<AcpHello["squad"]>;
}

/** Which member's share in which pool. */
export interface ShareAt {
  poolId: string;
  peerId: string;
  grantId: string;
}

export type QuotaPools = () => PoolAccount[] | Promise<PoolAccount[]>;

interface DaemonContextBase {
  store: Store;
  network: Network;
  /** TokenShare's version, told by /health. */
  version: string;
  log?: Log;
  /** Does what the `tokenshare` command asked. Failures are Errors a person can act on. */
  localCommand(command: string, args: Record<string, unknown>): Promise<unknown>;
  /**
   * A friend's share from a squad pool, leaving out grant ids that just failed. Null when no squad
   * has this pool; an error says why none of its shares can be used.
   */
  pickShare(poolId: string, skip: ReadonlySet<string>): Promise<SquadPick | { error: string } | null>;
  /** What a live session said is left of a squad share. */
  shareUsage(share: ShareAt, quota: BorrowedQuota): void;
  /** Runs once a session with a friend is over, to swap usage records. */
  afterSession(ticket: GrantTicket): Promise<unknown>;
  /** Defaults to the saved port. */
  port?: number;
  /** How long to wait before trying a busy port again. */
  retryMs?: number;
  /** Milliseconds, for exact tests. */
  now?: () => number;
}

export type DaemonContext = DaemonContextBase &
  (
    | { /** The squad pools /quotas lists after the borrowed tools. */ quotaPools: QuotaPools; quotas?: QuotaPools }
    | { quotas: QuotaPools; quotaPools?: QuotaPools }
  );

export interface Daemon {
  readonly port: number;
  /** Why the port can't be used, for as long as it can't. */
  portProblem(): string | null;
  close(): Promise<void>;
}

const localRequest = z.looseObject({ do: z.string().min(1).max(64) });

function reply(response: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
    "cache-control": "no-store",
  });
  response.end(text);
}

/** Null when the body is over the limit. It is still read, so that the refusal arrives. */
async function readBody(request: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    if ((size += (chunk as Buffer).length) <= MAX_BODY) chunks.push(chunk as Buffer);
  }
  return size > MAX_BODY ? null : Buffer.concat(chunks).toString("utf8");
}

export async function startDaemon(context: DaemonContext): Promise<Daemon> {
  const log = context.log ?? silentLog;
  const { dataDir } = context.store;
  // Made now, so the connector never finds it half written. A damaged one is only ever replaced here.
  await localKey(dataDir).catch(async (error) => {
    log.warn("Making a new local key", error);
    await fs.rm(keyPath(dataDir), { force: true });
    await localKey(dataDir);
  });
  await onlyThisUser(keyPath(dataDir)).catch((error) => log.warn("Couldn't restrict the local key", error));

  const wanted = context.port ?? context.store.state.daemonPort;
  let port = wanted;

  /** A browser sends Origin, and a site that renamed itself to reach us sends its own Host. */
  const fromThisComputer = (request: IncomingMessage) => {
    const host = request.headers.host?.toLowerCase();
    return request.headers.origin === undefined && (host === `127.0.0.1:${port}` || host === `localhost:${port}`);
  };

  const hasKey = async (request: IncomingMessage) => {
    const sent = request.headers[KEY_HEADER];
    if (typeof sent !== "string") return false;
    const ours = await localKey(dataDir).catch((error) => (log.warn("Couldn't read the local key", error), null));
    return !!ours && safeEqual(sent, ours);
  };

  async function local(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!(await hasKey(request))) return reply(response, 403, { error: "The local key is missing or wrong." });
    const body = await readBody(request);
    if (body === null) return reply(response, 413, { error: "That request is too large." });
    let asked: z.infer<typeof localRequest>;
    try {
      asked = localRequest.parse(JSON.parse(body));
    } catch {
      return reply(response, 400, { error: "TokenShare didn't understand that request." });
    }
    const { do: command, ...args } = asked;
    try {
      reply(response, 200, { ok: (await context.localCommand(command, args)) ?? null });
    } catch (error) {
      log.warn("A local request failed", error);
      reply(response, 400, { error: redact(errorText(error)) });
    }
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!fromThisComputer(request)) {
      return reply(response, 403, { error: "TokenShare only answers programs on this computer." });
    }
    const route = `${request.method} ${request.url?.split("?")[0]}`;
    if (route === "GET /health") {
      return reply(response, 200, { ok: true, nodeId: context.network.id, version: context.version });
    }
    if (route === "GET /quotas") {
      let pools: PoolAccount[] = [];
      try {
        pools = (await (context.quotaPools ?? context.quotas)?.()) ?? [];
      } catch (error) {
        log.warn("Couldn't work out the squad pools", error);
      }
      const grants = context.store.state.borrowedGrants.map((borrowed) => borrowed.quota);
      return reply(response, 200, buildT3QuotasPayload(grants, pools, context.now?.() ?? Date.now()));
    }
    if (route === "POST /local") return local(request, response);
    reply(response, 404, { error: "Not found" });
  }

  const server = createServer((request, response) => {
    void handle(request, response).catch((error) => {
      log.warn("A local request failed", error);
      if (!response.headersSent) reply(response, 500, { error: "TokenShare couldn't answer that." });
    });
  });

  const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_ACP_LINE, perMessageDeflate: false });
  const sessions = new Set<Promise<void>>();

  async function upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const refuse = (status: string) =>
      void socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    if (!fromThisComputer(request) || !(await hasKey(request))) return refuse("403 Forbidden");
    const id = /^\/ws\/acp\/([A-Za-z0-9_-]{1,64})$/.exec(request.url ?? "")?.[1];
    if (!id) return refuse("404 Not Found");
    if (sockets.clients.size >= MAX_SESSIONS) return refuse("503 Service Unavailable");
    sockets.handleUpgrade(request, socket, head, (ws) => {
      const session: Promise<void> = relay(ws, id, context)
        .catch((error) => {
          log.warn("A session with a friend failed", error);
          ws.close(1011);
        })
        .finally(() => sessions.delete(session));
      sessions.add(session);
    });
  }

  server.on("upgrade", (request, socket, head) => {
    socket.on("error", () => {});
    void upgrade(request, socket, head).catch((error) => {
      log.warn("Couldn't answer the connector", error);
      socket.destroy();
    });
  });

  let problem: string | null = null;
  let retry: NodeJS.Timeout | undefined;
  let closed = false;
  server.on("error", (error) => {
    if (server.listening) log.warn("The local daemon had a problem", error);
  });
  const listen = () =>
    new Promise<void>((done) => {
      const failed = (error: Error) => {
        server.removeListener("listening", listening);
        const why = `TokenShare can't use port ${wanted} on this computer (${error.message}).`;
        // Once, not every few seconds: the log is small and has more to say.
        if (why !== problem) log.warn(why);
        problem = why;
        if (!closed) retry = setTimeout(() => void listen(), context.retryMs ?? RETRY_MS);
        done();
      };
      const listening = () => {
        server.removeListener("error", failed);
        port = (server.address() as AddressInfo).port;
        problem = null;
        log.info(`TokenShare local daemon listening on http://127.0.0.1:${port}`);
        done();
      };
      server.once("error", failed);
      server.once("listening", listening);
      server.listen(wanted, "127.0.0.1");
    });
  await listen();

  return {
    get port() {
      return port;
    },
    portProblem: () => problem,
    async close() {
      closed = true;
      clearTimeout(retry);
      for (const ws of sockets.clients) ws.close(1001);
      await withTimeout(Promise.all(sessions), 3000, "Sessions took too long to end").catch(() => {});
      for (const ws of sockets.clients) ws.terminate();
      if (!server.listening) return;
      await new Promise<void>((done) => {
        server.close(() => done());
        server.closeAllConnections();
      });
    },
  };
}
