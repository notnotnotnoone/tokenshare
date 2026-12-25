// Every limit a lender can set refuses the next turn on the borrower's side with a plain message.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sleep } from "../../backend/util";
import { addFakeTool, createGrant, openAcp, redeemCode } from "../support/scenario";
import { removeDriverBundle } from "../support/build";
import { writeT3Usage } from "../support/usage";
import { waitFor } from "../support/wait";
import { World } from "../support/world";

describe("grant limits and controls", () => {
  let world: World;

  beforeAll(async () => {
    world = await World.create();
  }, 150_000);

  afterAll(async () => {
    await world?.cleanup();
    await removeDriverBundle();
  }, 60_000);

  it("refuses a turn past the dollar cap", async () => {
    const tool = await addFakeTool(world.a, { displayName: "Budget Agent" });
    const created = await createGrant(world.a, [tool.id], {
      borrowerName: "Bo",
      mode: "perFriendBudget",
      maxCostUsd: 0.1,
    });
    const grant = created.grants[0]!;
    await redeemCode(world.b, created.ticketCode, true);
    const { client, thread } = await openAcp(world, grant.id);
    try {
      const first = await client.prompt(thread, "hello budget");
      expect(first.ok, first.error ?? JSON.stringify(first.response)).toBe(true);
      const second = await client.prompt(thread, "hello again");
      expect(second.ok).toBe(false);
      expect(second.error).toContain("You've used what your friend shared ($0.25 of $0.10).");
    } finally {
      await world.release(client);
    }
    await world.waitForShadowRefsGone();
  }, 90_000);

  it("refuses a turn past the plan share percentage", async () => {
    const tool = await addFakeTool(world.a, { displayName: "Plan Agent", kind: "openCode" });
    const started = Date.now();
    await writeT3Usage(world.a.t3Home, "opencode", { usedPercent: 10, checkedAt: started });
    await world.a.invoke("sync_all_peers");
    await waitFor("initial plan reading", async () => {
      const dash = await world.a.dashboard();
      const quota = dash.providerQuotas[tool.id];
      return quota?.windows.some((window) => window.usedPercent === 10) ? quota : null;
    });

    const created = await createGrant(world.a, [tool.id], {
      borrowerName: "Bo",
      mode: "perFriendBudget",
      planShare: { window: "session", percent: 20 },
    });
    const grant = created.grants[0]!;
    await redeemCode(world.b, created.ticketCode, true);
    const { client, thread } = await openAcp(world, grant.id);
    try {
      const first = await client.prompt(thread, "spend some plan");
      expect(first.ok, first.error ?? JSON.stringify(first.response)).toBe(true);

      await sleep(40);
      await writeT3Usage(world.a.t3Home, "opencode", { usedPercent: 35 });
      await world.a.invoke("sync_all_peers");
      await waitFor("plan share usage recorded", async () => {
        const dash = await world.a.dashboard();
        const used = dash.issuedGrants.find((entry) => entry.id === grant.id);
        return (used?.usage.planUsedPct ?? 0) >= 20 ? used : null;
      }, 15_000);

      const second = await client.prompt(thread, "one too many");
      expect(second.ok).toBe(false);
      expect(second.error).toContain(
        "You've used your 20% of your friend's 5-hour limit. It refills when that limit resets.",
      );
    } finally {
      await world.release(client);
    }
    await world.waitForShadowRefsGone();
  }, 120_000);

  it("refuses a turn after the code expires", async () => {
    const tool = await addFakeTool(world.a, { displayName: "Expiring Agent" });
    const created = await createGrant(world.a, [tool.id], {
      borrowerName: "Bo",
      mode: "perFriendBudget",
      maxCostUsd: 5,
      ends: { kind: "after", secs: 6 },
    });
    const grant = created.grants[0]!;
    expect(grant.policy.expiresAt).toBeTruthy();
    await redeemCode(world.b, created.ticketCode, true);
    const { client, thread } = await openAcp(world, grant.id);
    try {
      const waitMs = Date.parse(grant.policy.expiresAt!) - Date.now() + 250;
      if (waitMs > 0) await sleep(waitMs);
      const late = await client.prompt(thread, "too late");
      expect(late.ok).toBe(false);
      expect(late.error).toContain("This code has expired. Ask your friend for a new one.");
    } finally {
      await world.release(client);
    }
    await world.waitForShadowRefsGone();
  }, 90_000);

  it("refuses a turn while lending is paused and works again after resuming", async () => {
    const tool = await addFakeTool(world.a, { displayName: "Pausable Agent" });
    const created = await createGrant(world.a, [tool.id], {
      borrowerName: "Bo",
      mode: "perFriendBudget",
      maxCostUsd: 5,
    });
    const grant = created.grants[0]!;
    await redeemCode(world.b, created.ticketCode, true);
    const { client, thread } = await openAcp(world, grant.id);
    try {
      const first = await client.prompt(thread, "before pause");
      expect(first.ok, first.error ?? JSON.stringify(first.response)).toBe(true);
      await world.a.invoke("set_lending_enabled", { enabled: false });
      const paused = await client.prompt(thread, "while paused");
      expect(paused.ok).toBe(false);
      expect(paused.error).toContain("Your friend has paused sharing. Try again later.");
      await world.a.invoke("set_lending_enabled", { enabled: true });
      const resumed = await client.prompt(thread, "after resume");
      expect(resumed.ok, resumed.error ?? JSON.stringify(resumed.response)).toBe(true);
    } finally {
      await world.release(client);
    }
    await world.waitForShadowRefsGone();
  }, 90_000);

  it("refuses a turn after the code is revoked", async () => {
    const tool = await addFakeTool(world.a, { displayName: "Revoked Agent" });
    const created = await createGrant(world.a, [tool.id], {
      borrowerName: "Bo",
      mode: "perFriendBudget",
      maxCostUsd: 5,
    });
    const grant = created.grants[0]!;
    await redeemCode(world.b, created.ticketCode, true);
    const { client, thread } = await openAcp(world, grant.id);
    try {
      const first = await client.prompt(thread, "before revoke");
      expect(first.ok, first.error ?? JSON.stringify(first.response)).toBe(true);
      await world.a.invoke("revoke_grant", { grantId: grant.id });
      const revoked = await client.prompt(thread, "after revoke");
      expect(revoked.ok).toBe(false);
      expect(revoked.error).toContain("Your friend has stopped sharing this with you.");
    } finally {
      await world.release(client);
    }
    await world.waitForShadowRefsGone();
  }, 90_000);

  it("refuses a turn below the lender's safety floor", async () => {
    const tool = await addFakeTool(world.a, { displayName: "Floor Agent" });
    const dash = await world.a.dashboard();
    await world.a.invoke("set_profile", { displayName: dash.displayName, lenderRemainingPct: 80 });
    const created = await createGrant(world.a, [tool.id], {
      borrowerName: "Bo",
      mode: "lenderSafetyFloor",
      lenderMinRemainingPct: 30,
    });
    const grant = created.grants[0]!;
    await redeemCode(world.b, created.ticketCode, true);
    const { client, thread } = await openAcp(world, grant.id);
    try {
      const first = await client.prompt(thread, "above the floor");
      expect(first.ok, first.error ?? JSON.stringify(first.response)).toBe(true);
      await world.a.invoke("set_profile", { displayName: dash.displayName, lenderRemainingPct: 25 });
      const floor = await client.prompt(thread, "below the floor");
      expect(floor.ok).toBe(false);
      expect(floor.error).toContain("Your friend's plan is down to 25% and they stop sharing at 30%.");
      await world.a.invoke("set_profile", { displayName: dash.displayName, lenderRemainingPct: 80 });
      const back = await client.prompt(thread, "back above the floor");
      expect(back.ok, back.error ?? JSON.stringify(back.response)).toBe(true);
    } finally {
      await world.release(client);
    }
    await world.waitForShadowRefsGone();
  }, 90_000);
});
