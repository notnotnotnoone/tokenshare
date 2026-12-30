import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { OwnCost } from "./mine";

const NOW = Date.UTC(2026, 5, 10, 12);
const MINUTE = 60_000;
const homes: string[] = [];
afterEach(async () => {
  for (const home of homes.splice(0)) await fs.rm(home, { recursive: true, force: true });
});

async function setUp() {
  const home = await fs.mkdtemp(join(tmpdir(), "ts-mine-"));
  homes.push(home);
  const dataDir = join(home, ".tokenshare");
  const own = new OwnCost({ dataDir, env: {}, home, now: () => NOW });
  const write = async (path: string, text: string) => {
    const file = join(home, ".claude", "projects", path);
    await fs.mkdir(dirname(file), { recursive: true });
    await fs.appendFile(file, text);
    // The clock in these tests isn't the computer's.
    await fs.utimes(file, NOW / 1000, NOW / 1000);
  };
  const spent = () => own.between(NOW - 60 * MINUTE, NOW)?.reduce((sum, one) => sum + one.usd, 0);
  return { home, dataDir, own, write, spent };
}

/** A million output tokens of Sonnet 4.6 is $15. */
const line = (id: string, at: number, output: number, usage: object = {}) =>
  `${JSON.stringify({
    type: "assistant",
    timestamp: new Date(at).toISOString(),
    message: { id, model: "claude-sonnet-4-6", content: [], usage: { input_tokens: 0, output_tokens: output, ...usage } },
  })}\n`;

describe("OwnCost", () => {
  it("adds up what you spent, counting each answer once", async () => {
    const { own, write, spent } = await setUp();
    await write("C--code-site/a.jsonl", line("m1", NOW - MINUTE, 1_000) + line("m1", NOW - MINUTE, 100_000));
    await write("C--code-site/a/subagents/b.jsonl", line("m2", NOW - MINUTE, 100_000));
    // A chat that continues from another one starts with a copy of it.
    await write("C--code-site/c.jsonl", line("m1", NOW - MINUTE, 100_000));
    await own.refresh();
    expect(spent()).toBeCloseTo(3);
  });

  it("leaves out friends' chats, which run in their own copies", async () => {
    const { dataDir, own, write, spent } = await setUp();
    const folder = join(dataDir, "worktrees", "sess-1", "site").replace(/[^a-zA-Z0-9]/g, "-");
    await write(`${folder}/a.jsonl`, line("m1", NOW - MINUTE, 100_000));
    await own.refresh();
    expect(spent()).toBe(0);
  });

  it("reads on from where it was, also when a line was only half written", async () => {
    const { own, write, spent } = await setUp();
    const next = line("m2", NOW - MINUTE, 100_000);
    await write("p/a.jsonl", line("m1", NOW - MINUTE, 100_000) + next.slice(0, 40));
    await own.refresh();
    expect(spent()).toBeCloseTo(1.5);
    await write("p/a.jsonl", next.slice(40));
    await own.refresh();
    expect(spent()).toBeCloseTo(3);
  });

  it("reads lines longer than it reads at once", async () => {
    const { own, write, spent } = await setUp();
    const long = `${JSON.stringify({ type: "user", text: "x".repeat(3_000_000) })}\n`;
    await write("p/a.jsonl", long + line("m1", NOW - MINUTE, 100_000) + long + line("m2", NOW - MINUTE, 100_000));
    await own.refresh();
    expect(spent()).toBeCloseTo(3);
  });

  it("prices cache reads and both kinds of cache writes", async () => {
    const { own, write, spent } = await setUp();
    const usage = { cache_read_input_tokens: 1_000_000, cache_creation_input_tokens: 2_000_000, cache_creation: { ephemeral_1h_input_tokens: 1_000_000 } };
    await write("p/a.jsonl", line("m1", NOW - MINUTE, 0, usage));
    await own.refresh();
    expect(spent()).toBeCloseTo(0.3 + 3.75 + 6);
  });

  it("only says what was spent in the stretch asked about, and skips what it can't read", async () => {
    const { own, write } = await setUp();
    await write("p/a.jsonl", `{"usage" oops\n${line("m1", NOW - 5 * MINUTE, 100_000)}${line("m2", NOW - MINUTE, 100_000)}`);
    await own.refresh();
    expect(own.between(NOW - 2 * MINUTE, NOW)).toEqual([{ at: NOW - MINUTE, usd: expect.closeTo(1.5) }]);
  });

  it("says it doesn't know without Claude Code's records", async () => {
    const { own } = await setUp();
    expect(own.between(0, NOW)).toBeNull();
    await own.refresh();
    expect(own.between(0, NOW)).toBeNull();
  });

  it("returns null when asked about times older than the retained 8-day window", async () => {
    const { own, write } = await setUp();
    await write("p/a.jsonl", line("m1", NOW - MINUTE, 100_000));
    await own.refresh();
    expect(own.between(NOW - 9 * 24 * 60 * MINUTE, NOW)).toBeNull();
    expect(own.between(NOW - 7 * 24 * 60 * MINUTE, NOW)).toHaveLength(1);
  });
});
