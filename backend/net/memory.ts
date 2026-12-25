// A network inside one process, for tests: real keys and signatures, no sockets.
import { SecretKey } from "@number0/iroh";
import { randomBytes } from "node:crypto";
import { LineBuffer } from "./lines";
import type { Channel, Network } from "./channel";

class Pipe {
  #queue: (string | null)[] = [];
  #waiting: ((line: string | null) => void)[] = [];
  #closed = false;

  push(line: string | null): void {
    if (this.#closed) return;
    if (line === null) this.#closed = true;
    const waiting = this.#waiting.shift();
    if (waiting) waiting(line);
    else this.#queue.push(line);
    if (line === null) for (const other of this.#waiting.splice(0)) other(null);
  }

  pull(): Promise<string | null> {
    if (this.#queue.length) return Promise.resolve(this.#queue.shift()!);
    if (this.#closed) return Promise.resolve(null);
    return new Promise((resolve) => this.#waiting.push(resolve));
  }
}

function channel(peerId: string, incoming: Pipe, outgoing: Pipe): Channel {
  const lines = new LineBuffer(0);
  return {
    peerId,
    async send(message) {
      outgoing.push(JSON.stringify(message) + "\n");
    },
    async receive(maxBytes) {
      lines.maxBytes = maxBytes;
      for (;;) {
        const line = lines.next();
        if (line !== undefined) return JSON.parse(line);
        const chunk = await incoming.pull();
        if (chunk === null) return null;
        lines.push(Buffer.from(chunk));
      }
    },
    async close() {
      outgoing.push(null);
      incoming.push(null);
    },
    isRelayed: () => false,
  };
}

/** Peers made by the same hub can reach each other. */
export function memoryHub() {
  const listeners = new Map<string, Record<string, (channel: Channel) => Promise<void>>>();
  return {
    peer(secretKey: Uint8Array = randomBytes(32)): Network {
      const key = SecretKey.fromBytes(secretKey);
      const id = key.public().toString();
      return {
        id,
        addr: () => ({ id, relayUrl: null, directAddrs: [] }),
        async connect(to, protocol) {
          const handler = listeners.get(to.id)?.[protocol];
          if (!handler) throw new Error("Couldn't reach the other computer in time");
          const there = new Pipe();
          const back = new Pipe();
          const theirs = channel(id, there, back);
          void handler(theirs)
            .catch(() => {})
            .finally(() => theirs.close());
          return channel(to.id, back, there);
        },
        listen: (handlers) => void listeners.set(id, handlers),
        sign: (data) => Buffer.from(key.sign(data).toBytes()).toString("hex"),
        async close() {
          listeners.delete(id);
        },
      };
    },
  };
}
