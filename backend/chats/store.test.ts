import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Log } from "../log";
import { cleaner } from "./clean";
import { Chats, KEEP_DAYS } from "./store";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const DAY = 24 * 60 * 60_000;
const ROOT = process.platform === "win32" ? "C:\\copies\\sess-1" : "/copies/sess-1";
const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

async function setup() {
  const dir = await fs.mkdtemp(join(tmpdir(), "ts-chats-"));
  dirs.push(dir);
  const clock = { now: 1_800_000_000_000 };
  const lines: string[] = [];
  const say = (message: string, error?: unknown) => void lines.push(`${message} ${error ?? ""}`);
  const log: Log = { info: say, warn: say, error: say };
  const open = (more = {}) => Chats.open(dir, { background: false, now: () => clock.now, log, ...more });
  return { dir, clock, lines, open };
}

const start = (prompt: string | unknown[], more = {}) => ({
  who: "friend",
  thread: "thread-1",
  name: "Sam",
  tool: "Claude",
  project: "app",
  model: null,
  turnId: "turn-1",
  roots: [ROOT],
  prompt: typeof prompt === "string" ? [{ type: "text", text: prompt }] : prompt,
  ...more,
});
const update = (fields: Record<string, unknown>) => ({ method: "session/update", params: { sessionId: "thread-1", update: fields } });
const said = (text: string) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });

