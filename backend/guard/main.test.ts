import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import esbuild from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const dir = mkdtempSync(join(tmpdir(), "ts-guard-main-"));
const script = join(dir, "guard.cjs");
beforeAll(() => esbuild.build({ entryPoints: ["backend/guard/main.ts"], outfile: script, bundle: true, platform: "node", format: "cjs" }));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const run = (input: string, roots = [dir]) => spawnSync(process.execPath, [script, ...roots], { input, encoding: "utf8" });
const call = (file_path: string) =>
  JSON.stringify({ tool_name: "Read", tool_input: { file_path }, cwd: dir, transcript_path: join(tmpdir(), "chats", "abc.jsonl") });

describe("the guard Claude Code runs", () => {
  it("answers with the exit code that lets a call through or refuses it", () => {
    expect(run(call("a.txt")).status).toBe(0);
    const refused = run(call("../a.txt"));
    expect(refused.status).toBe(2);
    expect(refused.stderr).toContain("Blocked by TokenShare");
  });

  it("opens this chat's saved results, not other chats", () => {
    expect(run(call(join(tmpdir(), "chats", "abc", "tool-results", "1.txt"))).status).toBe(0);
    expect(run(call(join(tmpdir(), "chats", "other", "tool-results", "1.txt"))).status).toBe(2);
    expect(run(call(join(tmpdir(), "chats", "abc.jsonl"))).status).toBe(2);
  });

  it("notes what kind of call it blocked, and nothing about it", () => {
    const file = join(dir, "blocked.jsonl");
    const roots = [dir, `--record=${file}`];
    expect(run(call("a.txt"), roots).status).toBe(0);
    expect(existsSync(file)).toBe(false);
    expect(run(call("../secret-name.txt"), roots).status).toBe(2);
    expect(run("nonsense", roots).status).toBe(2);
    const lines = readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines).toEqual([{ at: expect.any(Number), kind: "file" }, { at: expect.any(Number), kind: "unreadable" }]);
    // Not being able to write it down must not let anything through.
    expect(run(call("../a.txt"), [dir, `--record=${join(dir, "no", "such", "folder")}`]).status).toBe(2);
    expect(run(call("a.txt"), [`--record=${file}`]).status).toBe(2);
  });

  it("refuses when it can't tell", () => {
    for (const input of ["", "nonsense", "null", "{}", '{"tool_name":"Read"}']) expect(run(input).status, input).toBe(2);
    expect(run(call("a.txt"), []).status).toBe(2);
  });
});
