// The Squad front on its own: a made-up daemon says who to try, and made-up people answer.
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { keyPath, localKey } from "../daemon/key";
import { silentLog } from "../log";
import { sleep } from "../util";
import type { ShimRunOptions } from "./main";
import { runSquad } from "./squad";

type Json = Record<string, any>;
/** "hang" never answers. "leave" ends the connection. Nothing means the usual answer. */
type Reply = { result?: unknown; error?: Json } | "hang" | "leave" | undefined;
type Act = (message: Json, say: (message: Json) => void) => Reply;

let dataDir: string;
const cleanups: Array<() => unknown> = [];
beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "tokenshare-squad-"));
  await localKey(dataDir);
});
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
  await rm(dataDir, { recursive: true, force: true });
});

const refused = (message: string) => ({ error: { code: -32029, message, data: { started: false } } });
/** Answers one kind of request in its own way. */
const when = (method: string, reply: Reply): Act => (message) => (message.method === method ? reply : undefined);
const had = (name: string, over: Json = {}) => ({ "squad-1": { entry: `ts-from-${name}`, name, inner: "old-id", started: true, why: null, ...over } });

function lines(from: PassThrough, take: (message: Json) => void): void {
  let rest = "";
  from.on("data", (chunk) => {
    rest += chunk;
    for (let at = rest.indexOf("\n"); at >= 0; at = rest.indexOf("\n")) {
      const line = rest.slice(0, at);
      rest = rest.slice(at + 1);
      take(JSON.parse(line));
    }
  });
}

/** `friends` is who there is, best first. */
async function squad(friends: Record<string, Act | null>, { chats = {}, others = [] }: { chats?: Record<string, Json>; others?: Json[] } = {}) {
  const got: Record<string, Json[]> = Object.fromEntries(Object.keys(friends).map((name) => [name, []]));
  const asked: Json[] = [];
  const daemon = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const message = JSON.parse(body) as Json;
    asked.push(message);
    let ok: unknown = null;
    if (message.do === "squadPick") {
      const name = Object.keys(friends).find((one) => !message.skip.includes(one));
      ok = name ? { pick: { grantId: name, name }, others: [] } : { pick: null, others };
    } else if (message.do === "squadNote") {
      const { thread, grantId, inner, started } = message;
      chats[thread] = { entry: `ts-from-${grantId}`, name: grantId, inner, started, why: null };
      ok = { share: grantId === "Cy" };
    } else if (message.do === "squadFind") ok = chats[message.thread] ?? null;
    response.end(JSON.stringify({ ok }));
  });
  await new Promise<void>((done) => daemon.listen(0, "127.0.0.1", done));
  cleanups.push(() => new Promise((done) => (daemon.close(done), daemon.closeAllConnections())));

  /** Stands in for an ordinary connector session with one person. */
  const run = ({ args, io, plain }: ShimRunOptions): Promise<number> => {
    expect(plain).toBe(true);
    const name = args.grant.replace("ts-from-", "");
    return new Promise((done) => {
      const say = (message: Json) => void io.output.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
      io.input.on("end", () => done(0));
      lines(io.input as PassThrough, (message) => {
        got[name].push(message);
        const reply = friends[name]?.(message, say);
        const { id, method, params } = message;
        if (reply === "hang" || method === undefined || id === undefined) return;
        if (reply === "leave") return done(1);
        if (reply) return say({ id, ...reply });
        if (method === "session/new") return say({ id, result: { sessionId: `real-${name}`, models: ["m"] } });
        if (method !== "session/prompt") return say({ id, result: {} });
        say({ method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `hi from ${name}` } } } });
        say({ id, result: { stopReason: "end_turn" } });
      });
    });
  };

  const start = (client = "t3-code") => {
    const input = new PassThrough();
    const output = new PassThrough();
    const out: Json[] = [];
    lines(output, (message) => out.push(message));
    const args = { grant: "squad-tool-1", daemonUrl: `http://127.0.0.1:${(daemon.address() as AddressInfo).port}`, noGitSync: true };
    const code = runSquad({ args, io: { input, output, error: new PassThrough() }, dataDir, log: silentLog }, run);
    cleanups.push(() => void input.end());
    let last = 0;
    const send = (message: Json) => void input.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    const ask = async (method: string, params: Json = {}): Promise<Json> => {
      const id = ++last;
      send({ id, method, params });
      for (let i = 0; i < 1000; i++) {
        const found = out.find((one) => one.id === id && !one.method);
        if (found) return found;
        await sleep(5);
      }
      throw new Error(`No answer to ${method}`);
    };
    const hello = () => ask("initialize", { clientInfo: { name: client } });
    return {
      ask, send, out, code,
      end: () => void input.end(),
      text: () => out.map((one) => (one.method === "session/update" ? (one.params.update.content?.text ?? "") : "")).join(""),
      open: async () => (await hello(), ask("session/new", { cwd: "/p", mcpServers: [] })),
      load: async (sessionId: string) => (await hello(), ask("session/load", { sessionId, cwd: "/p" })),
      prompt: (sessionId: string, text = "go") => ask("session/prompt", { sessionId, prompt: [{ type: "text", text }] }),
    };
  };
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 1000 && !check(); i++) await sleep(5);
    expect(check()).toBe(true);
  };
  return { got, asked, chats, start, until, prompts: (name: string) => got[name].filter((one) => one.method === "session/prompt") };
}

