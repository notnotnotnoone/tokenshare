import { describe, expect, it } from "vitest";
import { MAX_ADDRS, type GrantTicket, type SquadInvite } from "../types";
import { choiceId } from "./choice";
import { entryId } from "./direct";
import {
  decodeSquadInvite,
  decodeTickets,
  encodeSquadInvite,
  encodeTickets,
  SQUAD_PREFIX,
  TICKET_PREFIX,
} from "./ticket";

function ticket(id: string): GrantTicket {
  return {
    version: 1,
    grantId: id,
    providerInstanceId: `ts-${id}`,
    displayName: `Jeremy's ${id}`,
    lenderName: "Jeremy",
    lenderNodeId: "node-abc",
    lenderRelayUrl: "https://use1-1.relay.iroh.network./",
    lenderDirectAddrs: ["192.168.1.5:51234"],
    secret: `secret-${id}`,
    policy: {
      mode: "perFriendBudget",
      maxCostUsd: null,
      maxTokens: null,
      lenderMinRemainingPct: null,
      windowSecs: null,
      planShare: { window: "session", percent: 30 },
      expiresAt: null,
    },
  };
}

function rawCode(prefix: string, value: unknown): string {
  return `${prefix}${Buffer.from(JSON.stringify(value), "utf8").toString("base64url")}`;
}

