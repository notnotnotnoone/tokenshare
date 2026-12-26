import { afterEach, describe, expect, it } from "vitest";
import { leavesCopy, TurnTrace } from "./trace";

const ROOT = "C:\\Users\\Dan\\.tokenshare\\worktrees\\sess-1";
const traces: TurnTrace[] = [];
afterEach(() => traces.splice(0).forEach((trace) => trace.ended(null, null, "test over")));

function traced() {
  const lines: string[] = [];
  const keep = (message: string) => void lines.push(message);
  const clock = { now: 1000 };
  const trace = new TurnTrace(
    { info: keep, warn: keep, error: keep },
    { session: "sess-1", turn: 1, friend: "Robin", grant: "grant-1", thread: "t", root: ROOT, promptChars: 12, promptParts: 1 },
    () => 3,
    () => clock.now,
  );
  traces.push(trace);
  const update = (fields: Record<string, unknown>) => trace.observe({ method: "session/update", params: { sessionId: "t", update: fields } });
  return { trace, lines, clock, update };
}

describe("TurnTrace", () => {
  it("follows a turn from start to end without its commands or text", () => {
    const { trace, lines, clock, update } = traced();
    clock.now = 1500;
    update({ sessionUpdate: "tool_call", toolCallId: "a", kind: "execute", title: "echo private", rawInput: { command: "echo private" } });
    clock.now = 2500;
    update({ sessionUpdate: "tool_call_update", toolCallId: "a", status: "completed" });
    // A late update for a finished call isn't a second call.
    update({ sessionUpdate: "tool_call_update", toolCallId: "a", status: "completed" });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "private" } });
    clock.now = 3000;
    trace.ended({ result: { stopReason: "end_turn" } }, { inputTokens: 1, outputTokens: 2, cachedTokens: 3, estimatedUsd: 0.5 }, null);
    const text = lines.join("\n");
    expect(text).toContain("First output session=sess-1 turn=1 ms=500");
    expect(text).toContain("Tool call ended session=sess-1 turn=1 tool=execute status=completed ms=1000");
    expect(text).toMatch(/Turn ended .*stopReason=end_turn ms=2000 .*tools=1 .*usd=0\.5000/);
    expect(text).not.toContain("private");
  });

  it("says why a turn was cut off, and that its use went uncharged", () => {
    const { trace, lines, update } = traced();
    update({ sessionUpdate: "usage_update", used: 47_000, size: 200_000 });
    update({ sessionUpdate: "tool_call", toolCallId: "a", kind: "read" });
    trace.progress();
    trace.cancelled();
    trace.ended(null, null, "the friend's computer disconnected");
    const text = lines.join("\n");
    expect(text).toMatch(/Turn still running .*running=read contextTokens=47000 unsent=3/);
    expect(text).toContain("Friend asked to stop the turn");
    expect(text).toMatch(/Turn cut off .*why="the friend's computer disconnected" .*unfinishedTools=read .*usd=unknown/);
    expect(text).toContain("nothing was charged to your friend");
  });

  it("warns once per call that reaches outside the project copy", () => {
    const { lines, update } = traced();
    update({ sessionUpdate: "tool_call", toolCallId: "a", kind: "execute", rawInput: {} });
    for (let i = 0; i < 2; i++) {
      update({ sessionUpdate: "tool_call_update", toolCallId: "a", rawInput: { command: "cd ~/other && ls" } });
    }
    expect(lines.filter((line) => line.includes("outside the project copy"))).toHaveLength(1);
  });
});

describe("leavesCopy", () => {
  const command = (text: string) => leavesCopy(ROOT, { rawInput: { command: text } });
  it("knows the copy in every spelling, and paths beside it", () => {
    expect(command("cat /c/Users/Dan/.tokenshare/worktrees/sess-1/a.txt")).toBe(false);
    expect(command('type "c:\\users\\dan\\.tokenshare\\worktrees\\sess-1\\a.txt"')).toBe(false);
    expect(command("npm test && cat src/a.ts")).toBe(false);
    expect(command("curl https://example.com/a/b")).toBe(false);
    expect(command("mkdir -p ~/work && git clone x")).toBe(true);
    expect(command("cd /c/projects/other")).toBe(true);
    expect(command("ls C:/Users/Dan/.tokenshare/worktrees/sess-10")).toBe(true);
    expect(leavesCopy(ROOT, { locations: [{ path: `${ROOT}\\a.txt` }, { path: "src/a.ts" }] })).toBe(false);
    expect(leavesCopy(ROOT, { rawInput: { file_path: "C:\\secrets.txt" } })).toBe(true);
  });
});
