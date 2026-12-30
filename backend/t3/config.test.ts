import { existsSync, mkdirSync, mkdtempSync, promises as fs, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parse } from "jsonc-parser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeLaunchers } from "../launcher";
import {
  defaultT3SettingsPath,
  inspectT3,
  isT3SetUp,
  removeT3AcpProvider,
  repairT3,
  resolveT3Home,
  t3SettingsPath,
  upsertT3AcpProvider,
  upsertT3UsageSource,
  type T3Entry,
} from "./config";

let dir: string;
let settingsPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ts-t3-config-"));
  mkdirSync(join(dir, "userdata"));
  settingsPath = join(dir, "userdata", "settings.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function entry(id: string): T3Entry {
  return { providerId: id, displayName: `${id} name`, grantId: `${id}-grant` };
}

function readJson(path = settingsPath): any {
  const raw = readFileSync(path, "utf8").replace(/^\uFEFF/, "");
  return parse(raw, [], { allowTrailingComma: true });
}

const SHIM = "C:\\bin\\tokenshare-shim.cmd";

describe("T3 Code settings paths", () => {
  it("resolves T3 home from T3CODE_HOME and defaults to ~/.t3", () => {
    const custom = join(dir, "custom-t3");
    expect(resolveT3Home({ T3CODE_HOME: custom })).toBe(custom);
    expect(defaultT3SettingsPath({ T3CODE_HOME: custom })).toBe(join(custom, "userdata", "settings.json"));
    expect(t3SettingsPath(custom)).toBe(join(custom, "userdata", "settings.json"));
    expect(resolveT3Home({})).toBe(join(homedir(), ".t3"));
    expect(defaultT3SettingsPath({ T3CODE_HOME: "" })).toBe(join(homedir(), ".t3", "userdata", "settings.json"));
  });

  it("knows when T3 Code has not been set up yet", async () => {
    const missing = join(dir, "missing", "userdata", "settings.json");
    expect(await isT3SetUp(missing)).toBe(false);
    expect(await isT3SetUp(settingsPath)).toBe(true);
  });
});

describe("T3 Code usage source", () => {
  it("adds the usage source once and respects an existing one", async () => {
    const url = "http://127.0.0.1:4242/quotas";
    const sources = () => readJson().usageLimitSources;

    writeFileSync(settingsPath, '{"compactIdleThreads":true}');
    await upsertT3UsageSource(settingsPath, url);
    await upsertT3UsageSource(settingsPath, url);
    expect(sources().tokenshare.kind).toBe("http");
    expect(Object.keys(sources())).toEqual(["tokenshare"]);
    expect(readJson().compactIdleThreads).toBe(true);

    writeFileSync(
      settingsPath,
      `{"usageLimitSources":{"mine":{"kind":"http","url":"${url}","enabled":false}}}`,
    );
    await upsertT3UsageSource(settingsPath, url);
    expect(sources().tokenshare).toBeUndefined();
    expect(sources().mine.enabled).toBe(false);
  });

  it("reports a disabled usage source instead of claiming it is connected", async () => {
    const url = "http://127.0.0.1:4242/quotas";
    writeFileSync(
      settingsPath,
      `{"usageLimitSources":{"tokenshare":{"kind":"http","label":"TokenShare","url":"${url}","enabled":false}}}`,
    );
    const found = await inspectT3(settingsPath, [], SHIM, 4242);
    expect(found.usageConnected).toBe(false);
    expect(found.usageSwitchedOff).toBe(true);
  });
});