describe("TS- tickets", () => {
  it("carries one or several tools in one code", () => {
    for (const ids of [["claude"], ["claude", "opencode"]]) {
      const tickets = ids.map(ticket);
      const code = encodeTickets(tickets);
      expect(code.startsWith("TS-")).toBe(true);
      expect(decodeTickets(code)).toEqual(tickets);
    }
    const tickets = [ticket("claude"), ticket("opencode")];
    for (const [item, at] of tickets.map((item, i) => [item, ["2026-01-01T10:00:00Z", "2026-01-01T12:00:00Z"][i]] as const)) {
      item.policy.expiresAt = at;
    }
    expect(decodeTickets(encodeTickets(tickets))).toEqual(tickets);
  });

  it("keeps a no-expiry tool with an expiring tool", () => {
    const tickets = [ticket("claude"), ticket("opencode")];
    tickets[0].policy.expiresAt = "2026-01-01T10:00:00Z";
    tickets[1].policy.expiresAt = null;
    expect(decodeTickets(encodeTickets(tickets))).toEqual(tickets);
  });

  it("finds a code in a messy paste", () => {
    const tickets = [ticket("claude"), ticket("opencode")];
    const code = encodeTickets(tickets);
    const [a, b] = [code.slice(0, 90), code.slice(90)];
    for (const end of ["", " thanks", " ok so paste it", "\nx", "` bye!"]) {
      const text = `Not TS-this but \`${a}\n  ${b}${end}`;
      expect(decodeTickets(text)).toEqual(tickets);
    }
    const split = code.slice(0, 120);
    expect(decodeTickets(`> **${split}\n> ${code.slice(120)}** thanks`)).toEqual(tickets);
  });

  it("ignores invisible characters and soft hyphens in wrapped codes", () => {
    const tickets = [ticket("claude"), ticket("opencode")];
    const code = encodeTickets(tickets);
    const text = `${code.slice(0, 60)}\u200b\u00ad\u200c\n> ${code.slice(60, 100)}\u200d\ufeff${code.slice(100)} thanks`;
    expect(decodeTickets(text)).toEqual(tickets);
  });

  it("reads codes from the first version", () => {
    const old =
      '{"version":1,"grantId":"grant-1","providerInstanceId":"ts-1","displayName":"Jo\'s Claude","lenderName":"Jo","lenderNodeId":"node","lenderRelayUrl":null,"secret":"s","policy":{"mode":"combined","maxCostUsd":15.0,"maxTokens":null,"lenderMinRemainingPct":25.0,"windowSecs":18000}}';
    const read = decodeTickets(rawCode(TICKET_PREFIX, JSON.parse(old)));
    expect(read[0].policy.maxCostUsd).toBe(15);
    expect(read[0].policy.planShare).toBeNull();
    expect(read[0].lenderDirectAddrs).toEqual([]);
  });

  it("reads older bundled codes whose expiry lives in the bundle policy", () => {
    const base = ticket("claude");
    const bundle = {
      version: 2,
      lenderName: base.lenderName,
      lenderNodeId: base.lenderNodeId,
      lenderRelayUrl: base.lenderRelayUrl,
      lenderDirectAddrs: base.lenderDirectAddrs,
      policy: { ...base.policy, expiresAt: "2026-01-01T10:00:00Z" },
      tools: [
        { grantId: "a", providerInstanceId: "ts-a", displayName: "A", secret: "sa" },
        { grantId: "b", providerInstanceId: "ts-b", displayName: "B", secret: "sb", expiresAt: "2026-01-01T12:00:00Z" },
      ],
    };
    const read = decodeTickets(rawCode(TICKET_PREFIX, bundle));
    expect(read.map((item) => item.policy.expiresAt)).toEqual(["2026-01-01T10:00:00Z", "2026-01-01T12:00:00Z"]);
  });

  it("rejects anything else", () => {
    for (const bad of ["VS-abc", "TS-abc", ""]) {
      expect(() => decodeTickets(bad)).toThrow();
    }
    expect(() => encodeTickets([])).toThrow("Grant not found");
    expect(() => decodeTickets(encodeTickets([ticket("../up")]))).toThrow();
  });

  it("rejects a tool named like one of our own T3 Code entries", () => {
    const good = ticket("claude");
    const entry = entryId("node-bob", "Claude Code");
    for (const over of [{ grantId: entry }, { providerInstanceId: entry }, { grantId: choiceId("Claude Code") }]) {
      expect(() => decodeTickets(rawCode(TICKET_PREFIX, { ...good, ...over }))).toThrow("ticket is missing required fields");
    }
    // Someone whose name starts with "From" is fine.
    expect(decodeTickets(rawCode(TICKET_PREFIX, { ...good, providerInstanceId: "ts-from-bob-claude-code-a1b2c3" }))).toHaveLength(1);
  });

  it("rejects tampered tickets and cleans names", () => {
    const good = ticket("claude");
    expect(() => decodeTickets(rawCode(TICKET_PREFIX, { ...good, lenderNodeId: "bad node" }))).toThrow(
      "ticket is missing required fields",
    );
    expect(() => decodeTickets(rawCode(TICKET_PREFIX, { ...good, providerInstanceId: "claude-1" }))).toThrow();
    expect(() => decodeTickets(rawCode(TICKET_PREFIX, { ...good, policy: { ...good.policy, maxCostUsd: -1 } }))).toThrow();
    const cleaned = decodeTickets(
      rawCode(TICKET_PREFIX, { ...good, displayName: `Jo\u0001\n${"x".repeat(80)}`, lenderName: "L".repeat(80) }),
    )[0];
    expect(cleaned.displayName.length).toBeLessThanOrEqual(40);
    expect(cleaned.displayName).not.toMatch(/[\u0000-\u001f]/);
    expect(cleaned.lenderName).toBe("L".repeat(40));
  });

  it("rejects duplicate tools and bundles from mismatched friends or limits", () => {
    const first = ticket("claude");
    const second = ticket("opencode");
    const duplicate = {
      version: 2,
      lenderName: first.lenderName,
      lenderNodeId: first.lenderNodeId,
      lenderRelayUrl: null,
      lenderDirectAddrs: [],
      policy: first.policy,
      tools: [
        { grantId: "same", providerInstanceId: first.providerInstanceId, displayName: "One", secret: "s1" },
        { grantId: "same", providerInstanceId: second.providerInstanceId, displayName: "Two", secret: "s2" },
      ],
    };
    expect(() => decodeTickets(rawCode(TICKET_PREFIX, duplicate))).toThrow();

    const duplicateProvider = {
      ...duplicate,
      tools: [
        { grantId: "g1", providerInstanceId: "ts-same", displayName: "One", secret: "s1" },
        { grantId: "g2", providerInstanceId: "ts-same", displayName: "Two", secret: "s2" },
      ],
    };
    expect(() => decodeTickets(rawCode(TICKET_PREFIX, duplicateProvider))).toThrow();

    const tools = Array.from({ length: 17 }, (_, i) => ({
      grantId: `g${i}`,
      providerInstanceId: `ts-${i}`,
      displayName: `Tool ${i}`,
      secret: `secret-${i}`,
    }));
    const tooMany = { ...duplicate, tools };
    expect(() => decodeTickets(rawCode(TICKET_PREFIX, tooMany))).toThrow();

    second.policy.maxCostUsd = 5;
    expect(() => encodeTickets([first, second])).toThrow();
    const otherNode = ticket("opencode");
    otherNode.lenderNodeId = "node-other";
    expect(() => encodeTickets([first, otherNode])).toThrow();
  });

  it("rejects a flood of prefixes quickly and caps huge input", () => {
    const start = performance.now();
    expect(() => decodeTickets("TS-".repeat(80_000))).toThrow();
    expect(performance.now() - start).toBeLessThan(1000);
    expect(() => decodeTickets(`TS-${"a".repeat(256 * 1024)}`)).toThrow("invalid ticket JSON");
  });
});

