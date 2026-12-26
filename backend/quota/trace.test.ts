import { describe, expect, it } from "vitest";
import { createGrant } from "../domain/grant";
import { grantPolicy, type QuotaReading } from "../types";
import { chargedSoFar, describeReading } from "./trace";

const reading = (usedPercent: number): QuotaReading =>
  ({ source: "claude", checkedAt: "2026-12-25T22:00:00Z", windows: [{ id: "session", label: "Session", usedPercent, resetsAt: null }] }) as unknown as QuotaReading;

describe("describeReading", () => {
  it("tells your own use from a friend's", () => {
    const grant = createGrant("Dan", "Robin", "Claude", "claude", grantPolicy.parse({}), 0);
    const before = chargedSoFar([grant]);
    const own = describeReading("claude", reading(10), reading(40), new Map(), before, [grant]);
    expect(own).toContain("used=session:10%->40% friendsWorking=none chargedToFriends=nothing");
    grant.usage.planUsedPct = 5;
    const theirs = describeReading("claude", reading(10), reading(40), new Map([[grant.id, 1]]), before, [grant]);
    expect(theirs).toContain(`friendsWorking=${grant.id} chargedToFriends=${grant.id}(Robin):+5.00`);
    expect(describeReading("claude", reading(40), reading(40), new Map(), before, [])).toBeNull();
  });
});
