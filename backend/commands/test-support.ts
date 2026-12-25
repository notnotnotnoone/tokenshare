// Test computers running the whole backend on an in-memory network, in temporary folders.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startBackend } from "../backend";
import type { Backend, Host } from "../host";
import { silentLog, type Log } from "../log";
import { memoryHub } from "../net/memory";
import type { Runtime } from "./context";

export const NOW = 1_800_000_000_000;

export interface ComputerOptions {
  t3?: boolean;
  background?: boolean;
  port?: number;
  autostart?: Host["autostart"];
  updates?: Host["updates"];
  log?: Log;
  clock?: { value: number };
  onStart?: (runtime: Runtime) => void;
}

export interface RunningComputer {
  name: string;
  dir: string;
  t3Dir: string;
  env: NodeJS.ProcessEnv;
  backend: Backend;
  runtime: Runtime;
  clock: { value: number };
  invoke<T = unknown>(command: string, args?: Record<string, unknown>): Promise<T>;
}

export class TestWorld {
  readonly hub = memoryHub();
  readonly dirs: string[] = [];
  readonly computers: RunningComputer[] = [];

  private envFor(dir: string): { env: NodeJS.ProcessEnv; t3Dir: string } {
    const t3Dir = join(dir, "t3");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      TOKENSHARE_HOME: dir,
      T3CODE_HOME: t3Dir,
      HOME: dir,
      USERPROFILE: dir,
      APPDATA: join(dir, "appdata"),
      LOCALAPPDATA: join(dir, "localappdata"),
      ProgramFiles: join(dir, "programfiles"),
      PATH: "",
      Path: "",
      SHELL: "",
    };
    return { env, t3Dir };
  }

  private async open(
    name: string,
    dir: string,
    env: NodeJS.ProcessEnv,
    t3Dir: string,
    options: ComputerOptions,
  ): Promise<RunningComputer> {
    const host: Host = {
      launcher: {
        nodeExec: process.execPath,
        env: {},
        shimScript: join(dir, "scripts", "shim.js"),
        cliScript: join(dir, "scripts", "cli.js"),
      },
      autostart: options.autostart ?? null,
      updates: options.updates ?? null,
    };
    const clock = options.clock ?? { value: NOW };
    let runtime: Runtime | undefined;
    const backend = await startBackend({
      host,
      dataDir: dir,
      env,
      log: options.log ?? silentLog,
      now: () => clock.value,
      network: (key) => this.hub.peer(key),
      port: options.port ?? 0,
      adoptPath: false,
      background: options.background ?? false,
      onStart: (live) => {
        runtime = live;
        live.store.state.displayName = name;
        options.onStart?.(live);
      },
    });
    if (!runtime) throw new Error("backend started without a runtime");
    const running: RunningComputer = {
      name,
      dir,
      t3Dir,
      env,
      backend,
      runtime,
      clock,
      invoke: <T = unknown>(command: string, args?: Record<string, unknown>) =>
        backend.invoke(command, args) as Promise<T>,
    };
    this.computers.push(running);
    return running;
  }

  async computer(name: string, options: ComputerOptions = {}): Promise<RunningComputer> {
    const dir = await mkdtemp(join(tmpdir(), `ts-backend-${name}-`));
    this.dirs.push(dir);
    const { env, t3Dir } = this.envFor(dir);
    if (options.t3) await mkdir(join(t3Dir, "userdata"), { recursive: true });
    return this.open(name, dir, env, t3Dir, options);
  }

  /** Starts a backend in an existing folder, like a fresh launch of the same profile. */
  async computerIn(
    name: string,
    dir: string,
    options: ComputerOptions = {},
  ): Promise<RunningComputer> {
    if (!this.dirs.includes(dir)) this.dirs.push(dir);
    const { env, t3Dir } = this.envFor(dir);
    if (options.t3) await mkdir(join(t3Dir, "userdata"), { recursive: true });
    return this.open(name, dir, env, t3Dir, options);
  }

  async restart(
    previous: RunningComputer,
    options: ComputerOptions = {},
  ): Promise<RunningComputer> {
    await previous.backend.shutdown().catch(() => {});
    return this.open(previous.name, previous.dir, previous.env, previous.t3Dir, {
      ...options,
      clock: options.clock ?? previous.clock,
    });
  }

  async cleanUp(): Promise<void> {
    await Promise.all(this.computers.splice(0).map((computer) => computer.backend.shutdown().catch(() => {})));
    await Promise.all([...new Set(this.dirs.splice(0))].map((dir) => rm(dir, { recursive: true, force: true })));
  }
}

/** A plain request to the loopback daemon, with no automatic headers. */
export function daemonRequest(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body = "",
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const asked = request(
      { host: "127.0.0.1", port, method, path, headers, agent: false, timeout: 10_000 },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    asked.on("error", reject);
    asked.on("timeout", () => asked.destroy(new Error("daemon request timed out")));
    asked.end(body);
  });
}
