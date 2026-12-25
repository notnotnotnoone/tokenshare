import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { silentLog } from "../log";
import { receiveAs, type Channel, type Network } from "./channel";
import { peerIdOf, startIroh, verifySignature } from "./iroh";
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
