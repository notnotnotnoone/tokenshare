import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { silentLog } from "../log";
import { receiveAs, type Channel, type Network } from "./channel";
import { IrohChannel, openWithTimeout, peerIdOf, startIroh, verifySignature } from "./iroh";
import { LineBuffer } from "./lines";
import { memoryHub } from "./memory";
import { z } from "zod";

describe("LineBuffer", () => {
  it("joins split lines and refuses endless ones", () => {
    const lines = new LineBuffer(8);
    lines.push(Buffer.from("ab"));
    lines.push(Buffer.from("c\r\nd\n\ne"));
    expect([lines.next(), lines.next(), lines.next()]).toEqual(["abc", "d", undefined]);
    expect(() => lines.push(Buffer.from("123456789"))).toThrow("too long");
  });

  it("refuses a queued line that exceeds a lowered maxBytes", () => {
    const lines = new LineBuffer(100);
    lines.push(Buffer.from("1234567890\nok\n"));
    lines.maxBytes = 4;
    expect(() => lines.next()).toThrow("too long");
  });
});

async function echo(a: Network, b: Network) {
  const seen: string[] = [];
  b.listen({
    "tokenshare/test/1": async (channel: Channel) => {
      seen.push(channel.peerId);
      for (;;) {
        const message = await receiveAs(channel, z.object({ n: z.number() }), 1 << 20);
        if (!message) return;
        await channel.send({ n: message.n + 1 });
      }
    },
  });
  const channel = await a.connect(b.addr(), "tokenshare/test/1");
  await channel.send({ n: 1 });
  await channel.send({ n: 41 });
  expect(await channel.receive(100)).toEqual({ n: 2 });
  expect(await channel.receive(100)).toEqual({ n: 42 });
  expect(channel.peerId).toBe(b.id);
  await channel.close();
  expect(seen).toEqual([a.id]);
  const signature = a.sign(Buffer.from("hello"));
  expect(verifySignature(a.id, Buffer.from("hello"), signature)).toBe(true);
  expect(verifySignature(b.id, Buffer.from("hello"), signature)).toBe(false);
  expect(verifySignature(a.id, Buffer.from("hellO"), signature)).toBe(false);
}

describe("networks", () => {
  it("connect within one process", async () => {
    const hub = memoryHub();
    await echo(hub.peer(), hub.peer());
  });

  it("connect over iroh and keep their identity", async () => {
    const keys = [randomBytes(32), randomBytes(32)];
    const [a, b] = await Promise.all(
      keys.map((secretKey) => startIroh({ secretKey, protocols: ["tokenshare/test/1"], log: silentLog })),
    );
    try {
      expect(a.id).toBe(peerIdOf(keys[0]));
      await echo(a, b);
    } finally {
      await Promise.all([a.close(), b.close()]);
    }
  });
});

describe("iroh connection lifecycle", () => {
  it("closes a late connection even if opening the stream hangs after timeout", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const close = vi.fn();
    let resolveConnect!: (c: { close: typeof close }) => void;
    const connect = () =>
      new Promise<{ close: typeof close }>((resolve) => {
        resolveConnect = resolve;
      });
    const openStream = () => new Promise<never>(() => {});

    const pending = openWithTimeout(50, "timed out", connect, openStream);
    const assertion = expect(pending).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(50);
    await assertion;

    resolveConnect({ close });
    await Promise.resolve();
    await Promise.resolve();
    expect(close).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it("bounds close() when finish() hangs, rejects send() once closing, and returns null from receive()", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const close = vi.fn(() => {
      throw new Error("already closed");
    });
    let rejectFinish!: (e: Error) => void;
    const conn = {
      remoteId: () => ({ toString: () => "peer-1" }),
      closed: () => new Promise<never>(() => {}),
      close,
      paths: () => {
        throw new Error("closed");
      },
    };
    const stream = {
      send: {
        writeAll: async () => {},
        finish: () =>
          new Promise<void>((_, reject) => {
            rejectFinish = reject;
          }),
        stopped: () => new Promise<never>(() => {}),
      },
      recv: {
        read: () => new Promise<never>(() => {}),
      },
    };
    const channel = new IrohChannel(conn as never, stream as never);
    const closing = channel.close();
    await expect(channel.send({ hi: 1 })).rejects.toThrow("Connection closed");
    await expect(channel.receive(1024)).resolves.toBeNull();
    expect(channel.isRelayed()).toBe(false);

    await vi.advanceTimersByTimeAsync(4_000);
    await closing;
    // A late rejection from finish() after timeout must not become an unhandled rejection.
    rejectFinish(new Error("late failure"));
    await Promise.resolve();
    expect(close).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });
});
