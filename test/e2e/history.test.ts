// What the lender can look back on after friends used their plan, across two real copies and restarts.
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TurnPage } from "../../src/types";
import { removeDriverBundle } from "../support/build";
import { addFakeTool, createGrant, redeemCode } from "../support/scenario";
import { waitFor } from "../support/wait";
import { World } from "../support/world";

describe("looking back", () => {
  let world: World;

  beforeAll(async () => {
    world = await World.create();
  }, 150_000);

  afterAll(async () => {
    await world?.cleanup();
    await removeDriverBundle();
  }, 60_000);

  const turns = (wasted = false) => world.a.invoke<TurnPage>("get_turns", { who: null, providerId: null, from: null, to: null, wasted, skip: 0, limit: 50 });

  it("keeps every turn, says why some were wasted, and still knows after a restart or a crash", async () => {
    const tool = await addFakeTool(world.a, { displayName: "Fake Agent" });
    const { ticketCode, grants } = await createGrant(world.a, [tool.id], { borrowerName: "Bo", mode: "perFriendBudget", maxCostUsd: 5 });
    await redeemCode(world.b, ticketCode, true);

    const open = async () => {
      const { client } = await world.connectFromSettings(grants[0]!.id);
      await client.initialize();
      return { client, thread: await client.newSession(world.project.dir) };
    };
    const first = await open();
    const secret = "do-not-write-this-down";
    expect((await first.client.prompt(first.thread, `write ${secret}.txt ${secret}`)).ok).toBe(true);
    expect((await first.client.prompt(first.thread, "fail Usage limit reached")).ok).toBe(false);
    first.client.prompt(first.thread, "hang").catch(() => {});
    await waitFor("the running turn", async () => (await turns()).turns.some((turn) => turn.end === "running" && turn.usd > 0), 20_000);
    await world.release(first.client);
    await waitFor("the turn to end", async () => (await turns()).turns.every((turn) => turn.end !== "running"), 30_000);

    const page = await turns();
    expect(page.turns.map((turn) => [turn.end, turn.why])).toEqual([[expect.stringMatching(/stopped|failed/), expect.stringMatching(/chatClosed|connection/)], ["failed", "planEmpty"], ["done", null]]);
    expect(page.turns[2]).toMatchObject({ name: "Bo", project: "remote", tool: "Fake Agent", usd: 0.25, tokens: 1500 });
    expect(page.wasted).toMatchObject({ turns: 2, usd: expect.closeTo(0.4) });

    // A turn that was cut off because the lender closed TokenShare says so, not that the friend left.
    const second = await open();
    second.client.prompt(second.thread, "hang").catch(() => {});
    await waitFor("the running turn", async () => (await turns()).turns.some((turn) => turn.end === "running"), 20_000);
    await world.a.restart();
    const after = await turns();
    expect(after.turns).toHaveLength(4);
    expect(after.turns[0]).toMatchObject({ end: "failed", why: "appClosed" });
    expect(after.turns.slice(1)).toEqual(page.turns);
    await second.client.close().catch(() => {});

    const dir = join(world.a.home, "history");
    const saved = (await Promise.all((await fs.readdir(dir)).map((name) => fs.readFile(join(dir, name), "utf8")))).join("");
    expect(saved).toContain("appClosed");
    expect(saved).not.toContain(secret);
  }, 150_000);
});
