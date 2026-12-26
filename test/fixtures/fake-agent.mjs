// A stand-in AI tool that speaks ACP over stdin and stdout, for tests. It spends no real quota.
//
// A prompt is one command per line:
//   write <file> <text>   writes the file inside the session's folder
//   read <file>           answers with the file's contents, or "(missing)"
//   git <args>            runs git in the session's folder
//   cwd                   answers with the session's folder
//   fail <why>            answers the prompt with an error
//   hang                  reports what it cost so far, and only answers once it is cancelled
//   deaf                  the same, and doesn't answer then either
//   run <command>         reports a command step with some output, without running anything
//   break <command>       the same, but it fails
//   edit <file> <text>    writes the file and reports the change as a diff
//   draw <file>           writes a small PNG, without saying so
//   look <file>           reports reading the file, without what is in it, as Codex does
//   see <file>            reports reading the file, with the picture in the result, as Claude does
//   shot                  reports a screenshot that is in no file
//   anything else         is echoed back
// FAKE_COST_USD sets what each turn reports as its cost (default 0.25).
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
let calls = 0;
const sessions = new Map();
const hanging = new Map();
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");

/** The steps a real tool would report. */
function steps(line, cwd, sessionId) {
  const [command, file, ...rest] = line.split(" ");
  const said = line.slice(command.length + 1);
  const update = (fields) => send({ method: "session/update", params: { sessionId, update: fields } });
  const toolCallId = `call-${++calls}`;
  const start = (fields) => update({ sessionUpdate: "tool_call", toolCallId, status: "pending", ...fields });
  const end = (fields) => update({ sessionUpdate: "tool_call_update", toolCallId, status: "completed", ...fields });
  const path = file ? join(cwd, file) : cwd;
  const image = [{ type: "image", source: { type: "base64", media_type: "image/png", data: PNG } }];
  const shown = [{ type: "content", content: { type: "image", data: PNG, mimeType: "image/png" } }];
  if (command === "run" || command === "break") {
    start({ kind: "execute", title: said, rawInput: { command: said, description: "Try something" } });
    const text = "```console\nran in " + cwd + "\n```";
    end({ status: command === "run" ? "completed" : "failed", content: [{ type: "content", content: { type: "text", text } }] });
  } else if (command === "edit") {
    const text = rest.join(" ") + "\n";
    start({ kind: "edit", title: `Edit ${file}`, locations: [{ path }], rawInput: { file_path: path }, content: [{ type: "diff", path, oldText: null, newText: text }] });
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    end({});
  } else if (command === "draw") {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, Buffer.from(PNG, "base64"));
  } else if (command === "look" || command === "see") {
    start({ kind: "read", title: `Read ${file}`, locations: [{ path, line: 1 }], rawInput: { file_path: path } });
    end(command === "see" ? { rawOutput: image, content: shown } : {});
  } else if (command === "shot") {
    start({ kind: "other", title: "Take a screenshot", rawInput: {} });
    end({ rawOutput: image, content: shown });
  } else return false;
  return true;
}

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
  if (method === "session/cancel" && hanging.has(params.sessionId)) {
    send({ id: hanging.get(params.sessionId), result: { stopReason: "cancelled" } });
    hanging.delete(params.sessionId);
  }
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
    const wait = /^(?:hang|deaf)$/m.test(text);
    if (wait) {
      if (/^hang$/m.test(text)) hanging.set(params.sessionId, id);
      const update = { sessionUpdate: "usage_update", used: 10, size: 100, cost: { amount: 0.4, currency: "USD" } };
      send({ method: "session/update", params: { sessionId: params.sessionId, update } });
    }
    for (const line of text.split("\n").filter((one) => one && one !== "hang" && one !== "deaf")) {
      if (steps(line, cwd, params.sessionId)) continue;
      send({
        method: "session/update",
        params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: run(line, cwd) } },
        },
      });
    }
    if (wait) return;
    const costUsd = Number(process.env.FAKE_COST_USD ?? 0.25);
    send({ id, result: { stopReason: "end_turn", usage: { inputTokens: 1000, outputTokens: 500, costUsd } } });
  } else if (method.startsWith("session/")) {
    send({ id, result: {} });
  } else {
    send({ id, error: { code: -32601, message: "Method not found" } });
  }
});
process.stdin.on("end", () => process.exit(0));
