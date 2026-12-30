// The network over iroh: direct connections between friends' computers, with a relay as fallback.
import { Endpoint, EndpointAddr, EndpointId, SecretKey, Signature, type BiStream, type Connection } from "@number0/iroh";
import type { Log } from "../log";
import { errorText, withTimeout } from "../util";
import type { Channel, Network, PeerAddr } from "./channel";
import { LineBuffer } from "./lines";

const CHUNK = 64 * 1024;
const MAX_INCOMING = 48;
const HANDSHAKE_MS = 20_000;
const ONLINE_MS = 10_000;
const SAME_FAILURE_MS = 60 * 60_000;

/** Whether `peerId` signed `data`. False for anything malformed. */
export function verifySignature(peerId: string, data: Uint8Array, signatureHex: string): boolean {
  try {
    if (!/^[0-9a-f]{128}$/.test(signatureHex)) return false;
    EndpointId.fromString(peerId).verify(data, Signature.fromBytes(Buffer.from(signatureHex, "hex")));
    return true;
  } catch {
    return false;
  }
}

const CLOSE_STEP_MS = 2_000;

function raceTimeout(ms: number, ...promises: Promise<unknown>[]): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
  return Promise.race([...promises.map((p) => p.catch(() => {})), limit])
    .then(() => {})
    .finally(() => {
      if (timer) clearTimeout(timer);
    });
}

function closeQuietly(conn: { close(errorCode: bigint, reason: Uint8Array): void }, reason: string): void {
  try {
    conn.close(0n, Buffer.from(reason));
  } catch {
    // Already closed.
  }
}

/**
 * Opens a connection and its bi-stream under a single timeout. If the timeout fires before the
 * connection resolves or while opening the stream stalls/rejects, the connection is still closed.
 */
export async function openWithTimeout<
  C extends { close(errorCode: bigint, reason: Uint8Array): void },
  R,
>(
  timeoutMs: number,
  message: string,
  connect: () => Promise<C>,
  openStream: (conn: C) => Promise<R>,
): Promise<{ conn: C; stream: R }> {
  let timedOut = false;
  let conn: C | null = null;
  const opening = (async () => {
    const connected = await connect();
    if (timedOut) {
      closeQuietly(connected, "timeout");
      throw new Error(message);
    }
    conn = connected;
    const stream = await openStream(connected);
    if (timedOut) {
      closeQuietly(connected, "timeout");
      throw new Error(message);
    }
    return { conn: connected, stream };
  })();
  try {
    return await withTimeout(opening, timeoutMs, message);
  } catch (error) {
    timedOut = true;
    if (conn) closeQuietly(conn, "timeout");
    opening.then(({ conn: late }) => closeQuietly(late, "timeout")).catch(() => {});
    throw error;
  }
}

/** The public id of a saved 32-byte key, without opening any connection. */
export const peerIdOf = (secretKey: Uint8Array) => SecretKey.fromBytes(secretKey).public().toString();

export class IrohChannel implements Channel {
  readonly peerId: string;
  #lines = new LineBuffer(0);
  #sending: Promise<void> = Promise.resolve();
  #ended = false;
  #closed = false;
  #closing: Promise<void> | null = null;

  constructor(
    private conn: Connection,
    private stream: BiStream,
  ) {
    this.peerId = conn.remoteId().toString();
  }

