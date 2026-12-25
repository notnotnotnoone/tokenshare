import { describe, expect, it } from "vitest";
import { buildT3QuotasPayload } from "./quotas";
import type { PoolAccount } from "./quotas";
import type { BorrowedQuota } from "../types";

const NOW = Date.parse("2026-12-25T12:00:00Z");

function borrowed(overrides: Partial<BorrowedQuota> = {}): BorrowedQuota {
  return {
    grantId: "grant-abc123",
    providerInstanceId: "ts-jeremy-claude-123",
    displayName: "Jeremy's Claude",
    policyMode: "combined",
    usedPercent: 35.44,
    lenderRemainingPct: 60,
    lenderFloorPct: 30,
    resetsAt: null,
    online: true,
    paused: false,
    revoked: false,
    planShare: { window: "weekly", percent: 30 },
    expiresAt: null,
    ...overrides,
  };
}

function pool(overrides: Partial<PoolAccount> = {}): PoolAccount {
  return {
    id: "squad-abc123-claude-code",
    label: "Claude Code (Night Owls)",
    usedPercent: 42.46,
    anyoneOnline: true,
    next: null,
    ...overrides,
  };
}

describe("buildT3QuotasPayload", () => {
  it("builds a valid T3 v1 quotas payload", () => {
    const payload = buildT3QuotasPayload([borrowed()], [], NOW);
    expect(payload.version).toBe(1);
    expect(payload.accounts).toHaveLength(1);
    const account = payload.accounts[0];
    expect(account.id).toBe("grant-abc123");
    expect(account.label).toBe("Jeremy's Claude");
    expect(account.providerInstanceId).toBe("ts-jeremy-claude-123");
    expect(account.windows).toHaveLength(2);

    const grant = account.windows[0];
    expect(grant.id).toBe("grant");
    expect(grant.kind).toBe("weekly");
    expect(grant.label).toBe("Your 30% of their weekly limit");
    expect(grant.usedPercent).toBe(35.4);
    expect("resetsAt" in grant).toBe(false);

    const floor = account.windows[1];
    expect(floor.id).toBe("lender-floor");
    expect(floor.kind).toBe("other");
    expect(floor.label).toBe("Lender plan (floor 30%)");
    expect(floor.usedPercent).toBe(40);
  });

  it("keeps the exact JSON field names T3 Code reads", () => {
    const payload = buildT3QuotasPayload(
      [borrowed({ resetsAt: "2026-12-25T13:00:00Z", planShare: null, policyMode: "perFriendBudget" })],
      [pool({ next: "Bo" })],
      NOW,
    );
    expect(JSON.parse(JSON.stringify(payload))).toEqual({
      version: 1,
      accounts: [
        {
          id: "grant-abc123",
          label: "Jeremy's Claude",
          providerInstanceId: "ts-jeremy-claude-123",
          windows: [
            {
              id: "grant",
              kind: "session",
              label: "Granted quota",
              usedPercent: 35.4,
              resetsAt: "2026-12-25T13:00:00Z",
            },
          ],
        },
        {
          id: "squad-abc123-claude-code",
          label: "Claude Code (Night Owls)",
          providerInstanceId: "squad-abc123-claude-code",
          windows: [
            {
              id: "pool",
              kind: "other",
              label: "Squad pool, now on Bo's",
              usedPercent: 42.5,
            },
          ],
        },
      ],
    });
  });

  it("shows paused sharing as paused, not offline (SIM-12)", () => {
    const payload = buildT3QuotasPayload(
      [
        borrowed({
          online: false,
          paused: true,
          usedPercent: 12,
          resetsAt: "2026-12-25T13:00:00Z",
          policyMode: "combined",
        }),
        borrowed({ grantId: "grant-2", online: true, paused: true }),
      ],
      [],
      NOW,
    );
    for (const account of payload.accounts) {
      expect(account.windows).toHaveLength(1);
      expect(account.windows[0].label).toBe("Sharing paused");
      expect(account.windows[0].usedPercent).toBe(100);
      expect("resetsAt" in account.windows[0]).toBe(false);
    }
  });

  it("shows revoked, expired and offline grants distinctly at 100%", () => {
    const payload = buildT3QuotasPayload(
      [
        borrowed({ grantId: "grant-revoked", revoked: true, resetsAt: "2026-12-25T13:00:00Z" }),
        borrowed({ grantId: "grant-expired", expiresAt: "2026-12-25T12:00:00Z" }),
        borrowed({ grantId: "grant-offline", online: false, paused: false }),
      ],
      [],
      NOW,
    );
    expect(payload.accounts.map((a) => a.windows[0].label)).toEqual([
      "Grant revoked",
      "Code expired",
      "Peer offline",
    ]);
    for (const account of payload.accounts) {
      expect(account.windows).toHaveLength(1);
      expect(account.windows[0].usedPercent).toBe(100);
      expect("resetsAt" in account.windows[0]).toBe(false);
    }
  });

  it("omits past resets_at and formats share percentages cleanly", () => {
    const payload = buildT3QuotasPayload(
      [
        borrowed({
          grantId: "grant-past",
          resetsAt: "2026-12-25T11:00:00Z",
          planShare: { window: "session", percent: 33.333333333333336 },
        }),
        borrowed({
          grantId: "grant-equal",
          resetsAt: "2026-12-25T12:00:00Z",
          planShare: { window: "session", percent: 33.333333333333336 },
        }),
        borrowed({
          grantId: "grant-future",
          expiresAt: "2026-12-25T12:00:01Z",
          resetsAt: "2026-12-25T12:00:01Z",
          planShare: { window: "session", percent: 12.5 },
        }),
      ],
      [],
      NOW,
    );
    expect(payload.accounts[0].windows[0].label).toBe("Your 33.3% of their 5-hour limit");
    expect("resetsAt" in payload.accounts[0].windows[0]).toBe(false);
    expect(payload.accounts[1].windows[0].label).toBe("Your 33.3% of their 5-hour limit");
    expect("resetsAt" in payload.accounts[1].windows[0]).toBe(false);
    expect(payload.accounts[2].windows[0].label).toBe("Your 12.5% of their 5-hour limit");
    expect(payload.accounts[2].windows[0].resetsAt).toBe("2026-12-25T12:00:01Z");
  });

  it("clamps non-finite or out-of-range usage instead of emitting null", () => {
    const payload = buildT3QuotasPayload(
      [
        borrowed({ grantId: "grant-nan", usedPercent: Number.NaN }),
        borrowed({ grantId: "grant-inf", usedPercent: Number.POSITIVE_INFINITY }),
        borrowed({ grantId: "grant-neg", usedPercent: -50 }),
        borrowed({
          grantId: "grant-rem-nan",
          usedPercent: 50,
          lenderRemainingPct: Number.NaN,
          lenderFloorPct: 30,
          planShare: null,
        }),
      ],
      [pool({ usedPercent: Number.NaN })],
      NOW,
    );
    expect(payload.accounts[0].windows[0].usedPercent).toBe(100);
    expect(payload.accounts[1].windows[0].usedPercent).toBe(100);
    expect(payload.accounts[2].windows[0].usedPercent).toBe(0);
    expect(payload.accounts[3].windows[1].usedPercent).toBe(100);
    expect(payload.accounts[4].windows[0].usedPercent).toBe(100);
    expect(JSON.stringify(payload)).not.toContain("null");
  });
});

describe("squad pool accounts", () => {
  it("labels paused, empty, used-up and offline pools distinctly", () => {
    const payload = buildT3QuotasPayload(
      [],
      [
        pool({ id: "p-next", next: "Cy" }),
        pool({ id: "p-paused", paused: true }),
        pool({ id: "p-empty", empty: true }),
        pool({ id: "p-used", anyoneOnline: true }),
        pool({ id: "p-offline", anyoneOnline: false }),
      ],
      NOW,
    );
    expect(payload.accounts.map((a) => a.windows[0].label)).toEqual([
      "Squad pool, now on Cy's",
      "Squad pool, paused",
      "No shares in pool",
      "Squad pool, used up",
      "Nobody online",
    ]);
    for (const account of payload.accounts) {
      expect(account.id).toBe(account.providerInstanceId);
      expect(account.windows[0].id).toBe("pool");
      expect(account.windows[0].kind).toBe("other");
      expect("resetsAt" in account.windows[0]).toBe(false);
    }
  });
});
