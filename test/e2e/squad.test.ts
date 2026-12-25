// A squad pool between two copies: join, contribute, use the pool from T3 Code, take it back.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findT3Provider, readT3Settings } from "../support/acp";
import { removeDriverBundle } from "../support/build";
import { addFakeTool, openAcp } from "../support/scenario";
import { waitFor } from "../support/wait";
import { World } from "../support/world";

describe("squad pool between two copies", () => {
  let world: World;

  beforeAll(async () => {
    world = await World.create();
  }, 150_000);

  afterAll(async () => {
    await world?.cleanup();
    await removeDriverBundle();
  }, 60_000);

  it("shares a tool into a pool that the other member can use until it is taken back", async () => {
    const { a, b } = world;
    const tool = await addFakeTool(a, { displayName: "Pooled Agent" });
    const squad = await a.invoke<{ id: string }>("create_squad", { name: "Flat" });
    const code = await a.invoke<string>("get_squad_code", { squadId: squad.id });
    const joined = await b.invoke<{ kind: string }>("redeem_code", { code, autoConfigureT3: true });
    expect(joined.kind).toBe("squad");

    await a.invoke("contribute_to_squad", {
      input: { squadId: squad.id, localProviderId: tool.id, planShare: null, usd: 3, ends: { kind: "never" } },
    });

    const provider = await waitFor(
      "the pool to appear in the borrower's T3 Code",
      async () => {
        await a.invoke("sync_all_peers");
        await b.invoke("sync_all_peers");
        const instances = (await readT3Settings(b.t3SettingsPath)).providerInstances ?? {};
        const id = Object.keys(instances).find((key) => key.startsWith("squad-"));
        return id ? findT3Provider({ providerInstances: instances }, { providerInstanceId: id }) : null;
      },
      45_000,
    );
    const poolGrant = provider.commandArgs[provider.commandArgs.indexOf("--grant") + 1]!;

    const { client, thread } = await openAcp(world, poolGrant);
    try {
      const first = await client.prompt(thread, "hello from the pool");
      expect(first.ok, first.error ?? JSON.stringify(first.response)).toBe(true);
      expect(first.text).not.toBe("");

      await waitFor("the lender to record what the pool used", async () => {
        const dash = await a.dashboard();
        return dash.issuedGrants.some((grant) => grant.usage.usedCostUsd > 0) ? true : null;
      }, 20_000);

      await a.invoke("take_back_from_squad", { squadId: squad.id, grantId: null });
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
