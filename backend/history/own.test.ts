import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { GrantTicket } from "../types";
import type { LenderFrame } from "../wire";
import { OwnSession, OwnTurns } from "./own";

let folder: string;
let now = 1_000;
let own: OwnTurns;
const ticket = { grantId: "g", displayName: "Ana's Claude", lenderName: "Ana", lenderNodeId: "ana" } as GrantTicket;
const all = { grantId: null, wasted: false, skip: 0, limit: 50 };
const line = (value: unknown) => ({ type: "acpJsonRpc" as const, line: JSON.stringify({ jsonrpc: "2.0", ...(value as object) }) });
const quota = {} as Extract<LenderFrame, { type: "quotaUpdate" }>["quota"];

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "tokenshare-own-"));
  own = await OwnTurns.open(folder, { now: () => now });
});
afterEach(async () => {
  await own.close();
  await rm(folder, { recursive: true, force: true });
});

function open() {
  const session = new OwnSession(own);
  session.connected(now, false);
  session.answered(now, true, undefined);
  session.opened(ticket);
  session.sent({ ...line({ id: 1, method: "session/new", params: { cwd: "C:\\code\\my-site" } }), subfolder: null });
  return session;
}
const ask = (session: OwnSession, id: number) =>
  session.sent({ ...line({ id, method: "session/prompt", params: { prompt: [{ type: "text", text: "very secret words" }] } }), subfolder: null });

describe("your own turns on friends' tools", () => {
  it("keeps what each came to, and never what was said", async () => {
    const session = open();
    ask(session, 2);
    now += 5_000;
    session.received(line({ method: "session/update", params: { update: { text: "more secret words" } } }));
    session.received({ type: "quotaUpdate", quota, turn: { usd: 1.5, tokens: 900, steps: 4, end: "done", why: null, model: "opus" } });
    session.received(line({ id: 2, result: { stopReason: "end_turn" } }));
    ask(session, 3);
    session.ended(false, "The connection closed.");
    await own.close();
    const again = await OwnTurns.open(folder, { now: () => now });
    expect(again.list(all)).toMatchObject({ all: 2, failed: 1, usd: 1.5 });
    expect(again.list(all).turns.find((turn) => turn.end === "done")).toMatchObject({ project: "my-site", ms: 5_000, usd: 1.5, model: "opus", steps: [{ what: "connect" }, { what: "answer" }] });
    expect(again.list({ ...all, wasted: true }).turns).toMatchObject([{ why: "connection", error: "The connection closed.", usd: null }]);
    expect(await readFile(join(folder, "history", "own.jsonl"), "utf8")).not.toContain("secret");
  });

  it("doesn't know the cost from an older app, and says so with a null", () => {
    const session = open();
    ask(session, 2);
    session.received({ type: "quotaUpdate", quota, turn: null });
    session.received(line({ id: 2, error: { code: -1, message: "The plan is empty." } }));
    expect(own.list(all).turns).toMatchObject([{ end: "failed", usd: null, error: "The plan is empty." }]);
  });

  it("makes one line of tries that keep failing the same way", () => {
    for (let i = 0; i < 4; i++) {
      now += 1_000;
      new OwnSession(own).failed(ticket, now, false, "Can't reach Ana's computer.");
    }
    expect(own.list(all).turns).toMatchObject([{ kind: "open", times: 4, why: "connection", steps: [{ what: "connect", ok: false }] }]);
  });

  it("counts a turn whose changes never came back as failed", () => {
    const session = open();
    ask(session, 2);
    session.received(line({ id: 2, result: { stopReason: "end_turn" } }));
    session.sent({ type: "syncAfterPrompt", shadowRef: "refs/x", acpSessionId: null } as never);
    session.received({ type: "syncAck", ok: false, newCommitOid: null, error: "The push was refused." });
    expect(own.list(all).turns).toMatchObject([{ end: "failed", why: "notSentBack", error: "The push was refused." }]);
  });
});
