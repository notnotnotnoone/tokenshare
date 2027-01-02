import { describe, expect, it } from "vitest";
import { ceiling, convert, type Limit } from "./share";

describe("one budget across limits", () => {
  it("treats 10% of an OpenCode month as 20% of a week and 50% of a 5-hour window", () => {
    expect(convert("opencode", 10, "monthly", "weekly")).toBe(20);
    expect(convert("opencode", 10, "monthly", "session")).toBe(50);
  });

  it("counts a Claude week as 7.9 five-hour windows", () => {
    expect(convert("claude", 10, "weekly", "session")).toBeCloseTo(79);
    expect(convert("claude", 79, "session", "weekly")).toBeCloseTo(10);
  });

  it("gives no more of a week than a month still holds", () => {
    const month: Limit = { id: "monthly", name: "Monthly", short: "month", left: 30, resetsAt: null };
    expect(ceiling("opencode", [month]).percent).toBe(60);
  });
});