describe("SQ- invites", () => {
  const invite: SquadInvite = {
    version: 1,
    squadId: "squad-abc",
    name: "The boys",
    secret: "abc",
    members: 3,
    inviterId: "node",
    inviterName: "Bo",
    relayUrl: null,
    directAddrs: [],
  };

  it("round trips through chat text and wrapped lines", () => {
    const text = `join us! ${encodeSquadInvite(invite)} see you`;
    expect(decodeSquadInvite(text)).toEqual(invite);
    const code = encodeSquadInvite({ ...invite, relayUrl: "https://relay.example/", directAddrs: ["1.2.3.4:5"] });
    const split = code.slice(0, 55);
    expect(decodeSquadInvite(`> **${split}\n> ${code.slice(55)}** thanks`)).toEqual({
      ...invite,
      relayUrl: "https://relay.example/",
      directAddrs: ["1.2.3.4:5"],
    });
  });

  it("rejects other versions, prefixes, and bad fields", () => {
    expect(() => decodeSquadInvite(rawCode(SQUAD_PREFIX, { ...invite, version: 2 }))).toThrow("unsupported ticket version 2");
    expect(() => decodeSquadInvite(rawCode(SQUAD_PREFIX, { ...invite, secret: "bad secret" }))).toThrow(
      "ticket is missing required fields",
    );
    expect(() => decodeSquadInvite(rawCode(SQUAD_PREFIX, { ...invite, squadId: "not-a-squad" }))).toThrow(
      "ticket is missing required fields",
    );
    expect(decodeSquadInvite(rawCode(SQUAD_PREFIX, { ...invite, name: "\u0001 " })).name).toBe("");
    expect(() => decodeSquadInvite(`TS-${"a".repeat(20)}`)).toThrow("ticket must start with 'SQ-'");
    expect(() => decodeSquadInvite("SQ-abc")).toThrow("invalid ticket JSON");
  });

  it("cleans names and caps addresses", () => {
    const addrs = Array.from({ length: 40 }, (_, i) => `10.0.0.${i}:1234`);
    const read = decodeSquadInvite(
      rawCode(SQUAD_PREFIX, { ...invite, name: "N".repeat(100), inviterName: "I".repeat(100), directAddrs: addrs }),
    );
    expect(read.name).toBe("N".repeat(40));
    expect(read.inviterName).toBe("I".repeat(40));
    expect(read.directAddrs).toHaveLength(MAX_ADDRS);
  });
});
