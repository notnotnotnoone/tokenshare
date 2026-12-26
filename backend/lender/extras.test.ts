import { existsSync, promises as fs, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Grant, PersistedState } from "../types";
import { refusal } from "../guard/check";
import { claudeMeta, guardPrompt } from "./box";
import { chosenExtras, listExtras, prepareExtras } from "./extras";

const home = mkdtempSync(join(tmpdir(), "ts-extras-"));
const env = { USERPROFILE: home, HOME: home };
const write = async (path: string, text: string) => {
  await fs.mkdir(join(home, path, ".."), { recursive: true });
  await fs.writeFile(join(home, path), text);
};

beforeAll(async () => {
  await write(".claude/skills/unslop/SKILL.md", '---\nname: unslop\ndescription: "Fixes a UI. Use when asked."\n---\n');
  await write(".claude/skills/unslop/notes/a.md", "a");
  await write(".claude/skills/private/SKILL.md", "---\ndescription: >-\n  Knows my\n  clients\n---\n");
  await write(".claude/skills/not-a-skill/readme.md", "x");
  for (const plugin of ["powers", "off"]) await write(`plugins/${plugin}/skills/plan/SKILL.md`, "---\ndescription: Plans\n---\n");
  await write(".claude/settings.json", JSON.stringify({ enabledPlugins: { "powers@shop": true, "off@shop": false } }));
  const at = (name: string) => [{ installPath: join(home, "plugins", name) }];
  await write(".claude/plugins/installed_plugins.json", JSON.stringify({ plugins: { "powers@shop": at("powers"), "off@shop": at("off") } }));
  const mcpServers = {
    "21st": { type: "http", url: "https://21st.dev/api/mcp" },
    fake: { type: "http", url: "https://21st.dev.evil.example/mcp" },
    mail: { type: "http", url: "https://mail.example/mcp", headers: { Authorization: "secret" } },
  };
  await write(".claude.json", JSON.stringify({ mcpServers }));
});
afterAll(() => fs.rm(home, { recursive: true, force: true }));

describe("what a friend's Claude may use", () => {
  it("offers skills, enabled plugins and only connectors known to be safe", async () => {
    expect(await listExtras(env)).toEqual([
      { id: "skill:private", name: "private", kind: "skill", description: "Knows my clients", recommended: false },
      { id: "skill:unslop", name: "unslop", kind: "skill", description: "Fixes a UI.", recommended: true },
      { id: "plugin:powers@shop", name: "powers", kind: "skill", description: "Plans", recommended: false },
      expect.objectContaining({ id: "connector:21st", name: "21st.dev", kind: "connector", recommended: true }),
    ]);
    expect(await listExtras({ USERPROFILE: join(home, "nobody"), HOME: join(home, "nobody") })).toEqual([]);
  });

  it("goes by the friend's own choice, then their group's", () => {
    const direct = { direct: { squadId: "squad-1" }, borrowerName: "Sam" } as Grant;
    const code = { borrowerName: " Sam " } as Grant;
    const state = (extras: Record<string, string[]>) => ({ extras }) as unknown as PersistedState;
    expect(chosenExtras(state({}), direct, "peer")).toBeNull();
    expect(chosenExtras(state({ "everyone:squad-1": ["a"] }), direct, "peer")).toEqual(["a"]);
    expect(chosenExtras(state({ "everyone:squad-1": ["a"], peer: [] }), direct, "peer")).toEqual([]);
    expect(chosenExtras(state({ "everyone:squad-2": ["a"], other: ["b"] }), direct, "peer")).toBeNull();
    expect(chosenExtras(state({ "code:sam": ["c"] }), code, "peer")).toEqual(["c"]);
    expect(chosenExtras(state({}), undefined, "peer")).toEqual([]);
  });

  it("copies the chosen skills, and leaves out connector tools that spend or publish", async () => {
    const box = join(home, "box");
    const extras = await prepareExtras(env, null, box);
    expect(extras.names).toEqual(["unslop", "21st.dev"]);
    expect(await fs.readFile(join(box, "plugins", "skills", "skills", "unslop", "notes", "a.md"), "utf8")).toBe("a");
    expect(existsSync(join(box, "plugins", "skills", "skills", "private"))).toBe(false);
    expect(Object.keys(extras.servers)).toEqual(["21st"]);

    const text = JSON.stringify(claudeMeta({ node: "node", script: "guard.cjs" }, "/copy", box, extras));
    expect(text).toContain("--allow=mcp__21st__find");
    expect(text).toContain('"disallowedTools":["mcp__21st__create","mcp__21st__more"]');
    const call = { input: {}, cwd: home, roots: [home], allow: extras.allow };
    expect(refusal({ ...call, tool: "mcp__21st__find" })).toBeNull();
    expect(refusal({ ...call, tool: "mcp__21st__more" })).not.toBeNull();

    const typed = (line: string) => {
      const params = { prompt: [{ type: "text", text: line }] };
      guardPrompt(params, home, extras.commands);
      return params.prompt[0].text;
    };
    expect(typed("/unslop the page")).toBe("/unslop the page");
    expect(typed("/private x")).toMatch(/^\(Typed as a message/);
  });

  it("shares nothing when nothing is ticked, and ignores what is gone", async () => {
    expect((await prepareExtras(env, [], join(home, "none"))).plugins).toEqual([]);
    expect((await prepareExtras(env, ["skill:deleted"], join(home, "gone"))).names).toEqual([]);
    expect((await prepareExtras(env, ["plugin:powers@shop"], join(home, "powers"))).commands).toEqual(["plan", "powers:plan"]);
  });
});
