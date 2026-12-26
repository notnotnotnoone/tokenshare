// A stand-in AI tool that speaks ACP over stdin and stdout, for tests. It spends no real quota.
//
// A prompt is one command per line:
//   write <file> <text>   writes the file inside the session's folder
//   read <file>           answers with the file's contents, or "(missing)"
//   git <args>            runs git in the session's folder
//   cwd                   answers with the session's folder
//   fail <why>            answers the prompt with an error
//   hang                  reports what it cost so far, and never answers
//   anything else         is echoed back
// FAKE_COST_USD sets what each turn reports as its cost (default 0.25).
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

const sessions = new Map();
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");

function run(line, cwd) {
  const [command, file, ...rest] = line.split(" ");
  if (command === "write" && file) {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), rest.join(" ") + "\n");
    return `wrote ${file}`;
  }
  if (command === "read" && file) {
    try {
      return readFileSync(join(cwd, file), "utf8");
    } catch {
      return "(missing)";
    }
  }
  if (command === "git") {
    const done = spawnSync("git", line.split(" ").slice(1), { cwd, encoding: "utf8" });
    return done.status === 0 ? `git ok ${done.stdout}` : `git failed ${done.stderr}`;
  }
  if (command === "cwd") return cwd;
  return `you said: ${line}`;
}

createInterface({ input: process.stdin }).on("line", (raw) => {
  let message;
  try {
    message = JSON.parse(raw);
  } catch {
    return;
  }
  const { id, method, params = {} } = message;
  if (method === undefined || id === undefined) return;
  if (method === "initialize") {
    send({
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, resume: {} } },
        authMethods: [],
        received: params.clientCapabilities ?? null,
      },
    });
  } else if (method === "session/new") {
    const sessionId = `fake-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    sessions.set(sessionId, params.cwd);
    send({ id, result: { sessionId, opened: params } });
  } else if (method === "session/load" || method === "session/resume") {
    sessions.set(params.sessionId, params.cwd);
    send({ id, result: {} });
  } else if (method === "session/prompt") {
    const cwd = sessions.get(params.sessionId);
    if (!cwd) return send({ id, error: { code: -32602, message: "No such session" } });
    const text = (params.prompt ?? []).map((part) => part.text ?? "").join("\n");
    if (/^fail /m.test(text)) return send({ id, error: { code: -32603, message: text.split("fail ")[1] } });
    if (/^hang$/m.test(text)) {
      const update = { sessionUpdate: "usage_update", used: 10, size: 100, cost: { amount: 0.4, currency: "USD" } };
      return send({ method: "session/update", params: { sessionId: params.sessionId, update } });
    }
    for (const line of text.split("\n").filter(Boolean)) {
      send({
        method: "session/update",
        params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: run(line, cwd) } },
        },
      });
    }
    const costUsd = Number(process.env.FAKE_COST_USD ?? 0.25);
    send({ id, result: { stopReason: "end_turn", usage: { inputTokens: 1000, outputTokens: 500, costUsd } } });
  } else if (method.startsWith("session/")) {
    send({ id, result: {} });
  } else {
    send({ id, error: { code: -32601, message: "Method not found" } });
  }
});
process.stdin.on("end", () => process.exit(0));
