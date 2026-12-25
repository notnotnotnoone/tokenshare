// A share between two copies in a squad: join, send, accept, use it from T3 Code, take it back.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findT3Provider, readT3Settings } from "../support/acp";
import { removeDriverBundle } from "../support/build";
import { addFakeTool, openAcp } from "../support/scenario";
import { waitFor } from "../support/wait";
import { World } from "../support/world";

describe("sharing in a squad between two copies", () => {
  let world: World;

  beforeAll(async () => {
    world = await World.create();
  }, 150_000);

  afterAll(async () => {
    await world?.cleanup();
    await removeDriverBundle();
  }, 60_000);

  it("sends a tool the other person accepts and can use until it is taken back", async () => {
    const { a, b } = world;
    const tool = await addFakeTool(a, { displayName: "Flat Agent" });
    const squad = await a.invoke<{ id: string }>("create_squad", { name: "" });
    const code = await a.invoke<string>("get_squad_code", { squadId: squad.id });
    const joined = await b.invoke<{ kind: string }>("redeem_code", { code, autoConfigureT3: true });
    expect(joined.kind).toBe("squad");

    await a.invoke("share_with", {
      input: {
        squadId: squad.id,
        to: null,
        localProviderIds: [tool.id],
        mode: "perFriendBudget",
        planShare: null,
        maxCostUsd: 3,
        maxTokens: null,
        lenderMinRemainingPct: null,
        windowSecs: null,
        ends: { kind: "after", secs: 3600 },
      },
    });

    const offer = await waitFor("the share to arrive", async () => {
      await a.invoke("sync_all_peers");
      return (await b.dashboard()).offers[0] ?? null;
    }, 45_000);
    expect(offer.tools).toEqual(["Flat Agent"]);
    await b.invoke("answer_offer", { offerId: offer.id, accept: true });
    expect((await a.dashboard()).issuedGrants[0].direct!.to[0].answer).toBe("accepted");

    const instances = (await readT3Settings(b.t3SettingsPath)).providerInstances ?? {};
    const id = Object.keys(instances).find((key) => key.startsWith("ts-from-"))!;
    const provider = findT3Provider({ providerInstances: instances }, { providerInstanceId: id })!;
    const entry = provider.commandArgs[provider.commandArgs.indexOf("--grant") + 1]!;

    const { client, thread } = await openAcp(world, entry);
    try {
      const first = await client.prompt(thread, "hello from the squad");
      expect(first.ok, first.error ?? JSON.stringify(first.response)).toBe(true);
      expect(first.text).not.toBe("");

      await waitFor("the lender to record what was used", async () => {
        const dash = await a.dashboard();
        return dash.issuedGrants.some((grant) => grant.usage.usedCostUsd > 0) ? true : null;
      }, 20_000);

      await a.invoke("revoke_grant", { grantId: (await a.dashboard()).issuedGrants[0].id });
      const second = await client.prompt(thread, "after it was taken back");
      expect(second.ok).toBe(false);
      expect(second.error).toBeTruthy();
      console.log(`Refusal after taking a share back: ${second.error}`);
    } finally {
      await world.release(client);
    }
    await world.waitForShadowRefsGone();
  }, 150_000);
});