describe("a new chat from the Squad entry", () => {
  it("opens with the first pick under an id of its own, says who has it, and stays there", async () => {
    const { got, asked, chats, start, prompts } = await squad({ Ana: null, Cy: null });
    const t3 = start();
    const { result } = await t3.open();
    const id = result.sessionId as string;
    expect(id).toMatch(/^squad-[0-9a-f]{32}$/);
    expect(result.models).toEqual(["m"]);
    expect(chats[id]).toMatchObject({ name: "Ana", inner: "real-Ana", started: false });

    expect((await t3.prompt(id)).result).toEqual({ stopReason: "end_turn" });
    expect(chats[id].started).toBe(true);
    expect(t3.text()).toBe("**TokenShare:** Ana has this chat.\n\nhi from Ana");
    // T3 Code never sees their id for it, and they never see ours.
    expect(JSON.stringify(t3.out)).not.toContain("real-Ana");
    expect(JSON.stringify(got.Ana)).not.toContain(id);

    await t3.prompt(id, "again");
    expect(prompts("Ana")).toHaveLength(2);
    expect(got.Cy).toEqual([]);
    expect(asked.filter((one) => one.do === "squadPick")).toHaveLength(1);
    expect(t3.text().match(/has this chat/g)).toHaveLength(1);
    t3.end();
    expect(await t3.code).toBe(0);
  });

  it("tries the next person when one doesn't open, and says when they can read it", async () => {
    const { start } = await squad({ Ana: when("initialize", refused("Can't reach Ana's computer.")), Cy: null });
    const t3 = start();
    await t3.prompt((await t3.open()).result.sessionId);
    expect(t3.text()).toBe("**TokenShare:** Cy has this chat. (Ana couldn't take it.) They can read it in TokenShare.\n\nhi from Cy");
  });

  it("moves a first message on when it was refused before it started, with the model already picked", async () => {
    const { got, chats, start, prompts } = await squad({ Ana: when("session/prompt", refused("Still working on something else.")), Cy: null });
    const t3 = start();
    const id = (await t3.open()).result.sessionId;
    await t3.ask("session/set_model", { sessionId: id, modelId: "big" });
    expect((await t3.prompt(id)).result).toEqual({ stopReason: "end_turn" });
    expect(got.Cy.map((one) => one.method)).toEqual(["initialize", "session/new", "session/set_model", "session/prompt"]);
    expect(got.Cy[2].params).toEqual({ sessionId: "real-Cy", modelId: "big" });
    expect(chats[id]).toMatchObject({ name: "Cy", inner: "real-Cy", started: true });
    expect(prompts("Ana")).toHaveLength(1);
  });

  it("skips someone who can't use the model already picked", async () => {
    const { chats, start } = await squad({
      Ana: when("session/prompt", refused("Busy.")),
      Cy: when("session/set_model", { error: { code: -32602, message: "No such model" } }),
      Di: null,
    });
    const t3 = start();
    const id = (await t3.open()).result.sessionId;
    await t3.ask("session/set_model", { sessionId: id, modelId: "big" });
    await t3.prompt(id);
    expect(chats[id].name).toBe("Di");
    expect(t3.text()).toContain("Ana and Cy couldn't take it.");
  });

  it("never sends a message to a second person once the first may have started on it", async () => {
    const { got, chats, start } = await squad({
      Ana: when("session/prompt", { error: { code: -32029, message: "The connection closed.", data: { started: true } } }),
      Cy: null,
    });
    const t3 = start();
    const id = (await t3.open()).result.sessionId;
    expect((await t3.prompt(id)).error).toEqual({ code: -32029, message: "The connection closed." });
    expect(got.Cy).toEqual([]);
    expect(chats[id]).toMatchObject({ name: "Ana", started: true });
  });

  it("finds someone again when the connection goes before the first message", async () => {
    let left = false;
    const { got, start, until } = await squad({
      Ana: (message) => {
        if (message.method !== "session/set_mode" || left) return undefined;
        left = true;
        return "leave";
      },
    });
    const t3 = start();
    const id = (await t3.open()).result.sessionId;
    t3.send({ id: 99, method: "session/set_mode", params: { sessionId: id, modeId: "x" } });
    await until(() => left);
    await sleep(30);
    expect((await t3.prompt(id)).result).toEqual({ stopReason: "end_turn" });
    expect(got.Ana.filter((one) => one.method === "session/new")).toHaveLength(2);
  });

  it("cancels a first message that is still looking for someone", async () => {
    let answer!: () => void;
    const { got, start, until, prompts } = await squad({
      Ana: when("session/prompt", refused("Busy.")),
      Cy: (message, say) => {
        if (message.method !== "session/new") return undefined;
        answer = () => say({ id: message.id, result: { sessionId: "real-Cy" } });
        return "hang";
      },
    });
    const t3 = start();
    const id = (await t3.open()).result.sessionId;
    const reply = t3.prompt(id);
    await until(() => got.Cy.some((one) => one.method === "session/new"));
    t3.send({ method: "session/cancel", params: { sessionId: id } });
    await sleep(20);
    answer();
    expect((await reply).result).toEqual({ stopReason: "cancelled" });
    expect(prompts("Cy")).toHaveLength(0);
  });

  it("doesn't move a first message on once it was given up on", async () => {
    let refuse!: () => void;
    const { start, until, prompts, chats } = await squad({
      Ana: (message, say) => {
        if (message.method !== "session/prompt") return undefined;
        refuse = () => say({ id: message.id, ...refused("Nothing left.") });
        return "hang";
      },
      Cy: null,
    });
    const t3 = start();
    const id = (await t3.open()).result.sessionId;
    const reply = t3.prompt(id);
    await until(() => prompts("Ana").length === 1);
    t3.send({ method: "session/cancel", params: { sessionId: id } });
    await sleep(20);
    refuse();
    expect((await reply).result).toEqual({ stopReason: "cancelled" });
    await until(() => chats[id].started === false);
    expect(prompts("Cy")).toEqual([]);
  });

  it("passes on giving up on a running message, and answers to what the tool asks", async () => {
    const { got, start, until } = await squad({
      Ana: (message, say) => {
        if (message.method === "session/cancel") say({ id: 3, result: { stopReason: "cancelled" } });
        if (message.method !== "session/prompt") return undefined;
        say({ id: 7, method: "session/request_permission", params: { sessionId: message.params.sessionId, options: [] } });
        return "hang";
      },
    });
    const t3 = start();
    const id = (await t3.open()).result.sessionId;
    const reply = t3.prompt(id);
    const question = () => t3.out.find((one) => one.method === "session/request_permission");
    await until(() => !!question());
    expect(question()!.params.sessionId).toBe(id);
    t3.send({ id: 7, result: { outcome: "selected" } });
    t3.send({ method: "session/cancel", params: { sessionId: id } });
    expect((await reply).result).toEqual({ stopReason: "cancelled" });
    expect(got.Ana.find((one) => one.id === 7)).toMatchObject({ result: { outcome: "selected" } });
    expect(got.Ana.find((one) => one.method === "session/cancel")!.params.sessionId).toBe("real-Ana");
  });
});

