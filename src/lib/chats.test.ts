import { describe, expect, it } from "vitest";
import type { LinkStep } from "../types";
import { linkSteps, linkText, ownResult, suggestMore } from "./chats";

const step = (what: LinkStep["what"], ms: number, ok = true): LinkStep => ({ what, at: 0, ms, ok, detail: null });

describe("asking for more", () => {
  it("suggests about half as much again, never past the most", () => {
    expect(suggestMore({ unit: "percent", now: 30, most: 100 })).toBe(45);
    expect(suggestMore({ unit: "percent", now: 90, most: 100 })).toBe(100);
    expect(suggestMore({ unit: "usd", now: 5, most: 1_000_000 })).toBe(10);
    expect(suggestMore({ unit: "tokens", now: 500_000, most: 1e12 })).toBe(800_000);
  });

  it("goes down for what stays with the lender", () => {
    expect(suggestMore({ unit: "floor", now: 30, most: 1 })).toBe(20);
    expect(suggestMore({ unit: "floor", now: 5, most: 1 })).toBe(1);
  });
});

describe("your own turns", () => {
  it("puts sending the project twice in one line", () => {
    const steps = linkSteps([step("connect", 10), step("sendProject", 2000), step("sendProject", 1000), step("bringBack", 500)]);
    expect(steps.map(({ what, ms }) => [what, ms])).toEqual([["connect", 10], ["sendProject", 3000], ["bringBack", 500]]);
    expect(linkSteps([step("sendProject", 1, false), step("sendProject", 1)])).toHaveLength(2);
  });

  it("says who did what from the borrower's side", () => {
    const base = { kind: "turn", end: "stopped", lenderName: "Ana", times: 1 } as const;
    expect(ownResult({ ...base, why: "stoppedByYou" })).toBe("Ana stopped it from their computer.");
    expect(ownResult({ ...base, why: "stoppedByFriend" })).toBe("You stopped it.");
    expect(ownResult({ ...base, kind: "open", why: "connection", times: 3 })).toBe("Didn't open, 3 times.");
    expect(linkText(step("connect", 1, false), "Ana")).toBe("Couldn't reach Ana's computer");
  });
});
