// One isolated copy of TokenShare for end-to-end tests: starts the backend and takes JSON
// commands on stdin. Never touches the real home folders; the caller chooses every path.
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { startBackend } from "../../backend/backend";
import type { Host } from "../../backend/host";

const dataDir = process.env.TOKENSHARE_HOME;
const t3Home = process.env.T3CODE_HOME;
const repoRoot = process.env.TOKENSHARE_E2E_ROOT;

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}

if (!dataDir || !t3Home || !repoRoot) {
  fail("driver: TOKENSHARE_HOME, T3CODE_HOME and TOKENSHARE_E2E_ROOT are required");
}

const scratch = resolve(tmpdir()).toLowerCase();
for (const [label, path] of [
  ["TOKENSHARE_HOME", dataDir],
  ["T3CODE_HOME", t3Home],
] as const) {
  const full = resolve(path).toLowerCase();
  if (!full.startsWith(scratch)) fail(`driver: ${label} must be inside the temporary folder, not ${path}`);
}

// Keep stdout for the command protocol only; anything the backend logs goes to stderr.
const err = (...args: unknown[]) => console.error(...args);
console.log = err;
console.info = err;
console.warn = err;
console.debug = err;
console.trace = err;

function write(message: unknown): Promise<void> {
  return new Promise((done) => {
    process.stdout.write(`${JSON.stringify(message)}\n`, () => done());
  });
}

type Request = { id?: unknown; command?: unknown; args?: unknown };

async function main(): Promise<void> {
  const home = resolve(dataDir!);
  const t3 = resolve(t3Home!);
  const root = resolve(repoRoot!);
  const launcherEnv: Record<string, string> = {
    TOKENSHARE_HOME: home,
    T3CODE_HOME: t3,
    TOKENSHARE_ALLOW_LOCAL_REMOTES: "1",
    FAKE_COST_USD: process.env.FAKE_COST_USD ?? "0.25",
  };
  for (const key of ["HOME", "USERPROFILE"]) {
    const value = process.env[key];
    if (value !== undefined) launcherEnv[key] = value;
  }
  const host: Host = {
    launcher: {
      nodeExec: process.execPath,
      env: launcherEnv,
      shimScript: resolve(root, "dist-app", "shim.cjs"),
      guardScript: resolve(root, "dist-app", "guard.cjs"),
      cliScript: resolve(root, "dist-app", "cli.cjs"),
    },
    autostart: null,
  };
  const backend = await startBackend({
    host,
    dataDir: home,
    env: { ...process.env, TOKENSHARE_HOME: home, T3CODE_HOME: t3, TOKENSHARE_ALLOW_LOCAL_REMOTES: "1" },
  });

  let stopping: Promise<void> | null = null;
  const stop = () =>
    (stopping ??= backend.shutdown().catch((error) => {
      console.error("driver: shutdown failed", error);
    }));

  await write({ type: "ready", pid: process.pid });

  let chain: Promise<void> = Promise.resolve();
  const handle = async (raw: string): Promise<void> => {
    const line = raw.trim();
    if (!line) return;
    let request: Request;
    try {
      request = JSON.parse(line) as Request;
    } catch {
      return;
    }
    const id = request.id;
    const command = typeof request.command === "string" ? request.command : "";
    const args = request.args && typeof request.args === "object" && !Array.isArray(request.args)
      ? (request.args as Record<string, unknown>)
      : {};
    try {
      let result: unknown;
      if (command === "invoke") {
        const name = args.command;
        if (typeof name !== "string") throw new Error("invoke needs a command name");
        const payload = args.args && typeof args.args === "object" && !Array.isArray(args.args)
          ? (args.args as Record<string, unknown>)
          : undefined;
        result = await backend.invoke(name, payload);
      } else if (command === "keepRunning") {
        result = backend.keepRunning();
      } else if (command === "ping") {
        result = "pong";
      } else if (command === "shutdown") {
        await stop();
        await write({ id, ok: true, result: null });
        process.exit(0);
      } else {
        throw new Error(`unknown driver command: ${command || "(missing)"}`);
      }
      await write({ id, ok: true, result: result === undefined ? null : result });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await write({ id, ok: false, error: message });
    }
  };

  const input = createInterface({ input: process.stdin });
  input.on("line", (line) => {
    chain = chain.then(() => handle(line)).catch((error) => console.error("driver: request failed", error));
  });
  input.on("close", () => {
    void chain.then(async () => {
      await stop();
      process.exit(0);
    });
  });
}

main().catch((error) => {
  console.error("driver: couldn't start", error);
  process.exit(1);
});
