import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BorrowerFrame } from "../wire";
import { DirectLink } from "./link";

const folders: string[] = [];
afterEach(async () => {
  for (const folder of folders.splice(0)) await fs.rm(folder, { recursive: true, force: true });
});

async function fileOf(bytes: Buffer) {
  const folder = await fs.mkdtemp(join(tmpdir(), "ts-link-"));
  folders.push(folder);
  await fs.writeFile(join(folder, "a"), bytes);
  return join(folder, "a");
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

describe("sending a project straight there", () => {
  it("never has more on its way than the other side has taken in", async () => {
    const got: Buffer[] = [];
    const link: DirectLink = new DirectLink(async (frame: BorrowerFrame) => {
      if (frame.type === "projectAsk") link.handle({ type: "projectHave", id: frame.id, oids: ["1".repeat(40)] });
      if (frame.type === "pack") got.push(Buffer.from(frame.data, "base64"));
    });
    const bytes = randomBytes(12 * 1024 * 1024);
    expect(await link.ask("a".repeat(32), false)).toEqual(["1".repeat(40)]);
    let done = false;
    const sending = link.send(await fileOf(bytes), bytes.length).then(() => (done = true));
    await settle();
    const size = () => got.reduce((sum, one) => sum + one.length, 0);
    expect(size()).toBeLessThanOrEqual(8 * 1024 * 1024);
    // An answer to an earlier exchange counts for nothing.
    link.handle({ type: "packAck", id: 99, got: bytes.length });
    await settle();
    expect(size()).toBeLessThanOrEqual(8 * 1024 * 1024);
    link.handle({ type: "packAck", id: 1, got: size() });
    await settle();
    expect(size()).toBe(bytes.length);
    expect(done).toBe(false);
    link.handle({ type: "packDone", id: 1, error: null });
    await sending;
    expect(Buffer.concat(got).equals(bytes)).toBe(true);
  });

  it("stops when the other side refuses or the session ends", async () => {
    const link: DirectLink = new DirectLink(async (frame) => {
      if (frame.type === "projectAsk") link.handle({ type: "projectHave", id: frame.id, oids: [] });
      if (frame.type === "pack") link.handle({ type: "packDone", id: frame.id, error: "no room" });
    });
    await link.ask("a".repeat(32), false);
    const file = await fileOf(randomBytes(2_000_000));
    await expect(link.send(file, 2_000_000)).rejects.toThrow("no room");

    const quiet = new DirectLink(async () => {});
    const asking = quiet.ask("a".repeat(32), false);
    await quiet.close();
    await expect(asking).rejects.toThrow("ended");
    await expect(quiet.ask("a".repeat(32), false)).rejects.toThrow("ended");
  });

  it("puts what comes back together, once, and refuses more than was announced", async () => {
    const link = new DirectLink(async () => {});
    link.handle({ type: "pack", total: 6, data: Buffer.from("abc").toString("base64") });
    link.handle({ type: "pack", total: 6, data: Buffer.from("def").toString("base64") });
    const file = (await link.arrived())!;
    expect(await fs.readFile(file.path, "utf8")).toBe("abcdef");
    await file.remove();
    expect(await link.arrived()).toBeNull();
    link.handle({ type: "pack", total: 2, data: Buffer.from("abc").toString("base64") });
    await expect(link.arrived()).rejects.toThrow("damaged");
    await link.close();
  });

  it("rejects and clears a pending ask wait when sending projectAsk fails", async () => {
    let calls = 0;
    const link = new DirectLink(async (frame) => {
      calls += 1;
      if (calls === 1) throw new Error("socket closed");
      if (frame.type === "projectAsk") link.handle({ type: "projectHave", id: frame.id, oids: ["2".repeat(40)] });
    });
    await expect(link.ask("a".repeat(32), false)).rejects.toThrow("socket closed");
    expect(await link.ask("a".repeat(32), false)).toEqual(["2".repeat(40)]);
    await link.close();
  });

  it("clears the ask timeout timer when sending projectAsk fails", async () => {
    const clearSpy = vi.spyOn(globalThis, "clearTimeout");
    const link = new DirectLink(async () => {
      throw new Error("socket closed");
    });
    await expect(link.ask("a".repeat(32), false)).rejects.toThrow("socket closed");
    expect(clearSpy).toHaveBeenCalled();
    clearSpy.mockRestore();
    await link.close();
  });
});
