import { describe, expect, it } from "vitest";
import {
  PathMap,
  errorReply,
  extractUsage,
  extractUsageFromLine,
  hideUnsharedFeatures,
  isShared,
  method,
  opensSession,
  ratesForModel,
  sessionId,
  totalTokens,
} from "./messages";

describe("ACP messages", () => {
  it("recognises methods and session ids", () => {
    expect(opensSession("session/new") && opensSession("session/load") && opensSession("session/resume")).toBe(true);
    expect(opensSession("session/prompt")).toBe(false);
    expect(method({ method: "session/prompt" })).toBe("session/prompt");
    expect(method({ id: 1 })).toBeUndefined();
    expect(sessionId({ params: { sessionId: "s-1" } })).toBe("s-1");
    expect(sessionId({ params: { sessionId: 7 } })).toBeUndefined();
    expect(errorReply(3, -32601, "nope")).toEqual({
      jsonrpc: "2.0",
      id: 3,
      error: { code: -32601, message: "nope" },
    });
  });

  it("shows only shared methods and features", () => {
    expect(!isShared("session/list") && !isShared("logout") && isShared("session/prompt")).toBe(true);
    expect(isShared("session/new") && isShared("session/cancel") && isShared("$/cancel_request")).toBe(true);
    const hello = {
      id: 1,
      result: {
        agentCapabilities: {
          loadSession: true,
          providers: [{ id: "x" }],
          sessionCapabilities: { list: {}, fork: {}, resume: {}, additionalDirectories: {} },
        },
      },
    };
    hideUnsharedFeatures(hello);
    expect(hello.result.agentCapabilities).toEqual({
      loadSession: true,
      sessionCapabilities: { resume: {} },
    });
  });

  it("a session opens in the lender's copy without borrower programs or metadata", () => {
    const paths = new PathMap("/lender/worktrees/s1");
    const message = {
      id: 2,
      method: "session/new",
      params: {
        cwd: "C:\\code\\app",
        mcpServers: [{ name: "x", command: "run-me" }],
        additionalDirectories: ["C:\\other"],
        _meta: { claudeCode: { options: { executable: "run-me" } } },
      },
    };
    paths.toLender(message);
    expect(message.params).toEqual({ cwd: "/lender/worktrees/s1", mcpServers: [] });
  });

  it("the tool is not told it can use the borrower's files", () => {
    const paths = new PathMap("/lender/worktrees/s1");
    const message = {
      method: "initialize",
      params: {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: true }, terminal: true, _meta: {} },
        _meta: { borrower: true },
      },
    };
    paths.toLender(message);
    expect(message.params.clientCapabilities).toEqual({ _meta: {} });
    expect(message.params._meta).toBeUndefined();
  });

  it("asks a tool for the protocol where an answered prompt is a finished turn", () => {
    const message = { method: "initialize", params: { protocolVersion: 2, info: { name: "t3" }, clientInfo: { name: "t3" } } };
    new PathMap("/lender/worktrees/s1").toLender(message);
    expect(message.params).toEqual({ protocolVersion: 1, info: { name: "t3" }, clientInfo: { name: "t3" } });
  });

  it("strips _meta from prompts too", () => {
    const paths = new PathMap("/lender/worktrees/s1");
    const message = { method: "session/prompt", params: { sessionId: "s", prompt: [], _meta: { x: 1 } } };
    paths.toLender(message);
    expect(message.params._meta).toBeUndefined();
  });

  it("paths are swapped both ways across operating systems", () => {
    const paths = new PathMap("/lender/worktrees/s1");
    paths.toLender({ method: "session/new", params: { cwd: "C:\\code\\app\\" } });

    const prompt = {
      method: "session/prompt",
      params: {
        prompt: [
          { type: "resource_link", uri: "file:///C:/code/app/src/a.ts" },
          { type: "text", text: "fix C:\\code\\app\\b.ts" },
        ],
      },
    };
    paths.toLender(prompt);
    expect(prompt.params.prompt[0].uri).toBe("file:///lender/worktrees/s1/src/a.ts");
    expect(prompt.params.prompt[1].text).toBe("fix /lender/worktrees/s1/b.ts");

    const update = { method: "session/update", params: { path: "/lender/worktrees/s1/src/a.ts" } };
    paths.toBorrower(update);
    expect(update.params.path).toBe("C:\\code\\app\\src\\a.ts");
  });

  it("maps a Unix borrower to a Windows lender with valid file URIs", () => {
    const paths = new PathMap("C:\\Users\\lee\\worktrees\\s1");
    const open = { method: "session/new", params: { cwd: "/Users/bo/My App" } };
    paths.toLender(open);
    expect(open.params.cwd).toBe("C:\\Users\\lee\\worktrees\\s1");

    const update = {
      method: "session/update",
      params: {
        path: "file:///C:/Users/lee/worktrees/s1/src/a.ts",
        text: "see C:\\Users\\lee\\worktrees\\s1\\src\\b.ts",
      },
    };
    paths.toBorrower(update);
    expect(update.params.path).toBe("file:///Users/bo/My%20App/src/a.ts");
    expect(update.params.text).toBe("see /Users/bo/My App/src/b.ts");

    const prompt = {
      method: "session/prompt",
      params: { prompt: [{ type: "text", text: "open file:///Users/bo/My%20App/src/a.ts" }] },
    };
    paths.toLender(prompt);
    expect(prompt.params.prompt[0].text).toBe("open file:///C:/Users/lee/worktrees/s1/src/a.ts");
  });

  it("guards root folders, prefix collisions and Windows casing", () => {
    const root = new PathMap("/lender/worktrees/s1");
    root.toLender({ method: "session/new", params: { cwd: "/" } });
    const untouched = { method: "session/prompt", params: { prompt: [{ type: "text", text: "hello /a/b" }] } };
    root.toLender(untouched);
    expect(untouched.params.prompt[0].text).toBe("hello /a/b");

    const app = new PathMap("/lender/worktrees/s1");
    app.toLender({ method: "session/new", params: { cwd: "/app" } });
    const collisions = {
      method: "session/prompt",
      params: {
        prompt: [
          { type: "text", text: "https://example.com/app/v1 /app-legacy/x /app/src/a.ts /app.ts" },
        ],
      },
    };
    app.toLender(collisions);
    expect(collisions.params.prompt[0].text).toBe(
      "https://example.com/app/v1 /app-legacy/x /lender/worktrees/s1/src/a.ts /app.ts",
    );

    const win = new PathMap("/lender/worktrees/s1");
    win.toLender({ method: "session/new", params: { cwd: "C:\\Code\\App" } });
    const cased = {
      method: "session/prompt",
      params: {
        prompt: [
          {
            type: "text",
            text: "c:\\code\\app\\src\\a.ts file:///c:/code/app/src/b.ts",
          },
        ],
      },
    };
    win.toLender(cased);
    expect(cased.params.prompt[0].text).toBe(
      "/lender/worktrees/s1/src/a.ts file:///lender/worktrees/s1/src/b.ts",
    );
  });

  it("maps sibling files in a monorepo subfolder and object keys", () => {
    const paths = new PathMap("/tmp/worktrees/s1/apps/web", { lenderRoot: "/tmp/worktrees/s1" });
    paths.toLender({ method: "session/new", params: { cwd: "/Users/bo/app/apps/web" } });
    expect(paths.borrower).toBe("/Users/bo/app/apps/web");

    const update = { method: "session/update", params: { path: "/tmp/worktrees/s1/packages/shared/index.ts" } };
    paths.toBorrower(update);
    expect(update.params.path).toBe("/Users/bo/app/packages/shared/index.ts");

    const prompt = {
      method: "session/prompt",
      params: {
        files: { "/Users/bo/app/apps/web/a.ts": "edit /Users/bo/app/packages/shared/index.ts" },
      },
    };
    paths.toLender(prompt);
    expect(prompt.params.files).toEqual({
      "/tmp/worktrees/s1/apps/web/a.ts": "edit /tmp/worktrees/s1/packages/shared/index.ts",
    });
  });

  it("keeps rewriting when a resumed session has no cwd and on borrower responses", () => {
    const resumed = new PathMap("/lender/worktrees/s1", { borrower: "C:\\code\\app" });
    const open: { method: string; params: Record<string, unknown> } = {
      method: "session/resume",
      params: { sessionId: "s-1" },
    };
    resumed.toLender(open);
    expect(open.params.cwd).toBe("/lender/worktrees/s1");
    expect(resumed.borrower).toBe("C:\\code\\app");

    const prompt = {
      method: "session/prompt",
      params: { prompt: [{ type: "text", text: "C:\\code\\app\\f.ts" }] },
    };
    resumed.toLender(prompt);
    expect(prompt.params.prompt[0].text).toBe("/lender/worktrees/s1/f.ts");

    const response = {
      jsonrpc: "2.0",
      id: 4,
      result: { updatedInput: { path: "C:\\code\\app\\f.ts" } },
    };
    resumed.toLender(response);
    expect(response.result.updatedInput.path).toBe("/lender/worktrees/s1/f.ts");
  });
});

