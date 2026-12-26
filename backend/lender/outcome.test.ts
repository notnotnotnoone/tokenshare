import { describe, expect, it } from "vitest";
import { howItEnded, projectName, type Ending } from "./outcome";

const ended = (response: unknown, seen: { endedBy?: Ending; cancelled?: boolean; limitReached?: boolean } = {}) => {
  const { end, why } = howItEnded(response, { endedBy: "tool", cancelled: false, limitReached: false, ...seen });
  return `${end} ${why}`;
};
const failed = (message: string, code = -32603, data?: unknown) => ({ error: { code, message, data } });

describe("how a turn ended", () => {
  it("tells a finished turn from a wasted one", () => {
    expect(ended({ result: { stopReason: "end_turn" } })).toBe("done null");
    expect(ended({ result: { stopReason: "cancelled" } })).toBe("stopped stoppedByFriend");
    expect(ended({ result: { stopReason: "refusal" } })).toBe("failed refused");
    expect(ended({ result: { stopReason: "max_tokens" } })).toBe("failed cutShort");
    expect(ended({ result: { stopReason: "end_turn" } }, { limitReached: true })).toBe("failed planEmpty");
  });

  it("knows why the tool failed", () => {
    expect(ended(failed("Internal error", -32603, { details: "You've hit your session limit · resets 3pm" }))).toBe("failed planEmpty");
    expect(ended(failed("Authentication required", -32000))).toBe("failed signedOut");
    expect(ended(failed("Something in the catalog info broke"))).toBe("failed tool");
    expect(ended(failed("aborted"), { cancelled: true })).toBe("stopped stoppedByFriend");
  });

  it("knows what cut off a turn that got no answer", () => {
    expect(ended(null, { endedBy: "connection" })).toBe("failed connection");
    expect(ended(null, { endedBy: "chatClosed" })).toBe("stopped chatClosed");
    expect(ended(null, { endedBy: "shareEnded" })).toBe("stopped shareEnded");
    expect(ended(null, { endedBy: "connection", cancelled: true })).toBe("stopped stoppedByFriend");
    expect(ended(null)).toBe("failed tool");
  });
});

it("takes only the project's name from its address", () => {
  expect(projectName("https://user:secret@example.com/someone/my-app.git")).toBe("my-app");
  expect(projectName("git@example.com:someone/my-app.git")).toBe("my-app");
  expect(projectName("git@example.com:my-app.git/")).toBe("my-app");
  expect(projectName("C:\\code\\my app.git")).toBe("my app");
  expect(projectName("https://token@example.com")).toBe(null);
  expect(projectName("https://example.com/a/b?token=x/y")).toBe("b");
  expect(projectName("")).toBe(null);
});
