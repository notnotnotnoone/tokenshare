// Friends' chats between two real copies: only with a yes, live, stoppable, and gone after a no.
import { existsSync, promises as fs } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { ChatPage, ChatSummary, DashboardSnapshot, OwnTurnPage, TurnPage } from "../../src/types";
import { removeDriverBundle } from "../support/build";
import type { Copy } from "../support/copy";
import { addFakeTool, createGrant, redeemCode } from "../support/scenario";
import { waitFor } from "../support/wait";
import { World } from "../support/world";

describe("friends' chats", () => {
  let world: World;

  beforeAll(async () => {
    world = await World.create();
  }, 150_000);

  afterAll(async () => {
    await world?.cleanup();
    await removeDriverBundle();
  }, 60_000);

  const board = (copy: Copy) => copy.invoke<DashboardSnapshot>("get_dashboard");
  const chats = () => world.a.invoke<ChatSummary[]>("get_chats");
  const chat = async (at = 0) => world.a.invoke<ChatPage>("get_chat", { chatId: (await chats())[at].id, epoch: null, since: 0 });
  const running = async () => (await board(world.a)).runningTurns;

  // A turn left hanging by a failed test would make the next ones fail too.
  afterEach(async () => {
    for (const { id } of await running()) await world.a.invoke("stop_turn", { turnId: id });
    await waitFor("every turn to end", async () => (await running()).length === 0, 20_000);
  }, 30_000);

  async function lend(toolName: string, shareChats: boolean | null) {
    const tool = await addFakeTool(world.a, { displayName: toolName });
    const { ticketCode, grants } = await createGrant(world.a, [tool.id], { borrowerName: "Bo", mode: "perFriendBudget", maxCostUsd: 5 });
    await redeemCode(world.b, ticketCode, true, shareChats);
    const { client } = await world.connectFromSettings(grants[0]!.id);
    await client.initialize();
    return { client, grant: grants[0]!, thread: await client.newSession(world.project.dir) };
  }

  it("shares nothing before the notice, everything after a yes, and deletes it all after a no", async () => {
    const secret = "words-only-for-the-chat";
    const { client, thread } = await lend("First Agent", null);
    expect((await board(world.b)).chatSharing).toMatchObject([{ lenderName: "Ana", share: null }]);

    const first = client.prompt(thread, `run ${secret}\nhang`);
    await waitFor("the turn", async () => (await running()).length === 1, 20_000);
    expect(await running()).toMatchObject([{ name: "Bo", chatId: null, now: null }]);
    expect(await chats()).toEqual([]);
    await world.a.invoke("stop_turn", { turnId: (await running())[0].id });
    await waitFor("the turn to end", async () => (await running()).length === 0, 20_000);
    await first;

    // Yes, while T3 Code has the session open.
    const [{ lenderPeerId }] = (await board(world.b)).chatSharing;
    await world.b.invoke("set_chat_sharing", { lenderPeerId, share: true });
    await waitFor("the yes to arrive", async () => (await client.prompt(thread, `run ${secret}`)).ok && (await chats()).length === 1, 30_000);
    expect((await chat()).items.map((item) => item.kind)).toEqual(["asked", "step", "ended"]);
    expect((await chat()).items[1]).toMatchObject({ command: secret, output: "ran in ." });

    await world.release(client);
    await world.a.restart();
    expect(await chats()).toMatchObject([{ name: "Bo", turns: 1, running: null }]);
    await world.b.invoke("set_chat_sharing", { lenderPeerId, share: false });
    await waitFor("the no to arrive", async () => (await chats()).length === 0, 45_000);
    expect(await fs.readdir(join(world.a.home, "chats"))).toEqual([]);
    const logs = (await fs.readdir(join(world.a.home, "logs"))).map((name) => fs.readFile(join(world.a.home, "logs", name), "utf8"));
    expect((await Promise.all(logs)).join("")).not.toContain(secret);
  }, 170_000);

  it("shows a running turn live and stops it, and tells the friend", async () => {
    const { client, grant, thread } = await lend("Second Agent", true);
    const turn = client.prompt(thread, "run npm test\nhang");
    await waitFor("the step in the chat", async () => {
      if ((await running())[0]?.chatId == null) return false;
      const last = (await chat()).items.at(-1);
      return last?.kind === "step" && last.status === "done";
    }, 20_000);
    const live = await chat();
    expect(live.chat.running).toMatchObject({ now: "Thinking" });
    expect(live.items.at(-1)).toMatchObject({ kind: "step", command: "npm test", status: "done" });
    const mine = () => world.b.invoke<OwnTurnPage>("get_own_turns", { grantId: grant.id, wasted: false, skip: 0, limit: 10 });
    expect((await mine()).turns).toMatchObject([{ end: "running", lenderName: "Ana", tool: "Ana's Second Agent" }]);
    expect(await world.a.invoke("stop_turn", { turnId: live.chat.running!.turnId })).toBe(true);
    expect((await turn).text).toContain("Your friend stopped this turn");
    const { turns } = await world.a.invoke<TurnPage>("get_turns", { who: null, providerId: null, from: null, to: null, wasted: false, skip: 0, limit: 1 });
    expect(turns[0]).toMatchObject({ end: "stopped", why: "stoppedByYou" });
    await waitFor("the friend's own list", async () => (await mine()).turns[0].steps.some((step) => step.what === "bringBack"), 20_000);
    expect((await mine()).turns).toMatchObject([{ end: "stopped", why: "stoppedByYou", steps: expect.arrayContaining([expect.objectContaining({ what: "connect", ok: true }), expect.objectContaining({ what: "sendProject", ok: true }), expect.objectContaining({ what: "bringBack", ok: true })]) }]);
    await world.release(client);

    await world.b.invoke("ask_more", { grantId: grant.id });
    const [ask] = (await board(world.a)).askedForMore;
    expect(ask).toMatchObject({ grantId: grant.id, name: "Bo", unit: "usd", now: 5 });
    await world.a.invoke("answer_more", { grantId: grant.id, peerId: ask.peerId, size: 12 });
    await waitFor("the answer", async () => (await board(world.b)).asks[grant.id]?.answer === "given", 45_000);
    expect((await board(world.a)).issuedGrants.find((one) => one.id === grant.id)?.policy.maxCostUsd).toBe(12);
  }, 170_000);

  it("gives the friend's T3 Code a picture made during the turn, before the turn ends", async () => {
    const { client, thread } = await lend("Third Agent", false);
    for (const how of ["see", "look"]) {
      const mark = client.notifications.length;
      const turn = client.prompt(thread, `draw ${how}.png\n${how} ${how}.png\nhang`);
      await waitFor("the running turn", async () => (await running()).length === 1, 20_000);
      await waitFor("the step", () => client.notifications.slice(mark).some((one) => one.params.update.status === "completed"), 10_000);
      const { update } = client.notifications.slice(mark).find((one) => one.params.update.status === "completed")!.params;
      const { update: start } = client.notifications.slice(mark).find((one) => one.params.update.sessionUpdate === "tool_call")!.params;
      // T3 Code shows the file at the first location, and asks for it once. A later message replaces an earlier one.
      const path = (update.locations ?? start.locations)[0].path;
      expect(existsSync(join(world.project.dir, `${how}.png`))).toBe(false);
      expect({ how, there: existsSync(path) }).toEqual({ how, there: true });
      // With its quotes, as the folder the copy is in can have the same words in its path.
      expect(JSON.stringify(update)).not.toContain(`"tokenshare/picture"`);
      await world.a.invoke("stop_turn", { turnId: (await running())[0].id });
      await turn;
      await waitFor("the turn to end", async () => (await running()).length === 0, 20_000);
      expect(existsSync(join(world.project.dir, `${how}.png`))).toBe(true);
    }
    expect(await chats()).toHaveLength(0);
    await world.release(client);
  }, 120_000);
});
