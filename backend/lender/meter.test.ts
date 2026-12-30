import { describe, expect, it } from "vitest";
import { Meter, type Tally } from "./meter";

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
    // 4 + 20 + 0.2 + 5
    expect(charge.estimatedUsd).toBeCloseTo(29.2, 6);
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

  describe("counts Claude's own calls", () => {
    const start = (id: string, usage: object, parent: string | null = null) => ({
      type: "stream_event", parent_tool_use_id: parent, event: { type: "message_start", message: { id, model: "claude-opus-5-5", usage } },
    });
    const text = (written: string, parent: string | null = null) => ({
      type: "stream_event", parent_tool_use_id: parent, event: { type: "content_block_delta", delta: { type: "text_delta", text: written } },
    });
    const end = (output: number, reason: string | null = "end_turn") => ({
      type: "stream_event", parent_tool_use_id: null, event: { type: "message_delta", delta: { stop_reason: reason }, usage: { output_tokens: output } },
    });
    const cost = (amount: number) => ({
      method: "session/update", params: { sessionId: "t", update: { sessionUpdate: "usage_update", used: 5, size: 10, cost: { amount, currency: "USD" } } },
    });
    const run = (meter: Meter, messages: unknown[]) => {
      const tally: Tally = { streamed: null };
      for (const message of messages) meter.observeCall(message, tally);
      return tally;
    };
    const stopped = { result: { stopReason: "cancelled", usage: { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0 } } };

    it("so a killed turn is charged for finished calls, the one under way and subagents", () => {
      const meter = new Meter();
      meter.newThread("t");
      const said = { type: "assistant", message: { id: "a", model: "claude-opus-5-5", usage: { input_tokens: 10, output_tokens: 1 }, content: [{ type: "text", text: "x".repeat(4000) }] } };
      const tally = run(meter, [
        start("a", { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200, cache_creation: { ephemeral_1h_input_tokens: 200 } }),
        text("x".repeat(4000)), said, end(700), said,
        start("b", { input_tokens: 20, output_tokens: 1 }), text("y".repeat(400)), end(3, null),
        start("c", { input_tokens: 30, output_tokens: 1 }, "agent"), text("z".repeat(40), "agent"),
        { type: "assistant", message: { id: "d", model: "<synthetic>", usage: { input_tokens: 9999 }, content: [] } },
        { type: "result" }, null,
      ]);
      const charge = meter.settle("t", tally, null)!;
      expect(charge).toMatchObject({ inputTokens: 60, outputTokens: 700 + 100 + 10, cachedTokens: 1200 });
      expect(charge.estimatedUsd).toBeCloseTo((60 * 4 + 810 * 20 + 1000 * 0.2 + 200 * 8) / 1e6, 12);
    });

    it("but a finished turn keeps the tool's own numbers, and a stopped one its reported cost", () => {
      const meter = new Meter();
      meter.newThread("t");
      const done = run(meter, [start("a", { input_tokens: 500 })]);
      expect(meter.settle("t", done, { result: { stopReason: "end_turn", usage: { inputTokens: 7, outputTokens: 1 } } })).toMatchObject({ inputTokens: 7 });
      const tally = run(meter, [start("b", { input_tokens: 500 })]);
      meter.observe("t", cost(0.3), tally);
      expect(meter.settle("t", tally, stopped)).toMatchObject({ inputTokens: 500, estimatedUsd: 0.3 });
    });

    it("and doesn't charge again when a stopped turn's cost turns up later", () => {
      const meter = new Meter();
      meter.newThread("t");
      const first = meter.settle("t", run(meter, [start("a", { input_tokens: 1_000_000 })]), stopped)!;
      expect(first.estimatedUsd).toBeCloseTo(4, 9);
      const next: Tally = { streamed: null };
      meter.observe("t", cost(4.5), next);
      const reply = { result: { stopReason: "end_turn", usage: { inputTokens: 5, outputTokens: 5 } } };
      expect(meter.settle("t", next, reply)?.estimatedUsd).toBeCloseTo(0.5, 9);
      const third: Tally = { streamed: null };
      meter.observe("t", cost(4.7), third);
      expect(meter.settle("t", third, reply)?.estimatedUsd).toBeCloseTo(0.2, 9);
    });

    it("subtracts ahead fallback cost from soFar() during the next turn", () => {
      const meter = new Meter();
      meter.newThread("t");
      const first = meter.settle("t", run(meter, [start("a", { input_tokens: 1_000_000 })]), stopped)!;
      expect(first.estimatedUsd).toBeCloseTo(4, 9);
      const next: Tally = { streamed: null };
      meter.observe("t", cost(4.25), next);
      expect(meter.soFar("t", next).usd).toBeCloseTo(0.25, 9);
    });

    it("clears ahead fallback cost when cumulative total resets below billed", () => {
      const meter = new Meter();
      meter.newThread("t");
      const first: Tally = { streamed: null };
      meter.observe("t", cost(5.0), first);
      expect(meter.settle("t", first, { result: { stopReason: "end_turn" } })?.estimatedUsd).toBeCloseTo(5.0, 9);
      // Cut-short turn carries 4.0 ahead while total stays at 5.0.
      const second = meter.settle("t", run(meter, [start("a", { input_tokens: 1_000_000 })]), stopped)!;
      expect(second.estimatedUsd).toBeCloseTo(4.0, 9);
      // Tool restarts cumulative counter from 0 and reports 0.30 for the new turn.
      const third: Tally = { streamed: null };
      meter.observe("t", cost(0.3), third);
      expect(meter.settle("t", third, { result: { stopReason: "end_turn" } })?.estimatedUsd).toBeCloseTo(0.3, 9);
    });

    it("keeps streamed output tokens when message_delta stops without output_tokens", () => {
      const meter = new Meter();
      meter.newThread("t");
      const tally = run(meter, [
        start("a", { input_tokens: 10, output_tokens: 0 }),
        text("x".repeat(400)),
        { type: "stream_event", parent_tool_use_id: null, event: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: {} } },
      ]);
      const charge = meter.settle("t", tally, null)!;
      expect(charge.outputTokens).toBe(100);
    });
  });
});