describe("T3 Code provider repair", () => {
  it("repairs only its own entries and backs up once", async () => {
    const original = `{"providerInstances":{
      "codex":{"driver":"codex"},
      "ts-moved":{"driver":"acpRegistry","displayName":"Mine","enabled":false,
        "config":{"source":"local","commandPath":"/old/tokenshare-shim","commandArgs":["--grant","ts-moved-grant"]}}}}`;
    writeFileSync(settingsPath, original);
    const entries = [entry("ts-moved"), entry("ts-gone")];
    const shim = "/new/tokenshare-shim";

    const found = await inspectT3(settingsPath, entries, shim, 4242);
    expect(found.missing).toEqual(["ts-gone"]);
    expect(found.outdated).toEqual(["ts-moved"]);
    expect(found.switchedOff).toEqual(["ts-moved"]);
    expect(found.usageConnected).toBe(false);

    expect(await repairT3(settingsPath, entries, shim, 4242)).toEqual([
      "ts-moved",
      "ts-gone",
      "usageLimitSources",
    ]);
    const after = await inspectT3(settingsPath, entries, shim, 4242);
    expect(after.missing).toEqual([]);
    expect(after.outdated).toEqual([]);
    expect(after.usageConnected).toBe(true);
    const settings = readJson();
    expect(settings.providerInstances.codex).toEqual({ driver: "codex" });
    expect(settings.providerInstances["ts-moved"].displayName).toBe("Mine");
    expect(settings.providerInstances["ts-moved"].enabled).toBe(false);

    // A second run has nothing to do, so the backup still holds the original.
    expect(await repairT3(settingsPath, entries, shim, 4242)).toEqual([]);
    expect(readFileSync(`${settingsPath}.tokenshare.bak`, "utf8")).toBe(original);

    writeFileSync(settingsPath, "{ not json");
    await expect(inspectT3(settingsPath, entries, shim, 4242)).rejects.toThrow();
    await expect(repairT3(settingsPath, entries, shim, 4242)).rejects.toThrow();
    expect(readFileSync(settingsPath, "utf8")).toBe("{ not json");
  });

  it("leaves the other borrowed tools alone when only one is repaired", async () => {
    const entry = (id: string) => ({ providerId: `ts-${id}`, displayName: id, grantId: `g-${id}` });
    await repairT3(settingsPath, [entry("jo"), entry("lena")], SHIM, 4242);
    expect(await repairT3(settingsPath, [entry("jo")], SHIM, 5000, { keepOthers: true })).toEqual(["ts-jo", "usageLimitSources"]);
    expect(Object.keys(readJson().providerInstances)).toEqual(["ts-jo", "ts-lena"]);
    const found = await inspectT3(settingsPath, [entry("jo")], SHIM, 5000);
    expect(found.leftover).toEqual(["ts-lena"]);
  });

  it("keeps the usage source's name and switch when the port changes", async () => {
    const jo = { providerId: "ts-jo", displayName: "Jo", grantId: "g-jo" };
    const url = "http://127.0.0.1:5000/quotas";
    const off = JSON.stringify({ usageLimitSources: { tokenshare: { kind: "http", label: "Mine", url: "http://127.0.0.1:4242/quotas", enabled: false } } });
    const change = [
      () => repairT3(settingsPath, [jo], SHIM, 5000),
      () => repairT3(settingsPath, [jo], SHIM, 5000, { existingOnly: true }),
      () => upsertT3UsageSource(settingsPath, url),
    ];
    for (const one of change) {
      writeFileSync(settingsPath, off);
      await one();
      expect(readJson().usageLimitSources.tokenshare).toEqual({ kind: "http", label: "Mine", url, enabled: false });
    }
  });

  it("reports adding only the usage source", async () => {
    const entries = [entry("ts-ok")];
    await upsertT3AcpProvider(settingsPath, "ts-ok", "OK", SHIM, "ts-ok-grant", 4242);
    expect(await repairT3(settingsPath, entries, SHIM, 4242)).toEqual(["usageLimitSources"]);
    expect(readJson().usageLimitSources.tokenshare.url).toBe("http://127.0.0.1:4242/quotas");
  });

  it("leaves the file untouched when there are no entries", async () => {
    writeFileSync(settingsPath, "{}");
    expect(await repairT3(settingsPath, [], SHIM, 4242)).toEqual([]);
    expect(readFileSync(settingsPath, "utf8")).toBe("{}");
    expect(existsSync(`${settingsPath}.tokenshare.bak`)).toBe(false);
  });

  it("removes stale TokenShare providers and its usage source when no grants remain", async () => {
    writeFileSync(
      settingsPath,
      JSON.stringify({
        theme: "dark",
        providerInstances: {
          codex: { driver: "codex" },
          "ts-revoked": { driver: "acpRegistry", displayName: "Old", config: { commandPath: SHIM } },
          "ts-node-tool": { driver: "acpRegistry", config: { commandPath: "my-tool" } },
        },
        usageLimitSources: {
          tokenshare: { kind: "http", label: "TokenShare", url: "http://127.0.0.1:4242/quotas", enabled: true },
          mine: { kind: "http", label: "Mine", url: "http://127.0.0.1:9999/quotas", enabled: true },
        },
      }),
    );
    expect(await repairT3(settingsPath, [], SHIM, 4242)).toEqual(["ts-revoked", "usageLimitSources"]);
    const settings = readJson();
    expect(settings.theme).toBe("dark");
    expect(Object.keys(settings.providerInstances)).toEqual(["codex", "ts-node-tool"]);
    expect(settings.usageLimitSources.tokenshare).toBeUndefined();
    expect(settings.usageLimitSources.mine.url).toBe("http://127.0.0.1:9999/quotas");
  });

  it("keeps extra config fields and fixes only the mismatched fields", async () => {
    const original = `{
      "providerInstances": {
        "ts-stale": {
          "driver": "acpRegistry",
          "displayName": "My Custom Name",
          "enabled": true,
          "config": {
            "source": "local",
            "commandPath": "C:/old/moved/tokenshare-shim.cmd",
            "commandArgs": ["--grant", "ts-stale-grant"],
            "env": { "KEEP": "1" },
            "timeoutMs": 9000
          }
        }
      }
    }`;
    writeFileSync(settingsPath, original);
    const entries = [entry("ts-stale")];

    const stale = await inspectT3(settingsPath, entries, SHIM, 4242);
    expect(stale.outdated).toEqual(["ts-stale"]);

    await repairT3(settingsPath, entries, SHIM, 4242);
    const settings = readJson();
    const config = settings.providerInstances["ts-stale"].config;
    expect(config.commandPath).toBe(SHIM);
    expect(config.env).toEqual({ KEEP: "1" });
    expect(config.timeoutMs).toBe(9000);
    expect(settings.providerInstances["ts-stale"].displayName).toBe("My Custom Name");
  });

  it.runIf(process.platform === "win32")("accepts equivalent Windows path spellings without rewriting", async () => {
    await upsertT3AcpProvider(settingsPath, "ts-case", "Case", "C:\\Bin\\TokenShare-Shim.cmd", "ts-case-grant", 4242);
    const entries = [entry("ts-case")];
    const found = await inspectT3(settingsPath, entries, "C:/bin/tokenshare-shim.cmd", 4242);
    expect(found.outdated).toEqual([]);
    const lower = await inspectT3(settingsPath, entries, "c:\\bin\\tokenshare-shim.cmd", 4242);
    expect(lower.outdated).toEqual([]);
  });

  it("writes the daemon URL only when the port is not 4242", async () => {
    await upsertT3AcpProvider(settingsPath, "ts-a", "A", SHIM, "grant-a", 4242);
    await upsertT3AcpProvider(settingsPath, "ts-b", "B", SHIM, "grant-b", 5050);
    const instances = readJson().providerInstances;
    expect(instances["ts-a"].config.commandArgs).toEqual(["--grant", "grant-a"]);
    expect(instances["ts-b"].config.commandArgs).toEqual([
      "--grant",
      "grant-b",
      "--daemon-url",
      "http://127.0.0.1:5050",
    ]);
    expect((await inspectT3(settingsPath, [entry("ts-a")], SHIM, 5050)).outdated).toEqual(["ts-a"]);
  });
});