describe("when nobody can take a chat", () => {
  it("stops and says why, without anything being sent", async () => {
    const { chats, start } = await squad({}, { others: [{ name: "Ana", why: "is offline" }, { name: "Cy", why: "has nothing left for you" }] });
    const t3 = start();
    const id = (await t3.open()).result.sessionId;
    expect((await t3.prompt(id)).result).toEqual({ stopReason: "end_turn" });
    expect(t3.text()).toContain(
      "Nobody in your squad can take this chat right now. Nothing was sent, and your own plan wasn't used.\n\n- Ana is offline.\n- Cy has nothing left for you.",
    );
    expect(chats).toEqual({});
    expect(await t3.code).toBe(1);
  });

  it("starts that chat afresh when it is opened again", async () => {
    const { chats, start } = await squad({ Ana: null });
    const t3 = start();
    await t3.load("squad-new-1");
    expect((await t3.prompt("squad-new-1")).result).toEqual({ stopReason: "end_turn" });
    expect(chats["squad-new-1"]).toMatchObject({ name: "Ana", started: true });
  });

  it("says who refused the first message, and leaves the chat free for anyone", async () => {
    const { chats, start } = await squad({ Ana: when("session/prompt", refused("You have used up your share.")) });
    const t3 = start();
    const id = (await t3.open()).result.sessionId;
    await t3.prompt(id);
    expect(t3.text()).toContain("- Ana: You have used up your share.");
    expect(chats[id].started).toBe(false);
  });

  it("says TokenShare has to be open", async () => {
    const { start } = await squad({});
    await rm(keyPath(dataDir));
    const t3 = start();
    await t3.prompt((await t3.open()).result.sessionId);
    expect(t3.text()).toMatch(/TokenShare hasn't made its local key yet/);
    expect(await t3.code).toBe(1);
  });
});

describe("opening an old Squad chat", () => {
  it("goes back to whoever had it, even if someone else has more", async () => {
    const { got, asked, start, prompts } = await squad({ Ana: null, Cy: null }, { chats: had("Cy") });
    const t3 = start();
    await t3.load("squad-1");
    expect(got.Cy[1]).toMatchObject({ method: "session/load", params: { sessionId: "old-id", cwd: "/p" } });
    await t3.prompt("squad-1");
    expect(prompts("Cy")[0].params.sessionId).toBe("old-id");
    expect(t3.text()).toBe("hi from Cy");
    expect(got.Ana).toEqual([]);
    expect(asked.some((one) => one.do === "squadPick")).toBe(false);
  });

  it("shows its old messages before saying it is open", async () => {
    const replay: Act = (message, say) => {
      if (message.method === "session/load") say({ method: "session/update", params: { sessionId: "old-id", update: { sessionUpdate: "user_message_chunk" } } });
      return undefined;
    };
    const { start } = await squad({ Cy: replay }, { chats: had("Cy") });
    const t3 = start();
    const { id } = await t3.load("squad-1");
    expect(t3.out.map((one) => one.method ?? one.id)).toEqual([1, "session/update", id]);
    expect(t3.out[1].params.sessionId).toBe("squad-1");
  });

  it.each([
    ["they can't be reached", had("Cy"), "Cy has this chat, so it can't go on without them. Can't reach Cy."],
    ["they stopped sharing", had("Cy", { why: "Cy isn't sharing any more." }), "Cy isn't sharing any more."],
    ["nobody knows who had it", {}, "TokenShare doesn't know who has this chat any more."],
  ])("never hands it to someone else when %s", async (_, chats, said) => {
    const { got, start } = await squad({ Ana: null, Cy: () => refused("Can't reach Cy.") }, { chats });
    const t3 = start();
    // Not an error: T3 Code would answer that by quietly starting a new chat, with whoever is best now.
    expect((await t3.load("squad-1")).error).toBeUndefined();
    await t3.prompt("squad-1");
    expect(t3.text()).toContain(said);
    expect(got.Ana).toEqual([]);
  });
});

describe("outside a chat, like naming one", () => {
  it("adds nothing to what the tool says, and isn't remembered", async () => {
    const { chats, start } = await squad({ Ana: null });
    const t3 = start("t3-code-git-text");
    await t3.prompt((await t3.open()).result.sessionId);
    expect(t3.text()).toBe("hi from Ana");
    expect(chats).toEqual({});
  });

  it("fails outright when nobody can", async () => {
    const { start } = await squad({}, { others: [{ name: "Ana", why: "is offline" }] });
    const t3 = start("t3-code-git-text");
    expect((await t3.open()).error.message).toContain("- Ana is offline.");
    expect(await t3.code).toBe(1);
  });
});
