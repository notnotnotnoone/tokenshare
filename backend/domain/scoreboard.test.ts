import { describe, expect, it } from "vitest";
import {
  MAX_FUTURE_SKEW_MS,
  MAX_LEDGER_RECORDS,
  acceptRecords,
  allRecords,
  insertRecord,
  leaderboard,
  mergeRecords,
  newUsageRecord,
  recordsToSend,
  totalTokens,
} from "./scoreboard";
import type { ScoreboardLedger, UsageRecord } from "../types";

const NOW = Date.parse("2026-12-25T12:00:00Z");
const emptyLedger = (): ScoreboardLedger => ({ records: {} });

function makeRecord(overrides: Partial<UsageRecord> = {}): UsageRecord {
  return {
    recordId: "rec-1",
    grantId: "grant-1",
    lenderPeerId: "peer-me",
    borrowerPeerId: "peer-a",
    lenderName: "Me",
    borrowerName: "Alice",
    providerLabel: "Claude",
    inputTokens: 100,
    outputTokens: 20,
    cachedTokens: 30,
    estimatedUsd: 1,
    timestamp: "2026-12-25T11:00:00Z",
    ...overrides,
  };
}

describe("usage records", () => {
  it("counts all three token buckets and saturates at the safe integer limit", () => {
    expect(totalTokens(makeRecord())).toBe(150);
    expect(
      totalTokens(
        makeRecord({
          inputTokens: Number.MAX_SAFE_INTEGER,
          outputTokens: 10,
          cachedTokens: 10,
        }),
      ),
    ).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("creates records with UUID ids and sanitized numbers", () => {
    const record = newUsageRecord(
      "g1", "lender", "borrower", "L", "B", "Claude", 10, 2, 8, 0.25, NOW,
    );
    expect(record.recordId).toMatch(/^[0-9a-f-]{36}$/);
    expect(record.timestamp).toBe("2026-12-25T12:00:00.000Z");
    expect([record.inputTokens, record.outputTokens, record.cachedTokens]).toEqual([10, 2, 8]);
    expect(record.estimatedUsd).toBe(0.25);

    const bad = newUsageRecord(
      "g1", "lender", "borrower", "L", "B", "Claude",
      Number.NaN, -1, Number.POSITIVE_INFINITY, Number.NaN, NOW,
    );
    expect([bad.inputTokens, bad.outputTokens, bad.cachedTokens, bad.estimatedUsd]).toEqual([0, 0, 0, 0]);
  });
});

describe("ScoreboardLedger", () => {
  it("gossip merge is idempotent and ranks donors first", () => {
    const ledgerA = emptyLedger();
    const ledgerB = emptyLedger();

    const r1 = newUsageRecord(
      "g1", "peer-jeremy", "peer-daniel", "Jeremy", "Daniel", "Claude", 10_000, 2_000, 50_000, 3.5, NOW,
    );
    const r2 = newUsageRecord(
      "g2", "peer-gretzky", "peer-daniel", "Robinky", "Daniel", "OpenCode", 5_000, 1_000, 0, 1.0, NOW,
    );

    expect(insertRecord(ledgerA, r1)).toBe(true);
    expect(insertRecord(ledgerA, r1)).toBe(false);
    expect(insertRecord(ledgerB, r1)).toBe(true);
    expect(insertRecord(ledgerB, r2)).toBe(true);

    expect(mergeRecords(ledgerA, allRecords(ledgerB))).toBe(1);
    expect(mergeRecords(ledgerA, allRecords(ledgerB))).toBe(0);

    const board = leaderboard(ledgerA);
    expect(board.map((m) => m.displayName)).toEqual(["Jeremy", "Robinky", "Daniel"]);
    expect(board[0].netUsd).toBeCloseTo(3.5, 6);
    expect(board[2].netUsd).toBeCloseTo(-4.5, 6);
    expect(board[2].consumedUsd).toBeCloseTo(4.5, 6);
    expect(board[2].consumedTokens).toBe(68_000);
  });

  it("rejects malformed or non-finite records when inserting", () => {
    const ledger = emptyLedger();
    expect(insertRecord(ledger, makeRecord({ estimatedUsd: Number.NaN }))).toBe(false);
    expect(insertRecord(ledger, makeRecord({ estimatedUsd: Number.POSITIVE_INFINITY }))).toBe(false);
    expect(insertRecord(ledger, makeRecord({ estimatedUsd: -1 }))).toBe(false);
    expect(insertRecord(ledger, makeRecord({ estimatedUsd: 1_000_001 }))).toBe(false);
    expect(insertRecord(ledger, makeRecord({ inputTokens: -1 }))).toBe(false);
    expect(insertRecord(ledger, makeRecord({ recordId: "__proto__" }))).toBe(false);
    expect(Object.keys(ledger.records)).toHaveLength(0);
  });

  it("uses the newest record's display name and ignores self-dealing", () => {
    const ledger = emptyLedger();
    const older = makeRecord({
      recordId: "rec-old", lenderName: "Administrator", borrowerName: "Bo", estimatedUsd: 2,
      timestamp: "2026-12-25T09:00:00Z",
    });
    const newer = makeRecord({
      recordId: "rec-new", lenderName: "Ana", borrowerName: "Bo", estimatedUsd: 3,
      timestamp: "2026-12-25T10:00:00Z",
    });
    const selfDeal = makeRecord({
      recordId: "rec-self", lenderName: "Ana", borrowerName: "Ana", lenderPeerId: "peer-me",
      borrowerPeerId: "peer-me", estimatedUsd: 100, timestamp: "2026-12-25T11:00:00Z",
    });
    insertRecord(ledger, selfDeal);
    insertRecord(ledger, newer);
    insertRecord(ledger, older);

    const board = leaderboard(ledger);
    const ana = board.find((m) => m.peerId === "peer-me")!;
    expect(ana.displayName).toBe("Ana");
    expect(ana.donatedUsd).toBeCloseTo(5, 6);
    expect(ana.turnsDonated).toBe(2);
    const bo = board.find((m) => m.peerId === "peer-a")!;
    expect(bo.displayName).toBe("Bo");
    expect(bo.consumedUsd).toBeCloseTo(5, 6);
    expect(bo.netUsd).toBeCloseTo(-5, 6);
    expect(board).toHaveLength(2);
  });

  it("ignores poisoned records already in a ledger without producing NaN", () => {
    const ledger = emptyLedger();
    insertRecord(ledger, makeRecord());
    ledger.records.badInfinity = { ...makeRecord({ recordId: "badInfinity" }), estimatedUsd: Number.POSITIVE_INFINITY };
    ledger.records.badNan = { ...makeRecord({ recordId: "badNan", lenderPeerId: "x", lenderName: "X" }), estimatedUsd: Number.NaN };
    const board = leaderboard(ledger);
    expect(board.map((m) => m.peerId).sort()).toEqual(["peer-a", "peer-me"]);
    for (const member of board) {
      expect(Number.isFinite(member.netUsd)).toBe(true);
      expect(Number.isFinite(member.donatedUsd)).toBe(true);
    }
  });
});

describe("gossip filters", () => {
  it("sends a friend only records involving them", () => {
    const ledger = emptyLedger();
    insertRecord(ledger, makeRecord({ recordId: "r1", lenderPeerId: "me", borrowerPeerId: "a" }));
    insertRecord(ledger, makeRecord({ recordId: "r2", lenderPeerId: "a", borrowerPeerId: "me" }));
    insertRecord(ledger, makeRecord({ recordId: "r3", lenderPeerId: "me", borrowerPeerId: "b" }));
    insertRecord(ledger, makeRecord({ recordId: "r4", lenderPeerId: "a", borrowerPeerId: "c" }));
    insertRecord(ledger, makeRecord({ recordId: "r5", lenderPeerId: "me", borrowerPeerId: "c" }));

    const ids = (records: UsageRecord[]) => records.map((r) => r.recordId).sort();
    expect(ids(recordsToSend(ledger, "me", { peerId: "a", kind: "friend" }))).toEqual(["r1", "r2", "r4"]);
    expect(ids(recordsToSend(ledger, "me", { peerId: "a", squad: false }))).toEqual(["r1", "r2", "r4"]);
    expect(ids(recordsToSend(ledger, "me", "a"))).toEqual(["r1", "r2", "r4"]);
  });

  it("sends a squad member only records where I am the lender", () => {
    const ledger = emptyLedger();
    insertRecord(ledger, makeRecord({ recordId: "r1", lenderPeerId: "me", borrowerPeerId: "a" }));
    insertRecord(ledger, makeRecord({ recordId: "r2", lenderPeerId: "a", borrowerPeerId: "me" }));
    insertRecord(ledger, makeRecord({ recordId: "r3", lenderPeerId: "me", borrowerPeerId: "b" }));
    insertRecord(ledger, makeRecord({ recordId: "r4", lenderPeerId: "a", borrowerPeerId: "c" }));
    insertRecord(ledger, makeRecord({ recordId: "r5", lenderPeerId: "me", borrowerPeerId: "c" }));

    const ids = (records: UsageRecord[]) => records.map((r) => r.recordId).sort();
    expect(ids(recordsToSend(ledger, "me", { peerId: "b", kind: "squad" }))).toEqual(["r1", "r3", "r5"]);
    expect(ids(recordsToSend(ledger, "me", { peerId: "b", squad: true }))).toEqual(["r1", "r3", "r5"]);
  });

  it("keeps only valid records from the sender and rejects far-future timestamps", () => {
    const ledger = emptyLedger();
    const sender = "peer-sender";
    const valid = makeRecord({ recordId: "valid", lenderPeerId: sender, borrowerPeerId: "me" });
    const atLimit = makeRecord({
      recordId: "at-limit",
      lenderPeerId: sender,
      borrowerPeerId: "me",
      timestamp: new Date(NOW + MAX_FUTURE_SKEW_MS).toISOString(),
    });
    const future = makeRecord({
      recordId: "future",
      lenderPeerId: sender,
      borrowerPeerId: "me",
      timestamp: new Date(NOW + MAX_FUTURE_SKEW_MS + 1).toISOString(),
    });
    const spoofed = makeRecord({ recordId: "spoofed", lenderPeerId: "victim", borrowerPeerId: "me" });
    const selfDeal = makeRecord({ recordId: "self", lenderPeerId: sender, borrowerPeerId: sender });
    const negative = makeRecord({ recordId: "negative", lenderPeerId: sender, estimatedUsd: -1 });
    const huge = makeRecord({ recordId: "huge", lenderPeerId: sender, estimatedUsd: 2_000_000 });
    const proto = makeRecord({ recordId: "__proto__", lenderPeerId: sender });
    const notAnObject = "nonsense";

    const added = acceptRecords(
      ledger,
      [valid, atLimit, future, spoofed, selfDeal, negative, huge, proto, notAnObject],
      sender,
      NOW,
    );
    expect(added).toBe(2);
    expect(Object.keys(ledger.records).sort()).toEqual(["at-limit", "valid"]);

    expect(acceptRecords(ledger, [valid, atLimit], sender, NOW)).toBe(0);
    expect(acceptRecords(ledger, null, sender, NOW)).toBe(0);
  });

  it("never overwrites an existing record with different content", () => {
    const ledger = emptyLedger();
    const original = makeRecord({ recordId: "same", lenderPeerId: "sender", estimatedUsd: 1 });
    insertRecord(ledger, original);
    const altered = makeRecord({
      recordId: "same",
      lenderPeerId: "sender",
      estimatedUsd: 99,
      lenderName: "Fake",
    });
    expect(acceptRecords(ledger, [altered], "sender", NOW)).toBe(0);
    expect(ledger.records.same).toEqual(original);
  });

  it("caps the ledger size", () => {
    const ledger = emptyLedger();
    for (let i = 0; i < MAX_LEDGER_RECORDS - 1; i++) {
      ledger.records[`existing-${i}`] = makeRecord({ recordId: `existing-${i}` });
    }
    const incoming = [
      makeRecord({ recordId: "new-1", lenderPeerId: "sender" }),
      makeRecord({ recordId: "new-2", lenderPeerId: "sender" }),
      makeRecord({ recordId: "new-3", lenderPeerId: "sender" }),
    ];
    // Room is made by whoever has the most, so a friend is still heard once it is full.
    expect(acceptRecords(ledger, incoming, "sender", NOW)).toBe(3);
    expect(Object.keys(ledger.records)).toHaveLength(MAX_LEDGER_RECORDS);
    expect(ledger.records["new-3"]).toBeDefined();
    expect(insertRecord(ledger, makeRecord({ recordId: "new-4", timestamp: new Date(NOW).toISOString() }))).toBe(true);
    expect(Object.keys(ledger.records)).toHaveLength(MAX_LEDGER_RECORDS);
  });

  it("doesn't let one friend push the others out", () => {
    const ledger = emptyLedger();
    const at = (minute: number) => new Date(NOW - 86_400_000 + minute * 1000).toISOString();
    for (let i = 0; i < 10; i++) insertRecord(ledger, makeRecord({ recordId: `quiet-${i}`, lenderPeerId: "quiet", timestamp: at(-1000 + i) }));
    for (let round = 0; round < 3; round++) {
      const flood = Array.from({ length: 5000 }, (_, i) => makeRecord({ recordId: `loud-${round}-${i}`, lenderPeerId: "loud", timestamp: at(round * 5000 + i) }));
      acceptRecords(ledger, flood, "loud", NOW);
    }
    expect(Object.keys(ledger.records)).toHaveLength(MAX_LEDGER_RECORDS);
    expect(Object.keys(ledger.records).filter((id) => id.startsWith("quiet"))).toHaveLength(10);
    expect(ledger.records["loud-0-0"]).toBeUndefined();
    // What was dropped doesn't come back when they send it again.
    const old = makeRecord({ recordId: "loud-0-0", lenderPeerId: "loud", timestamp: at(0) });
    expect(acceptRecords(ledger, [old], "loud", NOW)).toBe(0);
  });

  it("returns false from insertRecord when the inserted record is immediately evicted", () => {
    const ledger = emptyLedger();
    for (let i = 0; i < MAX_LEDGER_RECORDS; i++) {
      ledger.records[`rec-${i}`] = makeRecord({
        recordId: `rec-${i}`,
        lenderPeerId: "same",
        timestamp: new Date(NOW - 1000 + i).toISOString(),
      });
    }
    const oldest = makeRecord({
      recordId: "too-old",
      lenderPeerId: "same",
      timestamp: new Date(NOW - 10_000).toISOString(),
    });
    expect(insertRecord(ledger, oldest)).toBe(false);
    expect(ledger.records["too-old"]).toBeUndefined();
  });

  it("evicts corrupt unparseable timestamps first in makeRoom", () => {
    const ledger = emptyLedger();
    ledger.records["corrupt-ts"] = {
      ...makeRecord({ recordId: "corrupt-ts", lenderPeerId: "same" }),
      timestamp: "not-a-timestamp",
    };
    for (let i = 0; i < MAX_LEDGER_RECORDS - 1; i++) {
      ledger.records[`ok-${i}`] = makeRecord({
        recordId: `ok-${i}`,
        lenderPeerId: "same",
        timestamp: new Date(NOW - 5000 + i).toISOString(),
      });
    }
    expect(insertRecord(ledger, makeRecord({ recordId: "newest", lenderPeerId: "same", timestamp: new Date(NOW).toISOString() }))).toBe(true);
    expect(ledger.records["corrupt-ts"]).toBeUndefined();
    expect(ledger.records["newest"]).toBeDefined();
  });

  it("applies optional filter in recordsToSend before slicing to MAX_GOSSIP_RECORDS", () => {
    const ledger = emptyLedger();
    // 5000 newer records for peer-new, plus 1 older record for peer-old.
    for (let i = 0; i < 5000; i++) {
      ledger.records[`new-${i}`] = makeRecord({
        recordId: `new-${i}`,
        lenderPeerId: "me",
        borrowerPeerId: "peer-new",
        timestamp: new Date(NOW - 5000 + i).toISOString(),
      });
    }
    ledger.records["old-1"] = makeRecord({
      recordId: "old-1",
      lenderPeerId: "me",
      borrowerPeerId: "peer-old",
      timestamp: new Date(NOW - 100_000).toISOString(),
    });
    const sent = recordsToSend(ledger, "me", { peerId: "peer-old", squad: true }, (r) => r.borrowerPeerId === "peer-old");
    expect(sent.map((r) => r.recordId)).toEqual(["old-1"]);
  });
});