describe("T3 Code on Windows, which refuses batch files", () => {
  const EXE = "C:\\Apps\\TokenShare\\TokenShare.exe";
  const SCRIPT = "C:\\Apps\\TokenShare\\resources\\app\\dist-app\\shim.cjs";
  const RUN_AS_NODE = { name: "ELECTRON_RUN_AS_NODE", value: "1", sensitive: false };
  const direct = { source: "local", commandPath: EXE, commandArgs: [SCRIPT, "--grant", "ts-a-grant"] };
  let wrapper: string;

  beforeEach(async () => {
    const launcher = { nodeExec: EXE, env: { ELECTRON_RUN_AS_NODE: "1" }, shimScript: SCRIPT, cliScript: SCRIPT };
    wrapper = (await writeLaunchers(dir, launcher, "win32")).connector;
  });

  it("starts the app itself instead of the wrapper", async () => {
    await upsertT3AcpProvider(settingsPath, "ts-a", "A", wrapper, "ts-a-grant", 4242);
    const saved = readJson().providerInstances["ts-a"];
    expect(saved.config).toEqual(direct);
    expect(saved.environment).toEqual([RUN_AS_NODE]);
    expect((await inspectT3(settingsPath, [entry("ts-a")], wrapper, 4242)).outdated).toEqual([]);
  });

  it.each([
    ["the wrapper 0.4.2 and older wrote", () => ({ commandPath: wrapper, commandArgs: ["--grant", "ts-a-grant"] })],
    ["a hand-made Node entry", () => ({ commandPath: "C:\\nodejs\\node.exe", commandArgs: [SCRIPT, "--grant", "ts-a-grant"] })],
    ["the app without its environment", () => direct],
  ])("corrects %s at startup", async (_name, config) => {
    const mine = { name: "MINE", value: "kept", sensitive: false };
    const old = { driver: "acpRegistry", displayName: "Renamed", enabled: false, environment: [mine], config: { source: "local", ...config() } };
    writeFileSync(settingsPath, JSON.stringify({ providerInstances: { "ts-a": old } }));
    expect((await inspectT3(settingsPath, [entry("ts-a")], wrapper, 4242)).outdated).toEqual(["ts-a"]);
    expect(await repairT3(settingsPath, [entry("ts-a")], wrapper, 4242, { existingOnly: true })).toEqual(["ts-a"]);
    expect(readJson().providerInstances["ts-a"]).toEqual({ ...old, environment: [mine, RUN_AS_NODE], config: direct });
    expect(await repairT3(settingsPath, [entry("ts-a")], wrapper, 4242, { existingOnly: true })).toEqual([]);
  });

  it("takes out leftovers that run the app itself, and nobody else's", async () => {
    await upsertT3AcpProvider(settingsPath, "ts-a", "A", wrapper, "ts-a-grant", 4242);
    const settings = readJson();
    settings.providerInstances["ts-other"] = {
      driver: "acpRegistry",
      config: { source: "local", commandPath: "node.exe", commandArgs: ["C:\\mine\\agent.cjs", "--grant", "x"] },
    };
    writeFileSync(settingsPath, JSON.stringify(settings));
    await repairT3(settingsPath, [], wrapper, 4242);
    expect(Object.keys(readJson().providerInstances)).toEqual(["ts-other"]);
  });
});