  send(message: unknown): Promise<void> {
    if (this.#closing) return Promise.reject(new Error("Connection closed"));
    const line = Buffer.from(JSON.stringify(message) + "\n");
    const next = this.#sending.then(() => this.stream.send.writeAll(line));
    // One failed write must not permanently poison the queue for later calls/close.
    this.#sending = next.catch(() => {});
    return next;
  }

  async receive(maxBytes: number): Promise<unknown> {
    this.#lines.maxBytes = maxBytes;
    for (;;) {
      const line = this.#lines.next();
      if (line !== undefined) return JSON.parse(line);
      if (this.#ended || this.#closed || this.#closing) return null;
      try {
        const chunk = await this.stream.recv.read(CHUNK);
        if (chunk.length === 0) this.#ended = true;
        else this.#lines.push(chunk);
      } catch (error) {
        // A connection closed on purpose ends the conversation; anything else is a failure.
        if (this.#closed || this.#closing || /ApplicationClosed|LocallyClosed/.test(String(error))) return null;
        throw error;
      }
    }
  }

  close(): Promise<void> {
    return (this.#closing ??= (async () => {
      try {
        await raceTimeout(CLOSE_STEP_MS, this.#sending);
        await raceTimeout(CLOSE_STEP_MS, this.stream.send.finish());
        // Closing straight away would drop what hasn't arrived yet.
        await raceTimeout(CLOSE_STEP_MS, this.stream.send.stopped(), this.conn.closed());
      } catch {
        // The other side has already gone.
      }
      this.#closed = true;
      closeQuietly(this.conn, "done");
    })());
  }

  isRelayed(): boolean {
    try {
      return this.conn.paths().some((path) => path.isSelected && path.isRelay);
    } catch {
      return false;
    }
  }
}

export interface IrohOptions {
  /** 32 bytes, the same every run: codes point at it. */
  secretKey: Uint8Array;
  protocols: string[];
  log: Log;
}

export async function startIroh({ secretKey, protocols, log }: IrohOptions): Promise<Network> {
  const endpoint = await Endpoint.bind({ secretKey, alpns: protocols.map((p) => Buffer.from(p)) });
  // Waiting for the relay makes the first code carry an address. Offline, carry on without one.
  await withTimeout(endpoint.online(), ONLINE_MS, "No relay yet").catch((error) => log.warn("Starting offline", error));
  const key = SecretKey.fromBytes(secretKey);
  let incoming = 0;
  let closed = false;

  const answer = async (
    next: NonNullable<Awaited<ReturnType<Endpoint["acceptNext"]>>>,
    handlers: Record<string, (channel: Channel) => Promise<void>>,
  ) => {
    const { conn: active, stream } = await openWithTimeout(
      HANDSHAKE_MS,
      "A connection never got going",
      async () => (await next.accept()).connect(),
      (conn) => conn.acceptBi(),
    );
    const handler = handlers[Buffer.from(active.alpn()).toString()];
    const channel = new IrohChannel(active, stream);
    try {
      if (handler) await handler(channel);
    } finally {
      await channel.close();
    }
  };

  return {
    id: endpoint.id().toString(),
    addr(): PeerAddr {
      const addr = endpoint.addr();
      return { id: addr.id().toString(), relayUrl: addr.relayUrl(), directAddrs: addr.directAddresses().slice(0, 32) };
    },
    async connect(to, protocol, timeoutMs = HANDSHAKE_MS) {
      const addr = new EndpointAddr(EndpointId.fromString(to.id), to.relayUrl, to.directAddrs);
      const { conn, stream } = await openWithTimeout(
        timeoutMs,
        "Couldn't reach the other computer in time",
        () => endpoint.connect(addr, Buffer.from(protocol)),
        (connected) => connected.openBi(),
      );
      return new IrohChannel(conn, stream);
    },
    listen(handlers) {
      const failed = new Map<string, { at: number; suppressed: number }>();
      void (async () => {
        while (!closed) {
          const next = await endpoint.acceptNext();
          if (!next) return;
          if (incoming >= MAX_INCOMING) {
            void next.refuse().catch(() => {});
            continue;
          }
          incoming += 1;
          // Nobody has proved who they are until the handshake is over, so the address is all there is.
          // Do not delay the handshake waiting on remoteAddr().
          let from = "unknown";
          void next
            .remoteAddr()
            .then((addr) => (from = JSON.stringify(addr)))
            .catch(() => {});
          void answer(next, handlers)
            .catch((error) => {
              // Strangers and relays try over and over. Saying it once an hour (with count) is enough.
              const why = errorText(error);
              const now = Date.now();
              const prev = failed.get(why);
              if (prev && now - prev.at < SAME_FAILURE_MS) {
                prev.suppressed++;
                return;
              }
              const extra = prev?.suppressed ? ` (${prev.suppressed} more in the last hour)` : "";
              if (failed.size >= MAX_INCOMING) failed.clear();
              failed.set(why, { at: now, suppressed: 0 });
              log.warn(`A connection from a peer failed (from ${from})${extra}`, error);
            })
            .finally(() => (incoming -= 1));
        }
      })().catch((error) => closed || log.error("Stopped answering peers", error));
    },
    sign: (data) => Buffer.from(key.sign(data).toBytes()).toString("hex"),
    async close() {
      closed = true;
      await endpoint.close();
    },
  };
}