describe("friends' chats", () => {
  it("keeps nothing until they have said yes", async () => {
    const { dir, open } = await setup();
    const chats = await open();
    expect(await chats.begin(start("hello"))).toBeNull();
    await chats.hear("friend", { share: false, at: 0 });
    expect(await chats.begin(start("hello"))).toBeNull();
    await chats.save();
    expect(chats.list()).toEqual([]);
    await expect(fs.readdir(join(dir, "chats"))).rejects.toThrow();
  });

  it("writes down messages, steps, diffs, pictures and the end, and reads them back", async () => {
    const { clock, open } = await setup();
    let chats = await open();
    await chats.hear("friend", { share: true, at: 1 });
    const turn = (await chats.begin(start("Fix the login\nplease")))!;
    expect(chats.list()[0]).toMatchObject({ title: "Fix the login", name: "Sam", running: { now: "Starting" } });
    turn.observe(said("On "));
    turn.observe(said("it.\nLooking"));
    turn.observe(update({ sessionUpdate: "tool_call", toolCallId: "a", kind: "execute", title: "npm test", rawInput: { command: `cd ${ROOT} && npm test`, description: "Run the tests" } }));
    expect(chats.list()[0].running?.now).toBe("Running cd . && npm test");
    clock.now += 2000;
    const path = join(ROOT, "src", "a.ts");
    turn.observe(update({ sessionUpdate: "tool_call_update", toolCallId: "a", status: "failed", content: [{ type: "content", content: { type: "text", text: `\`\`\`console\n\u001b[31mbad\u001b[0m ${path}\n\`\`\`` } }] }));
    turn.observe(update({ sessionUpdate: "tool_call", toolCallId: "b", kind: "edit", title: "Edit", locations: [{ path }], content: [{ type: "diff", path, oldText: "1", newText: "2" }] }));
    turn.observe(update({ sessionUpdate: "tool_call_update", toolCallId: "b", status: "completed" }), [{ type: "image/png", data: PNG }]);
    turn.usd(0.3);
    expect(chats.withTurn("turn-1")?.usd).toBe(0.3);
    turn.end("done", null, 0.5);
    await chats.close();

    chats = await open();
    const page = await chats.read(chats.list()[0].id, null, 0);
    expect(page.chat).toMatchObject({ usd: 0.5, turns: 1, running: null });
    const shown = join("src", "a.ts");
    expect(page.items).toMatchObject([
      { kind: "asked", text: "Fix the login\nplease" },
      { kind: "said", text: "On it.\nLooking" },
      { kind: "step", what: "execute", title: "Run the tests", command: "cd . && npm test", output: `bad ${shown}`, status: "failed", ms: 2000 },
      { kind: "step", what: "edit", diffs: [{ path: shown, before: "1", after: "2" }], status: "done" },
      { kind: "ended", end: "done", usd: 0.5 },
    ]);
    const step = page.items[3];
    const picture = step.kind === "step" ? step.pictures[0] : null;
    expect(await chats.picture(page.chat.id, picture!.id)).toEqual({ type: "image/png", data: PNG.toString("base64") });
    await expect(chats.picture(page.chat.id, "../../state.json")).rejects.toThrow();
    // Only what is new, once you have the rest.
    expect((await chats.read(page.chat.id, page.epoch, page.rev)).items).toEqual([]);
    expect((await chats.read(page.chat.id, "older", page.rev)).items).toHaveLength(5);
  });

  it("goes on in the same chat after a restart, but never mixes up two friends", async () => {
    const { open } = await setup();
    let chats = await open();
    await chats.hear("friend", { share: true, at: 1 });
    await chats.begin(start("one"));
    await chats.close();
    chats = await open();
    await chats.hear("friend", { share: true, at: 1 });
    await chats.hear("other", { share: true, at: 1 });
    (await chats.begin(start("two", { turnId: "turn-2" })))!.end("done", null, 1);
    await chats.begin(start("three", { who: "other", turnId: "turn-3" }));
    expect(chats.list()).toHaveLength(2);
    const mine = chats.list().find((one) => one.who === "friend")!;
    const { items } = await chats.read(mine.id, null, 0);
    expect(items.map((item) => (item.kind === "asked" ? item.text : item.kind === "ended" ? item.why : item.kind))).toEqual(["one", "appClosed", "two", null]);
  });

  it("deletes everything and stops at once when they turn it off, also during a turn", async () => {
    const { dir, open } = await setup();
    const chats = await open();
    await chats.hear("friend", { share: true, at: 5 });
    const turn = (await chats.begin(start("a secret plan")))!;
    turn.observe(update({ sessionUpdate: "tool_call", toolCallId: "a", kind: "other", title: "x" }));
    turn.observe(update({ sessionUpdate: "tool_call_update", toolCallId: "a", status: "completed" }), [{ type: "image/png", data: PNG }]);
    await chats.save();
    // A yes from before the no arrives late.
    await chats.hear("friend", { share: false, at: 6 });
    await chats.hear("friend", { share: true, at: 5 });
    turn.observe(said("more secrets"));
    turn.end("done", null, 1);
    await chats.save();
    expect(chats.list()).toEqual([]);
    expect(await fs.readdir(join(dir, "chats"))).toEqual([]);
    // Turned on again, the turn from before stays out.
    await chats.hear("friend", { share: true, at: 7 });
    turn.observe(said("still secret"));
    expect(chats.list()).toEqual([]);
  });

  it("drops chats after the time is up, and the old part of ones still in use", async () => {
    const { dir, clock, open } = await setup();
    const chats = await open();
    await chats.hear("friend", { share: true, at: 1 });
    (await chats.begin(start("old one", { thread: "gone" })))!.end("done", null, 1);
    (await chats.begin(start([{ type: "text", text: "old part" }, { type: "image", data: PNG.toString("base64") }])))!.end("done", null, 1);
    clock.now += 20 * DAY;
    (await chats.begin(start("new part")))!.end("done", null, 2);
    clock.now += (KEEP_DAYS - 19) * DAY;
    await chats.tidy();
    const [only, ...rest] = chats.list();
    expect(rest).toEqual([]);
    expect(only.title).toBe("new part");
    const files = await Promise.all((await fs.readdir(join(dir, "chats"), { recursive: true, withFileTypes: true })).filter((one) => one.isFile()).map((one) => fs.readFile(join(one.parentPath, one.name), "utf8")));
    expect(files.join("")).not.toContain("old");
    expect(files).toHaveLength(2);
    clock.now += KEEP_DAYS * DAY;
    await chats.tidy();
    expect(await fs.readdir(join(dir, "chats"))).toEqual([]);
  });

  it("keeps a chat's file from growing without end while one step changes over and over", async () => {
    const { dir, open } = await setup();
    const max = 20_000;
    const chats = await open({ maxChatBytes: max });
    await chats.hear("friend", { share: true, at: 1 });
    const turn = (await chats.begin(start("Go")))!;
    const size = async () => {
      const [id] = await fs.readdir(join(dir, "chats"));
      return (await fs.stat(join(dir, "chats", id, "chat.jsonl"))).size;
    };
    turn.observe(update({ sessionUpdate: "tool_call", toolCallId: "a", kind: "execute", title: "build", status: "in_progress" }));
    const output = (text: string) => update({ sessionUpdate: "tool_call_update", toolCallId: "a", _meta: { terminal_output: { data: text } } });
    for (let i = 0; i < 30; i++) {
      turn.observe(output(`${i} ${"x".repeat(3000)}`));
      await chats.save();
      expect(await size()).toBeLessThanOrEqual(max);
    }
    const { id } = chats.list()[0];
    const shown = async (from: Chats) => JSON.stringify((await from.read(id, null, 0)).items);
    expect(await shown(chats)).toContain("29 xxx");

    // Nothing left to tidy away: now it stops growing, but still says how it ended.
    for (let i = 0; i < 30; i++) {
      turn.observe(said("y".repeat(2000)));
      await chats.save();
      expect(await size()).toBeLessThanOrEqual(max);
    }
    turn.end("done", null, 0.5);
    await chats.close();
    const again = await open();
    expect((await again.read(id, null, 0)).items.at(-1)).toMatchObject({ kind: "ended", end: "done" });
  });

  it("leaves out what is damaged, and says nothing of a chat in the log", async () => {
    const { dir, lines, open } = await setup();
    let chats = await open();
    await chats.hear("friend", { share: true, at: 1 });
    (await chats.begin(start("keep-me-out-of-the-log")))!.end("done", null, 1);
    await chats.begin(start("keep-me-out-too", { thread: "2", turnId: "2" }));
    await chats.close();
    const [good, bad] = chats.list().sort((a, b) => a.usd - b.usd).reverse();
    await fs.appendFile(join(dir, "chats", good.id, "chat.jsonl"), '\n{"kind":"said","text":"keep-me-out-3');
    await fs.writeFile(join(dir, "chats", bad.id, "about.json"), "{ keep-me-out-4");
    chats = await open();
    expect(chats.list().map((one) => one.id)).toEqual([good.id]);
    expect((await chats.read(good.id, null, 0)).items).toHaveLength(2);
    expect(lines.length).toBeGreaterThan(1);
    expect(lines.join("\n")).not.toMatch(/keep-me|Sam/);
  });

  it("does not wipe or cache empty chat items on transient readFile errors", async () => {
    const { clock, open } = await setup();
    let chats = await open();
    await chats.hear("friend", { share: true, at: 1 });
    (await chats.begin(start("important history")))!.end("done", null, 0.5);
    clock.now += 20 * DAY;
    (await chats.begin(start("recent turn", { turnId: "turn-2" })))!.end("done", null, 0.5);
    const id = chats.list()[0].id;
    await chats.close();

    chats = await open();
    const realReadFile = fs.readFile.bind(fs);
    const spy = vi.spyOn(fs, "readFile").mockImplementation(async (path, ...rest) => {
      if (String(path).endsWith("chat.jsonl")) {
        throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
      }
      return (realReadFile as any)(path, ...rest);
    });
    try {
      await expect(chats.read(id, null, 0)).rejects.toThrow();
      clock.now += (KEEP_DAYS - 19) * DAY;
      await chats.tidy();
      expect(chats.list().map((one) => one.id)).toEqual([id]);
    } finally {
      spy.mockRestore();
    }

    const page = await chats.read(id, null, 0);
    expect(page.items.filter((item) => item.kind === "asked")).toHaveLength(2);
  });

  it("preserves item order when a failed save is retried after newer items are added", async () => {
    const { open } = await setup();
    let chats = await open();
    await chats.hear("friend", { share: true, at: 1 });
    const turn = (await chats.begin(start("first message")))!;
    const realAppend = fs.appendFile.bind(fs);
    let failed = false;
    const spy = vi.spyOn(fs, "appendFile").mockImplementation(async (path, ...rest) => {
      if (!failed && String(path).endsWith("chat.jsonl")) {
        failed = true;
        // Another item arrives while the write is in flight before it fails.
        turn.end("done", null, 0.25);
        throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
      }
      return (realAppend as any)(path, ...rest);
    });
    try {
      await chats.save();
    } finally {
      spy.mockRestore();
    }
    await chats.close();

    chats = await open();
    const page = await chats.read(chats.list()[0].id, null, 0);
    expect(page.items.map((item) => item.kind)).toEqual(["asked", "ended"]);
  });
});

describe("cleaning text", () => {
  it("turns this computer's folders into project paths, however they are written", () => {
    const clean = cleaner(["C:\\Users\\me\\copies\\sess-1"]);
    expect(clean("c:/users/me/copies/sess-1/src/a.ts and /c/Users/me/copies/sess-1", 1000)).toBe("src/a.ts and .");
    expect(clean('"C:\\\\Users\\\\me\\\\copies\\\\sess-1\\\\a"', 1000)).toBe('"a"');
    expect(clean("C:\\Users\\me\\copies\\sess-12\\a", 1000)).toBe("C:\\Users\\me\\copies\\sess-12\\a");
    expect(cleaner(["/"])("/etc", 100)).toBe("/etc");
  });

  it("takes out what hides or turns text around, and cuts what is too long", () => {
    const clean = cleaner([]);
    expect(clean("a\u202egnp.exe\u0007\r\nb\u001b]0;title\u0007", 100)).toBe("agnp.exe\nb");
    expect(clean("x".repeat(50), 10)).toBe(`${"x".repeat(10)}\n(cut off here)`);
  });
});