describe("T3 Code provider edits", () => {
  it("upserts and removes a provider while preserving existing settings", async () => {
    const original = `{
      "compactIdleThreads": true,
      "providerInstances": {
        "claudeAgent": { "driver": "claudeAgent", "usageAccess": "allowed" }
      }
    }`;
    writeFileSync(settingsPath, original);

    await upsertT3AcpProvider(
      settingsPath,
      "ts-jeremy-claude-123",
      "Jeremy's Claude",
      "C:\\bin\\tokenshare-shim.exe",
      "grant-123",
      4242,
    );
    const parsed = readJson();
    expect(parsed.compactIdleThreads).toBe(true);
    expect(parsed.providerInstances.claudeAgent.driver).toBe("claudeAgent");
    expect(parsed.providerInstances["ts-jeremy-claude-123"].driver).toBe("acpRegistry");
    expect(parsed.providerInstances["ts-jeremy-claude-123"].displayName).toBe("Jeremy's Claude");
    expect(parsed.providerInstances["ts-jeremy-claude-123"].config.commandArgs).toEqual([
      "--grant",
      "grant-123",
    ]);

    expect(await removeT3AcpProvider(settingsPath, "ts-jeremy-claude-123")).toBe(true);
    const after = readJson();
    expect(after.providerInstances["ts-jeremy-claude-123"]).toBeUndefined();
    expect(after.providerInstances.claudeAgent.driver).toBe("claudeAgent");
    expect(readFileSync(`${settingsPath}.tokenshare.bak`, "utf8")).toBe(original);
  });

  it("backs up the file before removing, and never touches providers that aren't ours", async () => {
    const original = `{
  "providerInstances": {
    "claudeAgent": { "driver": "claudeAgent" },
    "ts-mine": { "driver": "acpRegistry", "displayName": "Mine" }
  }
}`;
    writeFileSync(settingsPath, original);

    expect(await removeT3AcpProvider(settingsPath, "claudeAgent")).toBe(false);
    await expect(upsertT3AcpProvider(settingsPath, "claudeAgent", "Nope", SHIM, "g", 4242)).rejects.toThrow();
    expect(readFileSync(settingsPath, "utf8")).toBe(original);
    expect(existsSync(`${settingsPath}.tokenshare.bak`)).toBe(false);

    expect(await removeT3AcpProvider(settingsPath, "ts-mine")).toBe(true);
    expect(readFileSync(`${settingsPath}.tokenshare.bak`, "utf8")).toBe(original);
    expect(readJson().providerInstances).toEqual({ claudeAgent: { driver: "claudeAgent" } });
    expect(await removeT3AcpProvider(settingsPath, "ts-mine")).toBe(false);
  });

  it("returns false for a missing settings file or missing provider", async () => {
    expect(await removeT3AcpProvider(join(dir, "userdata", "nope.json"), "ts-x")).toBe(false);
    writeFileSync(settingsPath, "{}");
    expect(await removeT3AcpProvider(settingsPath, "ts-x")).toBe(false);
    expect(readFileSync(settingsPath, "utf8")).toBe("{}");
  });

  it("preserves comments, order, trailing commas, BOM and indentation", async () => {
    const original = `\uFEFF// keep this comment
{
    "theme": "dark", // and this one
    "providerInstances": {
        "claudeAgent": { "driver": "claudeAgent" },
    },
}
`;
    writeFileSync(settingsPath, original);

    await upsertT3AcpProvider(settingsPath, "ts-keep", "Keep", SHIM, "g-keep", 4242);
    await upsertT3UsageSource(settingsPath, "http://127.0.0.1:4242/quotas");
    const text = readFileSync(settingsPath, "utf8");
    expect(text.startsWith("\uFEFF")).toBe(true);
    expect(text).toContain("// keep this comment");
    expect(text).toContain("// and this one");
    expect(text.indexOf('"theme"')).toBeLessThan(text.indexOf('"providerInstances"'));
    expect(readJson().providerInstances.claudeAgent.driver).toBe("claudeAgent");
    expect(readJson().providerInstances["ts-keep"].displayName).toBe("Keep");

    expect(await removeT3AcpProvider(settingsPath, "ts-keep")).toBe(true);
    const afterRemove = readFileSync(settingsPath, "utf8");
    expect(afterRemove).toContain("// keep this comment");
    expect(afterRemove).toContain("// and this one");
    expect(readJson().providerInstances["ts-keep"]).toBeUndefined();
  });

  it("handles null maps and empty or whitespace-only settings files", async () => {
    writeFileSync(settingsPath, '{"providerInstances":null,"usageLimitSources":null}');
    const before = await inspectT3(settingsPath, [entry("ts-a")], SHIM, 4242);
    expect(before.missing).toEqual(["ts-a"]);
    await upsertT3AcpProvider(settingsPath, "ts-a", "A", SHIM, "ts-a-grant", 4242);
    await upsertT3UsageSource(settingsPath, "http://127.0.0.1:4242/quotas");
    expect(readJson().providerInstances["ts-a"].driver).toBe("acpRegistry");
    expect(readJson().usageLimitSources.tokenshare.kind).toBe("http");

    writeFileSync(settingsPath, "");
    await upsertT3UsageSource(settingsPath, "http://127.0.0.1:4242/quotas");
    expect(readJson().usageLimitSources.tokenshare.kind).toBe("http");

    writeFileSync(settingsPath, " \n\t ");
    await upsertT3AcpProvider(settingsPath, "ts-b", "B", SHIM, "g", 4242);
    expect(readJson().providerInstances["ts-b"].displayName).toBe("B");
  });

  it("refuses corrupt or non-object files without overwriting them", async () => {
    for (const bad of ["{ not json", "[]"]) {
      writeFileSync(settingsPath, bad);
      await expect(upsertT3AcpProvider(settingsPath, "ts-a", "A", SHIM, "g", 4242)).rejects.toThrow();
      await expect(upsertT3UsageSource(settingsPath, "http://127.0.0.1:4242/quotas")).rejects.toThrow();
      await expect(removeT3AcpProvider(settingsPath, "ts-a")).rejects.toThrow();
      expect(readFileSync(settingsPath, "utf8")).toBe(bad);
      expect(existsSync(`${settingsPath}.tokenshare.bak`)).toBe(false);
    }

    const badMap = '{"providerInstances":"oops"}';
    writeFileSync(settingsPath, badMap);
    await expect(upsertT3AcpProvider(settingsPath, "ts-a", "A", SHIM, "g", 4242)).rejects.toThrow(
      "providerInstances must be a JSON object",
    );
    expect(await removeT3AcpProvider(settingsPath, "ts-a")).toBe(false);
    expect(readFileSync(settingsPath, "utf8")).toBe(badMap);
    expect(existsSync(`${settingsPath}.tokenshare.bak`)).toBe(false);
  });

  it("does not pretend to configure a missing T3 Code", async () => {
    const path = join(dir, "absent", "userdata", "settings.json");
    await expect(upsertT3UsageSource(path, "http://127.0.0.1:4242/quotas")).rejects.toThrow(
      "T3 Code is not set up on this computer",
    );
    expect(existsSync(dirname(path))).toBe(false);
  });

  it("serializes concurrent edits without losing any provider", async () => {
    writeFileSync(settingsPath, "{}");
    const ids = ["ts-1", "ts-2", "ts-3", "ts-4"];
    await Promise.all(ids.map((id) => upsertT3AcpProvider(settingsPath, id, id, SHIM, `${id}-grant`, 4242)));
    const instances = readJson().providerInstances;
    for (const id of ids) expect(instances[id].displayName).toBe(id);
    expect(readdirSync(dirname(settingsPath)).filter((name) => name.endsWith(".lock") || name.endsWith(".tmp"))).toEqual([]);
  });

  it("times out cleanly instead of spinning forever on an undeletable stale lock", { timeout: 10_000 }, async () => {
    writeFileSync(settingsPath, "{}");
    const lockPath = `${settingsPath}.tokenshare.lock`;
    writeFileSync(lockPath, "stale\n");
    const old = new Date(Date.now() - 60_000);
    utimesSync(lockPath, old, old);
    const realRm = fs.rm.bind(fs);
    let rmCalls = 0;
    const spy = vi.spyOn(fs, "rm").mockImplementation(async (path, ...rest) => {
      if (String(path) === lockPath) {
        rmCalls++;
        throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
      }
      return (realRm as any)(path, ...rest);
    });
    try {
      await expect(upsertT3AcpProvider(settingsPath, "ts-1", "One", SHIM, "g-1", 4242)).rejects.toThrow(/being edited by another program/);
      expect(rmCalls).toBeLessThan(200);
    } finally {
      spy.mockRestore();
      rmSync(lockPath, { force: true });
    }
  });

  it("retries transient EPERM errors when acquiring the lock", async () => {
    writeFileSync(settingsPath, "{}");
    const lockPath = `${settingsPath}.tokenshare.lock`;
    const realOpen = fs.open.bind(fs);
    let blocked = 0;
    const spy = vi.spyOn(fs, "open").mockImplementation(async (path, ...rest) => {
      if (String(path) === lockPath && blocked < 2) {
        blocked++;
        throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
      }
      return (realOpen as any)(path, ...rest);
    });
    try {
      await upsertT3AcpProvider(settingsPath, "ts-1", "One", SHIM, "g-1", 4242);
      expect(readJson().providerInstances["ts-1"].displayName).toBe("One");
      expect(blocked).toBe(2);
    } finally {
      spy.mockRestore();
    }
  });
});

it("manages squad pools, and only deletes leftovers that run TokenShare's connector", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ts-t3-pools-"));
  try {
    const path = join(dir, "settings.json");
    const connector = join(dir, "bin", "tokenshare-connector.cmd");
    const mine = { driver: "acpRegistry", config: { commandPath: "my-own-tool" } };
    writeFileSync(path, JSON.stringify({ providerInstances: { "squad-mine": mine } }));
    const pool = { providerId: "squad-abc-claude-code", displayName: "Claude (Flat)", grantId: "squad-abc-claude-code" };
    await repairT3(path, [pool], connector, 4242);
    expect(Object.keys(JSON.parse(readFileSync(path, "utf8")).providerInstances).sort()).toEqual(["squad-abc-claude-code", "squad-mine"]);
    await repairT3(path, [], connector, 4242);
    expect(Object.keys(JSON.parse(readFileSync(path, "utf8")).providerInstances)).toEqual(["squad-mine"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
