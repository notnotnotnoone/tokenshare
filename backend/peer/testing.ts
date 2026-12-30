// Several computers in one process, for the tests in this folder.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGrant } from "../domain/grant";
import { newUsageRecord } from "../domain/scoreboard";
import { newSquad } from "../domain/squad";
import { silentLog } from "../log";
import { memoryHub } from "../net/memory";
import { Store } from "../store";
import { grantPolicy, type BorrowedGrant, type Grant, type GrantPolicy, type GrantTicket, type Squad, type UsageRecord } from "../types";
import { nowIso } from "../util";
import { ALPN_CONTROL } from "../wire";
import type { PeerContext } from "./context";
import { answerControl } from "./serve";

export const NOW = 1_800_000_000_000;

export interface Computer extends PeerContext {
  time: number;
}

export function world() {
  const hub = memoryHub();
  const folders: string[] = [];
  return {
    async computer(name: string): Promise<Computer> {
      const folder = await mkdtemp(join(tmpdir(), "tokenshare-peer-"));
      folders.push(folder);
      const store = await Store.open(folder);
      // The shared state schema's default object is reused between parsed states, so each test computer needs its own.
      store.state.ledger = { records: {} };
      store.state.displayName = name;
      const network = hub.peer();
      const computer: Computer = { store, network, log: silentLog, time: NOW, now: () => computer.time };
      network.listen({ [ALPN_CONTROL]: (channel) => answerControl(channel, computer) });
      return computer;
    },
    async cleanUp() {
      await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
    },
  };
}

export function lend(lender: Computer, policy: Partial<GrantPolicy> = { maxCostUsd: 10 }, to?: { squad: Squad; peers: Computer[] }): Grant {
  const grant = createGrant(
    lender.store.state.displayName,
    "friend",
    "Claude Code",
    "claude-code",
    grantPolicy.parse(policy),
    NOW,
  );
  if (to) {
    grant.direct = {
      squadId: to.squad.id,
      everyone: false,
      startSecs: null,
      to: to.peers.map(({ network, store }) => ({ peerId: network.id, name: store.state.displayName, answer: "accepted" })),
    };
  }
  lender.store.state.issuedGrants.push(grant);
  return grant;
}

export const ticketFor = (lender: Computer, grant: Grant): GrantTicket => ({
  version: 1,
  grantId: grant.id,
  providerInstanceId: grant.providerInstanceId,
  displayName: grant.label,
  lenderName: grant.lenderName,
  lenderNodeId: lender.network.id,
  lenderRelayUrl: null,
  lenderDirectAddrs: [],
  secret: grant.secret,
  policy: grant.policy,
});

export function borrow(borrower: Computer, ticket: GrantTicket, addedAt = NOW): BorrowedGrant {
  const borrowed: BorrowedGrant = {
    ticket,
    quota: {
      grantId: ticket.grantId,
      providerInstanceId: ticket.providerInstanceId,
      displayName: ticket.displayName,
      policyMode: ticket.policy.mode,
      usedPercent: 0,
      lenderRemainingPct: null,
      lenderFloorPct: null,
      resetsAt: null,
      online: true,
      paused: false,
      revoked: false,
      planShare: ticket.policy.planShare,
      expiresAt: ticket.policy.expiresAt,
    },
    t3Configured: false,
    addedAt: nowIso(addedAt),
  };
  borrower.store.state.borrowedGrants.push(borrowed);
  return borrowed;
}

export function found(creator: Computer, name = "Crew"): Squad {
  const squad = newSquad(name);
  creator.store.state.squads.push(squad);
  return squad;
}

/** What redeeming an invite leaves behind: the squad, and only the inviter's unsigned placeholder. */
export function join_(member: Computer, inviter: Computer, squad: Squad): Squad {
  const copy: Squad = {
    id: squad.id,
    name: squad.name,
    secret: squad.secret,
    members: {
      [inviter.network.id]: {
        name: inviter.store.state.displayName,
        relayUrl: null,
        directAddrs: [],
        shares: [],
        left: false,
        updatedAt: nowIso(0),
        sig: "",
      },
    },
    t3Tools: [],
    lastUsed: {},
  };
  member.store.state.squads.push(copy);
  return copy;
}

export const squadOf = (computer: Computer, squad: Squad) =>
  computer.store.state.squads.find((candidate) => candidate.id === squad.id)!;

export function record(lender: Computer, borrower: Computer, grantId = "grant-1"): UsageRecord {
  const made = newUsageRecord(
    grantId,
    lender.network.id,
    borrower.network.id,
    lender.store.state.displayName,
    borrower.store.state.displayName,
    "Claude Code",
    10,
    20,
    0,
    0.5,
    NOW,
  );
  lender.store.state.ledger.records[made.recordId] = made;
  return made;
}

export const recordIds = (computer: Computer) => Object.keys(computer.store.state.ledger.records).sort();
