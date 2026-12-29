import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { boxEnv, claudeMeta, guardPrompt, guardWorks, hideCommands, makeBox, removeBox } from "./box";

const ENV = {
  Path: "/bin", HOME: "/home/dan", Temp: "/tmp", GH_TOKEN: "x", GITHUB_TOKEN: "x", GIT_ASKPASS: "x", NPM_TOKEN: "x",
  STRIPE_SECRET_KEY: "x", SSH_AUTH_SOCK: "x", ANTHROPIC_API_KEY: "keep", CLAUDE_CONFIG_DIR: "keep", npm_config_userconfig: "x",
};

describe("a friend's session", () => {
  it("runs without the lender's logins, but the tool can still sign in", () => {
    const env = boxEnv(ENV, "/box", "claudeCode");
    for (const name of ["GH_TOKEN", "GITHUB_TOKEN", "GIT_ASKPASS", "NPM_TOKEN", "STRIPE_SECRET_KEY", "SSH_AUTH_SOCK", "Temp", "npm_config_userconfig"])
      expect(env[name], name).toBeUndefined();
    expect(env).toMatchObject({
      Path: "/bin", HOME: "/home/dan", ANTHROPIC_API_KEY: "keep", CLAUDE_CONFIG_DIR: "keep", TEMP: join("/box", "tmp"),
      ENABLE_CLAUDEAI_MCP_SERVERS: "false",
    });
    expect(boxEnv(ENV, "/box", "openCode").OPENCODE_CONFIG_CONTENT).toContain('"external_directory":"deny"');
    expect(boxEnv(ENV, "/box", "openCode").XDG_STATE_HOME).toBe(join("/box", "state"));
    expect(boxEnv(ENV, "/box", "openCode").XDG_CONFIG_HOME).toBe(join("/box", "config"));
    const rules = JSON.parse(boxEnv(ENV, "/box", "openCode").OPENCODE_CONFIG_CONTENT ?? "") as { permission: { bash: Record<string, string> } };
    expect(rules.permission.bash).toMatchObject({ "* ~*": "deny", "* ../*": "deny", "*$HOME*": "deny" });
    if (process.platform === "win32") expect(rules.permission.bash).toMatchObject({ "* C:/*": "deny", "* C:\\*": "deny", "* /c/*": "deny" });
    // Only its owner knows what a custom tool signs in with.
    expect(boxEnv(ENV, "/box", "customAcp").STRIPE_SECRET_KEY).toBe("x");
  });

  it("leaves git with no way to sign in", async () => {
    const box = join(mkdtempSync(join(tmpdir(), "ts-box-")), "one");
    await makeBox(box, "Robin \"G\"");
    const env = boxEnv(process.env, box, "claudeCode");
    const listed = execFileSync("git", ["config", "--list"], { cwd: box, env, encoding: "utf8" });
    expect(listed.trim()).toBe("credential.helper=\nuser.name=Robin  G\nuser.email=friend@tokenshare.local");
    await removeBox(box);
    expect(existsSync(box)).toBe(false);
  });

  it("takes commands and outside files out of prompts", () => {
    const root = mkdtempSync(join(tmpdir(), "ts-prompt-"));
    const sent = (part: Record<string, unknown>) => {
      const params = { prompt: [part] };
      guardPrompt(params, root);
      return params.prompt[0];
    };
    expect(sent({ type: "text", text: "/remote-control" }).text).toMatch(/^\(Typed as a message/);
    expect(sent({ type: "text", text: " /plugin install x" }).text).toMatch(/^\(Typed as a message/);
    expect(sent({ type: "text", text: "/compact now" }).text).toBe("/compact now");
    expect(sent({ type: "text", text: "/api/users is broken" }).text).toBe("/api/users is broken");
    const blob = Buffer.from("see @.. ok").toString("base64");
    expect(sent({ type: "resource", resource: { uri: "a", blob } }).resource).toEqual({ uri: "a", text: "see (at) .. ok" });
    const image = { uri: "a.png", blob, mimeType: "image/png" };
    expect(sent({ type: "resource", resource: { ...image } }).resource).toEqual(image);
    const update = { sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact" }, { name: "remote-control" }] };
    hideCommands({ params: { update } });
    expect(update.availableCommands).toEqual([{ name: "compact" }]);
  });

  it("copies only policies into the isolated OpenCode config", async () => {
    const base = mkdtempSync(join(tmpdir(), "ts-box-oc-"));
    const cfg = join(base, "xdg", "opencode");
    mkdirSync(cfg, { recursive: true });
    writeFileSync(
      join(cfg, "opencode.json"),
      JSON.stringify({
        model: "secret-model",
        policies: [{ action: "provider.use", resource: "opencode-go", effect: "allow" }],
        mcp: { personal: { type: "remote", url: "https://example.invalid/mcp", enabled: true } },
      }),
    );
    const box = join(base, "box");
    await makeBox(box, "Robin", { XDG_CONFIG_HOME: join(base, "xdg") });
    const isolated = JSON.parse(readFileSync(join(box, "config", "opencode", "opencode.json"), "utf8"));
    expect(isolated).toEqual({ policies: [{ action: "provider.use", resource: "opencode-go", effect: "allow" }] });
    await removeBox(base);
  });

  it("isolates XDG_DATA_HOME with auth.json when API-key auth is present", async () => {
    const base = mkdtempSync(join(tmpdir(), "ts-box-oc-auth-"));
    const dataDir = join(base, "xdg-data", "opencode");
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, "auth.json"), JSON.stringify({ "opencode-go": { type: "api", key: "test-key" } }));
    const box = join(base, "box");
    await makeBox(box, "Robin", { XDG_DATA_HOME: join(base, "xdg-data"), XDG_CONFIG_HOME: join(base, "missing-cfg") });
    expect(JSON.parse(readFileSync(join(box, "data", "opencode", "auth.json"), "utf8"))).toEqual({
      "opencode-go": { type: "api", key: "test-key" },
    });
    expect(boxEnv(ENV, box, "openCode").XDG_DATA_HOME).toBe(join(box, "data"));
    await removeBox(base);

    const emptyBox = join(base, "empty-box");
    await makeBox(emptyBox, "Robin", { XDG_DATA_HOME: join(base, "missing-data"), XDG_CONFIG_HOME: join(base, "missing-cfg") });
    expect(boxEnv(ENV, emptyBox, "openCode").XDG_DATA_HOME).toBeUndefined();
    await removeBox(base);
  });

  it("loads none of the lender's setup and checks every call", () => {
    const meta = claudeMeta({ node: "node", script: "guard.cjs" }, "/copy", "/box");
    expect(meta).toMatchObject({
      claudeCode: {
        options: {
          settingSources: [], strictMcpConfig: true,
          settings: { hooks: { PreToolUse: [{ hooks: [{ command: "node", args: ["guard.cjs", "/copy", join("/box", "tmp"), `--record=${join("/box", "blocked.jsonl")}`] }] }] } },
        },
      },
    });
    // No matcher, so nothing is left unchecked.
    expect(JSON.stringify(meta)).not.toContain("matcher");
    expect(guardWorks({ node: process.execPath, script: join(tmpdir(), "missing.cjs") })).toBe(false);
    expect(guardWorks(null)).toBe(false);
  });
});
