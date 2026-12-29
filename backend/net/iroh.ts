// The network over iroh: direct connections between friends' computers, with a relay as fallback.
import { Endpoint, EndpointAddr, EndpointId, SecretKey, Signature, type BiStream, type Connection } from "@number0/iroh";
import type { Log } from "../log";
import { errorText, sleep, withTimeout } from "../util";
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

/** The public id of a saved 32-byte key, without opening any connection. */
export const peerIdOf = (secretKey: Uint8Array) => SecretKey.fromBytes(secretKey).public().toString();

class IrohChannel implements Channel {
  readonly peerId: string;
  #lines = new LineBuffer(0);
  #sending: Promise<void> = Promise.resolve();
  #ended = false;
  #closed = false;

  constructor(
    private conn: Connection,
    private stream: BiStream,
  ) {
    this.peerId = conn.remoteId().toString();
  }

  send(message: unknown): Promise<void> {
    const line = Buffer.from(JSON.stringify(message) + "\n");
    this.#sending = this.#sending.then(() => this.stream.send.writeAll(line));
    return this.#sending;
  }

  async receive(maxBytes: number): Promise<unknown> {
    this.#lines.maxBytes = maxBytes;
    for (;;) {
      const line = this.#lines.next();
      if (line !== undefined) return JSON.parse(line);
      if (this.#ended) return null;
      try {
        const chunk = await this.stream.recv.read(CHUNK);
        if (chunk.length === 0) this.#ended = true;
        else this.#lines.push(chunk);
      } catch (error) {
        // A connection closed on purpose ends the conversation; anything else is a failure.
        if (this.#closed || /ApplicationClosed|LocallyClosed/.test(String(error))) return null;
        throw error;
      }
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    try {
      await this.#sending;
      await this.stream.send.finish();
      // Closing straight away would drop what hasn't arrived yet.
      await Promise.race([this.stream.send.stopped(), this.conn.closed(), sleep(2000)]);
    } catch {
      // The other side has already gone.
    }
    this.#closed = true;
    this.conn.close(0n, Buffer.from("done"));
  }

  isRelayed(): boolean {
    return this.conn.paths().some((path) => path.isSelected && path.isRelay);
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
    const { conn, stream } = await withTimeout(
      (async () => {
        const conn = await (await next.accept()).connect();
        return { conn, stream: await conn.acceptBi() };
      })(),
      HANDSHAKE_MS,
      "A connection never got going",
    );
    const handler = handlers[Buffer.from(conn.alpn()).toString()];
    const channel = new IrohChannel(conn, stream);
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
      const opening = (async () => {
        const conn = await endpoint.connect(addr, Buffer.from(protocol));
        return new IrohChannel(conn, await conn.openBi());
      })();
      try {
        return await withTimeout(opening, timeoutMs, "Couldn't reach the other computer in time");
      } catch (error) {
        // A connection that arrives after we gave up must not stay open.
        opening.then((channel) => channel.close()).catch(() => {});
        throw error;
      }
    },
    listen(handlers) {
      const failed = new Map<string, number>();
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
          let from = "unknown";
          void next
            .remoteAddr()
            .then((addr) => (from = JSON.stringify(addr)))
            .catch(() => {})
            .then(() => answer(next, handlers))
            .catch((error) => {
              // Strangers and relays try over and over. Saying it once an hour is enough.
              const why = errorText(error);
              if (Date.now() - (failed.get(why) ?? -Infinity) < SAME_FAILURE_MS) return;
              if (failed.size >= MAX_INCOMING) failed.clear();
              failed.set(why, Date.now());
              log.warn(`A connection from a peer failed (from ${from})`, error);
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
