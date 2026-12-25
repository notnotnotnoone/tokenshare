import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Launcher } from "./host";
import { connectorCommand, writeLaunchers } from "./launcher";

const dirs: string[] = [];
function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const PROBE = `
process.stdout.write(JSON.stringify({
  script: process.argv[1],
  args: process.argv.slice(2),
  test: process.env.LAUNCHER_TEST,
  runAsNode: process.env.ELECTRON_RUN_AS_NODE,
}));
if (process.argv.includes("--fail")) process.exit(7);
`;

function probesDir(): { shim: string; cli: string } {
  const dir = join(temp("ts-launcher-scripts-"), "scripts 100% & ' here");
  mkdirSync(dir, { recursive: true });
  const shim = join(dir, "shim.cjs");
  const cli = join(dir, "cli.cjs");
  writeFileSync(shim, PROBE);
  writeFileSync(cli, PROBE);
  return { shim, cli };
}

/** Runs a `.cmd` directly through cmd.exe, the way a native caller would. */
function runBatch(script: string, args: string[]) {
  const comspec = process.env.ComSpec ?? "cmd.exe";
  const inner = [`"${script}"`, ...args.map((arg) => `"${arg}"`)].join(" ");
  return spawnSync(comspec, ["/d", "/s", "/c", `"${inner}"`], {
    windowsVerbatimArguments: true,
    encoding: "utf8",
    timeout: 30_000,
  });
}

describe("writeLaunchers", () => {
  it.runIf(process.platform === "win32")("runs both Windows command scripts with hostile paths and arguments", async () => {
    const dataDir = join(temp("ts-launcher-home-"), "home & ' space");
    const { shim, cli } = probesDir();
    const env = { ELECTRON_RUN_AS_NODE: "1", LAUNCHER_TEST: "value with space & %PATH% ' quote" };
    const launcher: Launcher = { nodeExec: process.execPath, env, shimScript: shim, cliScript: cli };
    const paths = await writeLaunchers(dataDir, launcher, "win32");
    expect(paths.connector).toBe(join(dataDir, "bin", "tokenshare-connector.cmd"));
    expect(paths.cli).toBe(join(dataDir, "bin", "tokenshare.cmd"));
    expect(existsSync(paths.connector)).toBe(true);
    expect(existsSync(paths.cli)).toBe(true);

    const args = ["hello world", "a&b", "it's", "100%"];
    for (const [script, expected, probe] of [
      [paths.connector, "connector", shim],
      [paths.cli, "cli", cli],
    ] as const) {
      const result = runBatch(script, args);
      expect(result.error).toBeUndefined();
      expect(result.stderr).toBe("");
      expect(result.status, expected).toBe(0);
      const got = JSON.parse(result.stdout) as { script: string; args: string[]; test: string; runAsNode: string };
      expect(got.args).toEqual(args);
      expect(got.test).toBe(env.LAUNCHER_TEST);
      expect(got.runAsNode).toBe("1");
      expect(resolve(got.script).toLowerCase()).toBe(resolve(probe).toLowerCase());
    }

    const failed = runBatch(paths.connector, ["--fail"]);
    expect(failed.status).toBe(7);
  });

  it.runIf(process.platform === "win32")("runs from a folder with a non-English name", async () => {
    const dataDir = join(temp("ts-launcher-home-"), "José 中");
    const dir = join(temp("ts-launcher-scripts-"), "Zoë");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "shim.cjs"), PROBE);
    const script = join(dir, "shim.cjs");
    const launcher: Launcher = { nodeExec: process.execPath, env: {}, shimScript: script, cliScript: script };
    const paths = await writeLaunchers(dataDir, launcher, "win32");
    const result = runBatch(paths.connector, ["x"]);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("reads back what a Windows wrapper runs, for programs that refuse batch files", async () => {
    const dataDir = temp("ts-launcher-home-");
    const { shim, cli } = probesDir();
    const env = { ELECTRON_RUN_AS_NODE: "1", LAUNCHER_TEST: "Zoë & 100% %PATH% ' quote" };
    const paths = await writeLaunchers(dataDir, { nodeExec: process.execPath, env, shimScript: shim, cliScript: cli }, "win32");
    const command = connectorCommand(paths.connector);
    expect(command).toEqual({ commandPath: process.execPath, args: [shim], env });

    const result = spawnSync(command.commandPath, [...command.args, "--grant", "a b"], {
      env: { ...process.env, ...command.env },
      encoding: "utf8",
      timeout: 30_000,
      shell: false,
    });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ args: ["--grant", "a b"], test: env.LAUNCHER_TEST, runAsNode: "1" });
  });

  it("runs anything that isn't a Windows wrapper as it is", () => {
    const missing = join(temp("ts-launcher-none-"), "tokenshare-connector.cmd");
    for (const path of ["/home/bo/.tokenshare/bin/tokenshare-connector", missing]) {
      expect(connectorCommand(path)).toEqual({ commandPath: path, args: [], env: {} });
    }
  });

  it.runIf(process.platform !== "win32")("writes executable shell scripts with mode 755", async () => {
    const dataDir = join(temp("ts-launcher-home-"), "home & ' space");
    const { shim, cli } = probesDir();
    const launcher: Launcher = {
      nodeExec: process.execPath,
      env: { ELECTRON_RUN_AS_NODE: "1", LAUNCHER_TEST: "value with space & $HOME ' quote" },
      shimScript: shim,
      cliScript: cli,
    };
    const paths = await writeLaunchers(dataDir, launcher);
    expect(paths.connector).toBe(join(dataDir, "bin", "tokenshare-connector"));
    expect(paths.cli).toBe(join(dataDir, "bin", "tokenshare"));
    for (const [script, probe] of [
      [paths.connector, shim],
      [paths.cli, cli],
    ] as const) {
      expect(statSync(script).mode & 0o777).toBe(0o755);
      const args = ["hello world", "a&b", "it's", "100%"];
      const result = spawnSync(script, args, { encoding: "utf8", timeout: 30_000 });
      expect(result.status).toBe(0);
      const got = JSON.parse(result.stdout) as { script: string; args: string[]; test: string; runAsNode: string };
      expect(got.args).toEqual(args);
      expect(got.test).toBe(launcher.env.LAUNCHER_TEST);
      expect(got.runAsNode).toBe("1");
      expect(resolve(got.script)).toBe(resolve(probe));
    }
    expect(spawnSync(paths.connector, ["--fail"]).status).toBe(7);
  });

  it("refuses values that would break out of an environment line", async () => {
    const dataDir = temp("ts-launcher-bad-");
    const { shim, cli } = probesDir();
    const base: Launcher = { nodeExec: process.execPath, env: {}, shimScript: shim, cliScript: cli };
    await expect(writeLaunchers(dataDir, { ...base, env: { "BAD;NAME": "x" } }, "win32")).rejects.toThrow(
      "Invalid environment variable name",
    );
    await expect(writeLaunchers(dataDir, { ...base, env: { OK: "one\ntwo" } }, "darwin")).rejects.toThrow(
      "line breaks",
    );
    await expect(writeLaunchers(dataDir, { ...base, shimScript: 'bad"name' }, "win32")).rejects.toThrow("double quote");
  });
});
