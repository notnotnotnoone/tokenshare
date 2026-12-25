// What the rest of the backend knows about the network: peers, and channels of JSON messages.
import type { z } from "zod";

export interface PeerAddr {
  /** The peer's public key, as hex. */
  id: string;
  relayUrl: string | null;
  /** "ip:port" addresses that may reach it without the relay. */
  directAddrs: string[];
}

export interface Channel {
  /** Who is on the other side. The connection proves it, unlike anything a message says. */
  readonly peerId: string;
  send(message: unknown): Promise<void>;
  /** The next message as parsed JSON, or null once the other side has finished. */
  receive(maxBytes: number): Promise<unknown>;
  close(): Promise<void>;
  /** Whether the bytes currently go through a relay server rather than straight across. */
  isRelayed(): boolean;
}

export interface Network {
  /** This computer's public key, as hex. */
  readonly id: string;
  addr(): PeerAddr;
  connect(to: PeerAddr, protocol: string, timeoutMs?: number): Promise<Channel>;
  /**
   * Answers incoming channels, one handler per protocol. A channel is closed when its handler
   * returns. The side that connected must send first.
   */
  listen(handlers: Record<string, (channel: Channel) => Promise<void>>): void;
  /** Signs with this computer's key. Returns hex. */
  sign(data: Uint8Array): string;
  close(): Promise<void>;
}

/** The next message, checked against `schema`. Null once the other side has finished. */
export async function receiveAs<T extends z.ZodType>(
  channel: Channel,
  schema: T,
  maxBytes: number,
): Promise<z.infer<T> | null> {
  const message = await channel.receive(maxBytes);
  return message === null ? null : schema.parse(message);
}
