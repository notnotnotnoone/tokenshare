// A project that was never pushed anywhere, on a friend's tool over real iroh.
import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addFakeTool, createGrant, redeemCode } from "../support/scenario";
import { removeDriverBundle } from "../support/build";
import { World } from "../support/world";

describe("a project without a remote", () => {
  let world: World;

  beforeAll(async () => {
    world = await World.create();
  }, 150_000);

  afterAll(async () => {
    await world?.cleanup();
    await removeDriverBundle();
  }, 60_000);

  it("reaches the friend's tool, comes back, and only sends what changed the next time", async () => {
    const tool = await addFakeTool(world.a, { displayName: "Fake Agent" });
    const created = await createGrant(world.a, [tool.id], { borrowerName: "Bo", mode: "perFriendBudget", maxCostUsd: 5 });
    await redeemCode(world.b, created.ticketCode, true);
    await world.project.repo(["remote", "remove", "origin"]);
    await fs.writeFile(join(world.project.dir, "big.bin"), randomBytes(30 * 1024 * 1024));
    await world.project.write("app.txt", "never pushed\n");

    const { client } = await world.connectFromSettings(created.grants[0]!.id);
    try {
      await client.initialize();
      const thread = await client.newSession(world.project.dir);
      const first = await client.prompt(thread, "read app.txt\nwrite made.txt over there\ngit switch -c made\ngit add made.txt\ngit commit -m from-lender");
      expect(first.ok, first.error ?? JSON.stringify(first.response)).toBe(true);
      expect(first.text).toContain("never pushed");
      expect(first.text.match(/\*\*TokenShare:\*\*.*/g)).toEqual(["**TokenShare:** you're now on the branch made."]);
      expect(await world.project.read("made.txt")).toBe("over there\n");
      expect(await world.project.repo(["log", "--format=%s"])).toBe("from-lender\ninitial");

      await world.project.write("app.txt", "second\n");
      const second = await client.prompt(thread, "read app.txt\nread made.txt");
      expect(second.ok, second.error ?? JSON.stringify(second.response)).toBe(true);
      expect(second.text).toContain("second");
      expect(second.text).toContain("over there");
    } finally {
      await world.release(client);
    }
    const [cache] = await fs.readdir(join(world.a.home, "repos"));
    const packs = join(world.a.home, "repos", cache!, "objects");
    const sizes = await Promise.all((await fs.readdir(packs, { recursive: true })).map(async (name) => (await fs.stat(join(packs, name))).size));
    // The big file is there once, not once a turn.
    expect(sizes.reduce((sum, size) => sum + size, 0)).toBeLessThan(40 * 1024 * 1024);
    expect(await world.project.localShadowRefs()).toEqual([]);
  }, 150_000);
});
