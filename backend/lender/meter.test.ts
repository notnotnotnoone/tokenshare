import { describe, expect, it } from "vitest";
import { Meter } from "./meter";

describe("Meter", () => {
  it("counts cache writes, cached reads, thinking tokens and reported cost (SIM-03)", () => {
    const meter = new Meter();
    const response = {
      jsonrpc: "2.0",
      id: 7,
      result: {
        stopReason: "end_turn",
        usage: {
          inputTokens: 4,
          outputTokens: 287,
          cachedReadTokens: 42940,
          cachedWriteTokens: 43096,
          thoughtTokens: 117,
          costUsd: 0.25,
        },
      },
    };
    expect(meter.settle("thread", { streamed: null }, response)).toEqual({
      inputTokens: 4,
      outputTokens: 404,
      cachedTokens: 86036,
      estimatedUsd: 0.25,
    });
  });

  it("prices a model's tokens at its tier when the tool omits cost", () => {
    const meter = new Meter();
    meter.setModel("thread", "claude-opus-5-5");
    const usage = { inputTokens: 1_000_000, outputTokens: 1_000_000, cachedReadTokens: 1_000_000, cachedWriteTokens: 1_000_000 };
    const reply = { id: 1, result: { usage } };
    const charge = meter.settle("thread", { streamed: null }, reply)!;
    // 15 + 75 + 1.5 + 18.75
    expect(charge.estimatedUsd).toBeCloseTo(110.25, 6);
  });

  it("bills only the rise since the last turn on a reloaded thread", () => {
    const meter = new Meter();
    const update = (amount: number) => ({
      method: "session/update",
      params: { sessionId: "t", update: { sessionUpdate: "usage_update", cost: { amount, currency: "USD" } } },
    });
    meter.observe("t", update(5), null);
    const tally = { streamed: null };
    meter.observe("t", update(5.2), tally);
    const charge = meter.settle("t", tally, null)!;
    expect(charge.inputTokens).toBe(0);
    expect(charge.outputTokens).toBe(0);
    expect(charge.cachedTokens).toBe(0);
    expect(charge.estimatedUsd).toBeCloseTo(0.2, 9);
  });

  it("starts a brand new thread at zero and bills its first usage update", () => {
    const meter = new Meter();
    meter.newThread("n");
    const tally = { streamed: null };
    meter.observe(
      "n",
      { method: "session/update", params: { sessionId: "n", update: { sessionUpdate: "usage_update", cost: { amount: 0.3, currency: "USD" } } } },
      tally,
    );
    expect(meter.settle("n", tally, null)?.estimatedUsd).toBeCloseTo(0.3, 9);
  });

  it("bills usage streamed before a turn is cancelled or disconnected", () => {
    const meter = new Meter();
    const tally = { streamed: null };
    meter.observe(
      "t",
      {
        method: "session/update",
        params: {
          sessionId: "t",
          update: { sessionUpdate: "agent_message_chunk", usage: { inputTokens: 20, outputTokens: 10, cachedWriteTokens: 5 } },
        },
      },
      tally,
    );
    expect(tally.streamed).not.toBeNull();
    const charge = meter.settle("t", tally, null)!;
    expect(charge).toMatchObject({ inputTokens: 20, outputTokens: 10, cachedTokens: 5 });
  });

  it("ignores non-USD or missing usage updates", () => {
    const meter = new Meter();
    meter.observe(
      "t",
      { method: "session/update", params: { sessionId: "t", update: { sessionUpdate: "usage_update", cost: { amount: 2, currency: "EUR" } } } },
      { streamed: null },
    );
    expect(meter.settle("t", { streamed: null }, null)).toBeNull();
  });
});
