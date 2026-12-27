// Two isolated TokenShare copies talking over real iroh, with a real connector and git remote.
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ToolCheck } from "../../src/types";
import { findT3Provider } from "../support/acp";
import { removeDriverBundle, repoRoot } from "../support/build";
import { addFakeTool, createGrant, redeemCode } from "../support/scenario";
import { waitFor } from "../support/wait";
import { World } from "../support/world";

describe("two computers over iroh", () => {
  let world: World;

  beforeAll(async () => {
    world = await World.create();
  }, 150_000);

  afterAll(async () => {
    await world?.cleanup();
    await removeDriverBundle();
  }, 60_000);

  it("runs a custom tool on the lender, syncs both ways and keeps working after a restart", async () => {
    const tool = await addFakeTool(world.a, { displayName: "Fake Agent" });
    const check = await world.a.invoke<ToolCheck>("test_tool", { providerId: tool.id });
    expect(check.status, JSON.stringify(check)).toBe("ready");

    const created = await createGrant(world.a, [tool.id], {
      borrowerName: "Bo",
      mode: "perFriendBudget",
      maxCostUsd: 5,
    });
    const grant = created.grants[0]!;
    expect(created.ticketCode.startsWith("TS-")).toBe(true);

    const { redeemed, grants: borrowed } = await redeemCode(world.b, created.ticketCode, true);
    expect(redeemed.kind).toBe("friend");
    expect(borrowed).toHaveLength(1);
    expect(borrowed[0]!.ticket.grantId).toBe(grant.id);

    // T3 Code on B gained TokenShare's provider and usage source without losing its own settings.
    const settings = await world.b.readT3Settings();
    expect(settings.theme).toBe("dark");
    expect(settings.notificationSound).toBe(true);
    expect(settings.providerInstances["my-own-provider"]).toBeTruthy();
    expect(settings.usageLimitSources.mine).toBeTruthy();
    const provider = findT3Provider(settings, { grantId: grant.id });
    expect(provider.id).toBe(grant.providerInstanceId);
    expect(provider.displayName).toBe(grant.label);
    expect(provider.entry.driver).toBe("acpRegistry");
    expect(provider.entry.enabled).toBe(true);
    expect(provider.entry.usageAccess).toBe("allowed");
    expect(provider.entry.config.source).toBe("local");
    const windows = process.platform === "win32";
    if (!windows) expect(provider.commandPath).toContain("tokenshare-connector");
    expect(provider.commandArgs).toEqual([
      ...(windows ? [join(repoRoot, "dist-app", "shim.cjs")] : []),
      "--grant",
      grant.id,
      "--daemon-url",
      `http://127.0.0.1:${world.b.port}`,
    ]);
    expect(settings.usageLimitSources.tokenshare).toMatchObject({
      kind: "http",
      url: `http://127.0.0.1:${world.b.port}/quotas`,
      enabled: true,
    });

    // Unsaved, staged and untracked work on B must reach A, and A's edits must come back,
    // without moving B's branch or touching its index.
    await world.project.write("app.txt", "line one changed by borrower\nline two\n");
    await world.project.write("staged.txt", "staged base\nstaged by borrower\n");
    await world.project.repo(["add", "staged.txt"]);
    await world.project.write("notes/待办(draft).txt", "unsaved note\n");
    const before = await world.project.gitState();
    expect(before.head).toBe("refs/heads/main");
    expect(before.status).toContain("app.txt");
    expect(await world.project.repo(["remote", "get-url", "origin"])).toMatch(/^http:\/\/lvh\.me:\d+\/remote\.git$/);

    const { client } = await world.connectFromSettings(grant.id);
    let thread: string;
    try {
      await client.initialize();
      thread = await client.newSession(world.project.dir);
      await waitFor("lender active session", async () =>
        (await world.a.dashboard()).activeSessions.some((session) => session.grantId === grant.id), 5_000);

      const first = await client.prompt(
        thread,
        [
          "read app.txt",
          "read staged.txt",
          "read notes/待办(draft).txt",
          "write from-lender.txt hello from lender",
        ].join("\n"),
      );
      expect(first.ok, first.error ?? JSON.stringify(first.response)).toBe(true);
      expect(first.text).toContain("line one changed by borrower");
      expect(first.text).toContain("staged by borrower");
      expect(first.text).toContain("unsaved note");
      expect(first.text).toContain("wrote from-lender.txt");
      expect(await world.project.read("from-lender.txt")).toBe("hello from lender\n");
      // It went straight from one computer to the other.
      expect(await world.project.remoteShadowRefs()).toEqual([]);

      const after = await world.project.gitState();
      expect(after.head).toBe(before.head);
      expect(after.headOid).toBe(before.headOid);
      expect(after.branches).toBe(before.branches);
      expect(after.indexHash).toBe(before.indexHash);
      expect(after.status).toContain("from-lender.txt");
      expect(after.status).toContain("staged.txt");

      // A second turn picks up B's newer edit and brings another change back.
      await world.project.write("app.txt", "line one changed by borrower\nline two\nsecond edit\n");
      const second = await client.prompt(thread, "read app.txt\nwrite reply.txt second reply");
      expect(second.ok, second.error ?? JSON.stringify(second.response)).toBe(true);
      expect(second.text).toContain("second edit");
      expect(await world.project.read("reply.txt")).toBe("second reply\n");

      const afterSecond = await world.project.gitState();
      expect(afterSecond.headOid).toBe(before.headOid);
      expect(afterSecond.indexHash).toBe(before.indexHash);

      const lender = await world.a.dashboard();
      const used = lender.issuedGrants.find((candidate) => candidate.id === grant.id);
      expect(used?.usage.turns).toBe(2);
      expect(used?.usage.usedCostUsd).toBeCloseTo(0.5, 6);
      expect(used?.usage.usedTokens).toBe(3000);
    } finally {
      await world.release(client);
    }
    await world.waitForShadowRefsGone();
    expect(await world.project.localShadowRefs()).toEqual([]);

    // Restarting both copies keeps identities, settings and borrowed grants.
    const lenderBefore = await world.a.dashboard();
    await world.a.restart();
    await world.b.restart();
    const lenderAfter = await world.a.dashboard();
    expect(lenderAfter.nodeId).toBe(lenderBefore.nodeId);
    const borrowerAfter = await world.b.dashboard();
    expect(borrowerAfter.borrowedGrants.some((entry) => entry.ticket.grantId === grant.id)).toBe(true);
    expect(findT3Provider(await world.b.readT3Settings(), { grantId: grant.id }).commandArgs).toContain(grant.id);

    // The connector from B's settings reopens the same thread and continues syncing.
    const reopened = await world.connectFromSettings(grant.id);
    try {
      await reopened.client.initialize();
      const loaded = await reopened.client.loadSession(thread!, world.project.dir);
      expect(loaded.error, JSON.stringify(loaded)).toBeUndefined();
      const third = await reopened.client.prompt(thread!, "read from-lender.txt\nwrite after-restart.txt back again");
      expect(third.ok, third.error ?? JSON.stringify(third.response)).toBe(true);
      expect(third.text).toContain("hello from lender");
      expect(await world.project.read("after-restart.txt")).toBe("back again\n");
      const finalState = await world.project.gitState();
      expect(finalState.headOid).toBe(before.headOid);
      expect(finalState.indexHash).toBe(before.indexHash);

      // What the tool commits and pushes happens in B's repository, and on the real remote.
      const fourth = await reopened.client.prompt(
        thread!,
        "git switch -c from-lender\ngit add reply.txt\ngit commit -m lender-work\ngit push -u origin from-lender",
      );
      expect(fourth.ok, fourth.error ?? JSON.stringify(fourth.response)).toBe(true);
      expect(fourth.text).not.toContain("git failed");
      const committed = await world.project.gitState();
      expect(committed.head).toBe("refs/heads/from-lender");
      expect(await world.project.repo(["log", "--format=%s", `${before.headOid}..HEAD`])).toBe("lender-work");
      expect(await world.project.repo(["log", "-1", "--format=%ae"])).toBe(await world.project.repo(["config", "user.email"]));
      expect(await world.project.bare(["rev-parse", "refs/heads/from-lender"])).toBe(committed.headOid);
      expect(await world.project.repo(["diff", "--cached", "--name-only"])).toBe("staged.txt");
      expect(await world.project.bare(["for-each-ref", "refs/tokenshare-git"])).toBe("");
    } finally {
      await world.release(reopened.client);
    }
    await world.waitForShadowRefsGone();
  }, 150_000);
});