describe("ACP usage", () => {
  it("extracts usage and estimates USD like the Rust runner", () => {
    const line =
      '{"jsonrpc":"2.0","id":7,"result":{"stopReason":"end_turn","usage":{"inputTokens":100000,"outputTokens":10000,"cachedReadTokens":500000}}}';
    const usage = extractUsageFromLine(line)!;
    expect(usage.inputTokens).toBe(100_000);
    expect(usage.outputTokens).toBe(10_000);
    expect(usage.cachedTokens).toBe(500_000);
    expect(usage.cachedWriteTokens).toBe(0);
    expect(usage.thoughtTokens).toBe(0);
    // 0.30 + 0.15 + 0.15 = 0.60
    expect(usage.estimatedUsd).toBeCloseTo(0.6, 9);
  });

  it("counts Claude cache writes and prices Opus at Opus rates", () => {
    const response = {
      jsonrpc: "2.0",
      id: 7,
      result: {
        stopReason: "end_turn",
        usage: {
          cachedReadTokens: 42940,
          cachedWriteTokens: 43096,
          inputTokens: 4,
          outputTokens: 287,
          totalTokens: 86327,
        },
      },
    };
    const usage = extractUsage(response, { model: "claude-opus-5-5" })!;
    expect(usage.cachedWriteTokens).toBe(43096);
    expect(totalTokens(usage)).toBe(86327);
    // (4*4 + 287*20 + 42940*0.2 + 43096*5) / 1e6
    expect(usage.estimatedUsd).toBeCloseTo(0.229824, 9);

    const withBreakdown = {
      ...response,
      result: {
        ...response.result,
        _meta: {
          modelUsage: {
            "claude-opus-5-5": {
              inputTokens: 4,
              outputTokens: 287,
              cachedReadTokens: 42940,
              cachedWriteTokens: 43096,
            },
          },
        },
      },
    };
    const priced = extractUsage(withBreakdown)!;
    expect(priced.estimatedUsd).toBeCloseTo(0.229824, 9);
  });

  it("counts OpenCode thought tokens", () => {
    const usage = extractUsage({
      result: {
        usage: {
          cachedReadTokens: 39168,
          inputTokens: 13109,
          outputTokens: 226,
          thoughtTokens: 117,
          totalTokens: 52620,
        },
      },
    })!;
    expect(usage.thoughtTokens).toBe(117);
    expect(usage.cachedTokens).toBe(39168);
    expect(totalTokens(usage)).toBe(52620);
    expect(usage.estimatedUsd).toBeCloseTo(0.0544674, 9);
  });

  it("reads alternate names, _meta.usage and usage_update notifications", () => {
    const alternate = extractUsage({
      result: {
        usage: {
          input_tokens: 1000,
          output_tokens: 200,
          cache_read_input_tokens: 400,
          cacheCreationInputTokens: 300,
          reasoning_tokens: 50,
        },
      },
    })!;
    expect(alternate).toMatchObject({
      inputTokens: 1000,
      outputTokens: 200,
      cachedTokens: 400,
      cachedWriteTokens: 300,
      thoughtTokens: 50,
    });

    const meta = extractUsage({ result: { _meta: { usage: { inputTokens: 1000, outputTokens: 0 } } } })!;
    expect(meta.estimatedUsd).toBeCloseTo(0.003, 9);

    const update = extractUsage({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s",
        update: { sessionUpdate: "usage_update", used: 12000, size: 200000, cost: { amount: 0.25, currency: "USD" } },
      },
    })!;
    expect(update.estimatedUsd).toBe(0.25);
    expect(totalTokens(update)).toBe(0);
  });

  it("uses only finite non-negative reported costs and returns null for empty usage", () => {
    expect(extractUsage({ result: { usage: { inputTokens: 1_000_000, costUsd: 0.42 } } })!.estimatedUsd).toBe(0.42);
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -5]) {
      const usage = extractUsage({ result: { usage: { inputTokens: 1_000_000, costUsd: bad } } })!;
      expect(usage.estimatedUsd).toBeCloseTo(3, 9);
    }
    expect(extractUsage({ result: { usage: { inputTokens: 0, outputTokens: 0 } } })).toBeNull();
    expect(extractUsageFromLine("not json")).toBeNull();
    expect(extractUsage({ result: { stopReason: "end_turn" } })).toBeNull();
  });

  it("prices known Claude models and falls back to Sonnet rates", () => {
    expect(ratesForModel("claude-opus-5-5")).toMatchObject({ inputPerMillion: 4, outputPerMillion: 20, cacheReadPerMillion: 0.2, cacheWritePerMillion: 5 });
    expect(ratesForModel("opus")).toEqual(ratesForModel("claude-opus-5-5"));
    expect(ratesForModel("claude-opus-5").inputPerMillion).toBe(5);
    expect(ratesForModel("claude-opus-4-20250514").inputPerMillion).toBe(15);
    expect(ratesForModel("claude-opus-4-5-20251101").inputPerMillion).toBe(5);
    expect(ratesForModel("claude-fable-5-2[1m]").outputPerMillion).toBe(40);
    expect(ratesForModel("claude-sonnet-4-6").outputPerMillion).toBe(15);
    expect(ratesForModel("claude-haiku-4-5-20251001").outputPerMillion).toBe(5);
    expect(ratesForModel("claude-haiku-3-5").outputPerMillion).toBe(4);
    expect(ratesForModel("some-other-model").inputPerMillion).toBe(3);
    const million = { result: { usage: { inputTokens: 1_000_000, outputTokens: 1_000_000 } } };
    expect(extractUsage(million, { model: "claude-opus-5-5" })!.estimatedUsd).toBeCloseTo(24, 9);
    expect(extractUsage(million, { model: "claude-sonnet-5-5" })!.estimatedUsd).toBeCloseTo(12, 9);
    expect(extractUsage(million, { model: "claude-haiku-5-5" })!.estimatedUsd).toBeCloseTo(0.6, 9);
    expect(extractUsage({ result: { usage: { inputTokens: 1000, costUsd: 0 } } })!.estimatedUsd).toBe(0);

    const mixed = {
      result: {
        usage: { inputTokens: 1_000_000, outputTokens: 0 },
        _meta: {
          modelUsage: {
            "claude-opus-5-5": { inputTokens: 1_000_000 },
            "claude-haiku-5-5": { outputTokens: 1_000_000 },
          },
        },
      },
    };
    expect(extractUsage(mixed, { model: "claude-opus-5-5" })!.estimatedUsd).toBeCloseTo(4.5, 9);

    const onlyBreakdown = extractUsage({
      result: { usage: { modelUsage: { "claude-opus-5-5": { inputTokens: 1000 } } } },
    })!;
    expect(onlyBreakdown.inputTokens).toBe(1000);
    expect(onlyBreakdown.estimatedUsd).toBeCloseTo(0.004, 9);
  });
});
