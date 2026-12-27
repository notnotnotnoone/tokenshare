// The "Squad" entry between three real copies: Bo's chats go to Ana or Cy, move on when they can't, and stay put once started.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ChatSummary } from "../../src/types";
import type { AcpClient } from "../support/acp";
import { readT3Settings } from "../support/acp";
import { removeDriverBundle } from "../support/build";
import type { Copy } from "../support/copy";
import { addFakeTool } from "../support/scenario";
import { waitFor } from "../support/wait";
import { World } from "../support/world";

describe("the Squad entry in T3 Code", () => {
  let world: World;
  let ana: Copy;
  let bo: Copy;
  let cy: Copy;
  let squadId: string;
  let entry: string;
  /** A chat Ana has, to come back to. */
  let anas: string;
  const tools = new Map<Copy, string>();

  /** Gives Bo this many dollars of the lender's tool. The first yes covers later ones. */
  async function lend(lender: Copy, usd: number, shareChats: boolean | null) {
    const { nodeId: to } = await bo.dashboard();
    const before = (await bo.dashboard()).borrowedGrants.length;
    const limits = { mode: "perFriendBudget", planShare: null, maxCostUsd: usd, maxTokens: null, lenderMinRemainingPct: null, windowSecs: null, ends: { kind: "never" } };
    await lender.invoke("share_with", { input: { squadId, to, localProviderIds: [tools.get(lender)], ...limits } });
    await waitFor("the share to arrive", async () => {
      const { offers, borrowedGrants } = await bo.dashboard();
      if (offers[0]) await bo.invoke("answer_offer", { offerId: offers[0].id, accept: true, shareChats });
      else if (borrowedGrants.length === before) await lender.invoke("sync_all_peers");
      return borrowedGrants.length > before;
    }, 45_000);
  }

  beforeAll(async () => {
    world = await World.create({ cName: "Cy" });
    ({ a: ana, b: bo } = world);
    cy = world.c!;
    for (const lender of [ana, cy]) tools.set(lender, (await addFakeTool(lender, { displayName: "Flat Agent" })).id);
    squadId = (await bo.invoke<{ id: string }>("create_squad", { name: "" })).id;
    const code = await bo.invoke<string>("get_squad_code", { squadId });
    for (const lender of [ana, cy]) await lender.invoke("redeem_code", { code, autoConfigureT3: false });
    await lend(ana, 8, true);
    await lend(cy, 5, null);
    const instances = (await readT3Settings(bo.t3SettingsPath)).providerInstances ?? {};
    entry = Object.keys(instances).find((id) => id.startsWith("squad-tool-"))!;
    expect(instances[entry].displayName).toBe("Squad's Flat Agent");
  }, 170_000);

  afterAll(async () => {
    await world?.cleanup();
    await removeDriverBundle();
  }, 60_000);

  async function start(): Promise<AcpClient> {
    const { client } = await world.connectFromSettings(entry);
    await client.initialize();
    return client;
  }

  async function open() {
    const client = await start();
    return { client, thread: await client.newSession(world.project.dir) };
  }

  it("goes to whoever has the most left, brings the work back, and shares the chat only where Bo said yes", async () => {
    const { client, thread } = await open();
    const first = await client.prompt(thread, "read app.txt\nwrite squad.txt done together");
    expect(first.ok, first.error ?? "").toBe(true);
    expect(first.text).toContain("Ana has this chat. They can read it in TokenShare.");
    expect(first.text).toContain("wrote squad.txt");
    expect(await world.project.read("squad.txt")).toContain("done together");
    expect((await ana.invoke<ChatSummary[]>("get_chats"))).toHaveLength(1);

    // While Ana is on that chat, a second one goes to Cy, who may not read it.
    const hanging = client.prompt(thread, "hang");
    await waitFor("Ana's turn to run", async () => (await ana.dashboard()).runningTurns.length === 1, 20_000);
    const other = await open();
    const second = await other.client.prompt(other.thread, "hello there");
    expect(second.text).toContain("Cy has this chat.");
    expect(second.text).not.toContain("They can read it");
    expect(second.text).toContain("you said: hello there");
    expect(await cy.invoke<ChatSummary[]>("get_chats")).toEqual([]);

    await ana.invoke("stop_turn", { turnId: (await ana.dashboard()).runningTurns[0].id });
    await hanging;
    anas = thread;
    await world.release(client);
    await world.release(other.client);
    const [choice] = (await bo.dashboard()).squadChoices;
    expect(choice).toMatchObject({ name: "Squad's Flat Agent", inT3: true, last: { name: "Cy" } });
  }, 170_000);

  it("moves on when whoever it opened with can't take the first message any more", async () => {
    const { client, thread } = await open();
    await ana.invoke("set_lending_enabled", { enabled: false });
    const first = await client.prompt(thread, "still going");
    expect(first.ok, first.error ?? "").toBe(true);
    expect(first.text).toContain("Cy has this chat. (Ana couldn't take it.)");
    expect(first.text).toContain("you said: still going");
    await ana.invoke("set_lending_enabled", { enabled: true });
    await world.release(client);
  }, 170_000);

  it("comes back to the same person after a restart, even when someone else has far more", async () => {
    await lend(cy, 50, null);
    await bo.restart();
    await waitFor("everyone to be back", async () => {
      await bo.invoke("sync_all_peers");
      return (await bo.dashboard()).squadChoices[0]?.people.every(({ standing }) => standing === "ready");
    }, 60_000);

    const fresh = await open();
    expect((await fresh.client.prompt(fresh.thread, "a new one")).text).toContain("Cy has this chat.");
    await world.release(fresh.client);

    const client = await start();
    const loaded = await client.loadSession(anas, world.project.dir);
    expect(loaded.error).toBeUndefined();
    const before = (await ana.dashboard()).issuedGrants[0].usage.turns;
    const again = await client.prompt(anas, "back again");
    expect(again.text).toContain("you said: back again");
    expect(again.text).not.toContain("has this chat");
    await waitFor("Ana to count it", async () => (await ana.dashboard()).issuedGrants[0].usage.turns > before, 20_000);
    await world.release(client);
  }, 175_000);

  it("goes to the next person when someone is off, keeps old chats where they are, and stops when nobody is left", async () => {
    await cy.kill();
    const moved = await open();
    expect((await moved.client.prompt(moved.thread, "who is there")).text).toContain("Ana has this chat.");
    await world.release(moved.client);

    await ana.kill();
    const stuck = await start();
    expect((await stuck.loadSession(anas, world.project.dir)).error).toBeUndefined();
    const told = await stuck.prompt(anas, "are you there");
    expect(told.text).toContain("Ana has this chat, so it can't go on without them. Can't reach Ana's computer.");
    await world.release(stuck);

    const nobody = await open();
    const answer = await nobody.client.prompt(nobody.thread, "anyone");
    expect(answer.ok).toBe(true);
    expect(answer.text).toContain("Nobody in your squad can take this chat right now. Nothing was sent, and your own plan wasn't used.");
    expect(answer.text).toContain("- Ana is offline.");
    expect(answer.text).toContain("- Cy is offline.");
    await world.release(nobody.client);
  }, 178_000);
});
