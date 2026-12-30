import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Chats } from "../chats/store";
import type { Notice } from "../host";
import { ALPN_CONTROL } from "../wire";
import { chatSharing, choiceFor, choose, setChatSharing, tellChoices } from "./choices";
import { PeerError, sendChatChoice } from "./client";
import { answerAsk, repeatAsks, startAsking } from "./more";
import { found, join_, borrow, lend, NOW, squadOf, ticketFor, world, type Computer } from "./testing";
import { refreshOwn } from "./shares";
import { syncSquad } from "./sync";

const computers = world();
const folders: string[] = [];
afterEach(async () => {
  await computers.cleanUp();
  await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});

async function pair(policy?: Parameters<typeof lend>[1]) {
  const [ana, bo] = [await computers.computer("Ana"), await computers.computer("Bo")];
  const notices: Record<"ana" | "bo", Notice[]> = { ana: [], bo: [] };
  ana.notify = (notice) => notices.ana.push(notice);
  bo.notify = (notice) => notices.bo.push(notice);
  const grant = lend(ana, policy);
  grant.borrowerName = "Bo";
  const ticket = ticketFor(ana, grant);
  borrow(bo, ticket);
  const dataDir = await mkdtemp(join(tmpdir(), "tokenshare-choice-"));
  folders.push(dataDir);
  ana.chats = await Chats.open(dataDir, { background: false, now: () => ana.time });
  return { ana, bo, grant, ticket, notices };
}
/** Answers new messages the way 0.5.0 does. */
const makeOld = (computer: Computer) =>
  computer.network.listen({ [ALPN_CONTROL]: async (channel) => {
    await channel.receive(100_000);
    await channel.send({ type: "error", code: "badRequest", message: "TokenShare didn't understand that message. Update both apps." });
  } });

describe("the choice about chats", () => {
  it("is no until the notice was seen, and reaches the lender once it is made", async () => {
    const { ana, bo } = await pair();
    const them = ana.network.id;
    expect(choiceFor(bo.store.state, them)).toEqual({ share: false, at: 0 });
    expect(chatSharing(bo.store.state)).toEqual([{ lenderPeerId: them, lenderName: expect.any(String), share: null }]);
    choose(bo.store.state, them, true, NOW);
    await tellChoices(bo);
    expect(ana.chats!.allows(bo.network.id)).toBe(true);
    expect(bo.store.state.chatChoices[them].told).toBe(true);
    // A clock set back must not make the newest choice look old.
    bo.time = NOW - 1_000_000;
    await setChatSharing(bo, them, false);
    await tellChoices(bo);
    expect(ana.chats!.allows(bo.network.id)).toBe(false);
  });

  it("is kept to be told later while the lender is away", async () => {
    const { ana, bo } = await pair();
    choose(bo.store.state, ana.network.id, true, NOW);
    await ana.network.close();
    await tellChoices(bo);
    expect(bo.store.state.chatChoices[ana.network.id].told).toBe(false);
  });

  it("is about whoever sent it, whatever code they hold", async () => {
    const { ana, bo, ticket } = await pair();
    const eve = await computers.computer("Eve");
    await sendChatChoice(eve.network, ticket, { share: true, at: NOW + 5 }).catch(() => {});
    expect(ana.chats!.allows(bo.network.id)).toBe(false);
  });

  it("doesn't bother a lender from before chats", async () => {
    const { ana, bo } = await pair();
    makeOld(ana);
    choose(bo.store.state, ana.network.id, true, NOW);
    await tellChoices(bo);
    expect(bo.store.state.chatChoices[ana.network.id].told).toBe(true);
  });

  it("reaches a squad lender whose address changed after the ticket was issued", async () => {
    const { ana, bo, ticket } = await pair();
    const squad = found(ana);
    ana.network.addr = () => ({ id: ana.network.id, relayUrl: "https://new.example/", directAddrs: [] });
    refreshOwn(ana, NOW + 1_000);
    join_(bo, ana, squad);
    refreshOwn(bo, NOW + 1_000);
    await syncSquad(bo, squad.id);
    expect(squadOf(bo, squad).members[ana.network.id].relayUrl).toBe("https://new.example/");
    ticket.lenderRelayUrl = "https://old.example/";
    const connect = bo.network.connect.bind(bo.network);
    const { vi } = await import("vitest");
    vi.spyOn(bo.network, "connect").mockImplementation(async (to, ...rest) => {
      if (to.id === ana.network.id && to.relayUrl === "https://old.example/") {
        throw new Error("Couldn't reach the other computer in time");
      }
      return connect(to, ...rest);
    });
    choose(bo.store.state, ana.network.id, true, NOW);
    await tellChoices(bo);
    expect(bo.store.state.chatChoices[ana.network.id].told).toBe(true);
    expect(ana.chats!.allows(bo.network.id)).toBe(true);
  });
});

describe("asking for more", () => {
  it("asks once, and gives more when they say yes", async () => {
    const { ana, bo, grant, notices } = await pair({ maxCostUsd: 10 });
    await startAsking(bo, grant.id);
    await startAsking(bo, grant.id);
    expect(notices.ana).toMatchObject([{ title: "Bo asks for more", about: { kind: "ask" } }]);
    await expect(answerAsk(ana, grant.id, bo.network.id, 9)).rejects.toThrow("more than they have now");
    await answerAsk(ana, grant.id, bo.network.id, 25);
    expect(grant.policy.maxCostUsd).toBe(25);
    await repeatAsks(bo);
    await repeatAsks(bo);
    expect(bo.store.state.asks[grant.id].answer).toBe("given");
    expect(notices.bo).toHaveLength(1);
    await expect(answerAsk(ana, grant.id, bo.network.id, 30)).rejects.toThrow("aren't asking");
  });

  it("takes a no for a while without telling the lender again", async () => {
    const { ana, bo, grant, notices } = await pair();
    await startAsking(bo, grant.id);
    await answerAsk(ana, grant.id, bo.network.id, null);
    await repeatAsks(bo);
    await startAsking(bo, grant.id);
    expect(bo.store.state.asks[grant.id].answer).toBe("declined");
    expect(notices.ana).toHaveLength(1);
    ana.time += 11 * 60_000;
    await startAsking(bo, grant.id);
    expect(notices.ana).toHaveLength(2);
  });

  it("says when the lender has to update", async () => {
    const { ana, bo, grant } = await pair();
    makeOld(ana);
    await startAsking(bo, grant.id);
    expect(bo.store.state.asks[grant.id].answer).toBe("outdated");
  });

  it("retries later instead of declining when the peer replies with code 'other'", async () => {
    const { ana, bo, grant, notices } = await pair();
    ana.network.listen({
      [ALPN_CONTROL]: async (channel) => {
        await channel.receive(100_000);
        await channel.send({ type: "error", code: "other", message: "Too many wrong codes" });
      },
    });
    await startAsking(bo, grant.id);
    expect(bo.store.state.asks[grant.id].answer).toBe("waiting");
    expect(notices.bo).toHaveLength(0);
    void PeerError;
  });

  it("rejects a fractional token raise that floors to the current cap", async () => {
    const { ana, bo, grant } = await pair({ maxCostUsd: null, maxTokens: 100 });
    await startAsking(bo, grant.id);
    await expect(answerAsk(ana, grant.id, bo.network.id, 100.5)).rejects.toThrow("more than they have now");
    expect(grant.policy.maxTokens).toBe(100);
  });
});
