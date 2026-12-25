// One TokenShare copy running in its own process with its own home folders and port.
import { spawn, type ChildProcess } from "node:child_process";
import { promises as fs } from "node:fs";
import type { Server } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { DashboardSnapshot } from "../../src/types";
import { sleep } from "../../backend/util";

export interface CopyInit {
  root: string;
  name: string;
  port: number;
  displayName: string;
  driverPath: string;
  repoRoot: string;
  t3Settings?: Record<string, unknown>;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

function checkScratch(root: string): void {
  const tmp = resolve(tmpdir()).toLowerCase();
  const full = resolve(root).toLowerCase();
  if (!full.startsWith(tmp)) throw new Error(`e2e test folders must stay in the temporary folder, not ${root}`);
}

export async function freePorts(count: number): Promise<number[]> {
  const net = await import("node:net");
  const servers: Server[] = [];
  const ports: number[] = [];
  try {
    for (let i = 0; i < count; i++) {
      const server = net.createServer();
      servers.push(server);
      await new Promise<void>((done, fail) => {
        server.once("error", fail);
        server.listen(0, "127.0.0.1", () => {
          server.off("error", fail);
          const address = server.address();
          if (address && typeof address === "object") ports.push(address.port);
          done();
        });
      });
    }
    if (new Set(ports).size !== ports.length) throw new Error("couldn't pick different test ports");
    return ports;
  } finally {
    await Promise.all(servers.map((server) => new Promise<void>((done) => server.close(() => done()))));
  }
}

export class Copy {
  readonly root: string;
  readonly name: string;
  readonly dir: string;
  readonly home: string;
  readonly t3Home: string;
  readonly userHome: string;
  readonly port: number;
  readonly displayName: string;
  readonly driverPath: string;
  readonly repoRoot: string;

  #child: ChildProcess | null = null;
  #pending = new Map<number, Pending>();
  #nextId = 1;
  #stderr = "";
  #exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }> | null = null;
  #exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null;

  private constructor(init: CopyInit) {
    this.root = resolve(init.root);
    checkScratch(this.root);
    this.name = init.name;
    this.dir = join(this.root, init.name);
    this.home = join(this.dir, "tokenshare");
    this.t3Home = join(this.dir, "t3");
    this.userHome = join(this.dir, "home");
    this.port = init.port;
    this.displayName = init.displayName;
    this.driverPath = init.driverPath;
    this.repoRoot = init.repoRoot;
  }

  static async create(init: CopyInit): Promise<Copy> {
    const copy = new Copy(init);
    await fs.mkdir(copy.home, { recursive: true });
    await fs.mkdir(join(copy.t3Home, "userdata"), { recursive: true });
    await fs.mkdir(copy.userHome, { recursive: true });
    const state = {
      schema: 2,
      displayName: init.displayName,
      lendingEnabled: true,
      daemonPort: init.port,
    };
    await fs.writeFile(join(copy.home, "state.json"), JSON.stringify(state, null, 2));
    const settings = init.t3Settings ?? {
      theme: "dark",
      displayName: `${init.displayName}'s T3 Code`,
      notificationSound: true,
    };
    await fs.writeFile(join(copy.t3Home, "userdata", "settings.json"), JSON.stringify(settings, null, 2));
    return copy;
  }

  get statePath(): string {
    return join(this.home, "state.json");
  }

  get t3SettingsPath(): string {
    return join(this.t3Home, "userdata", "settings.json");
  }

  get running(): boolean {
    return !!this.#child && this.#exitInfo === null;
  }

  get stderrTail(): string {
    return this.#stderr;
  }

  #env(): NodeJS.ProcessEnv {
    const nodePath = [join(this.repoRoot, "node_modules"), process.env.NODE_PATH ?? ""]
      .filter(Boolean)
      .join(delimiter);
    return {
      ...process.env,
      TOKENSHARE_HOME: this.home,
      T3CODE_HOME: this.t3Home,
      HOME: this.userHome,
      USERPROFILE: this.userHome,
      XDG_CONFIG_HOME: this.userHome,
      TOKENSHARE_E2E_ROOT: this.repoRoot,
      TOKENSHARE_ALLOW_LOCAL_REMOTES: "1",
      FAKE_COST_USD: "0.25",
      NO_PROXY: "*",
      no_proxy: "*",
      NODE_PATH: nodePath,
    };
  }

  async start(): Promise<void> {
    if (this.running) return;
    const child = spawn(process.execPath, [this.driverPath], {
      cwd: this.repoRoot,
      env: this.#env(),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.#child = child;
    this.#exitInfo = null;
    this.#stderr = "";
    this.#pending.clear();
    const lines = createInterface({ input: child.stdout! });
    lines.on("line", (line) => this.#onLine(line));
    child.stderr?.on("data", (chunk: Buffer) => {
      this.#stderr = (this.#stderr + chunk.toString("utf8")).slice(-24000);
    });
    child.once("error", (error) => {
      this.#stderr += `\nspawn error: ${error.message}`;
    });
    this.#exited = new Promise((done) => {
      child.once("exit", (code, signal) => {
        this.#exitInfo = { code, signal };
        this.#child = null;
        const error = new Error(`${this.name} stopped (code ${code}, signal ${signal})\n${this.#stderr}`);
        for (const pending of this.#pending.values()) {
          clearTimeout(pending.timer);
          pending.reject(error);
        }
        this.#pending.clear();
        if (this.#ready) {
          if (this.#readyTimer) clearTimeout(this.#readyTimer);
          this.#readyTimer = null;
          const ready = this.#ready;
          this.#ready = null;
          ready.fail(error);
        }
        done({ code, signal });
      });
    });

    await new Promise<void>((done, fail) => {
      this.#ready = { done, fail };
      this.#readyTimer = setTimeout(() => {
        this.#ready = null;
        fail(new Error(`${this.name} didn't start in time\n${this.#stderr}`));
      }, 120_000);
    });
  }

  #ready: { done: () => void; fail: (error: Error) => void } | null = null;
  #readyTimer: NodeJS.Timeout | null = null;

  #onLine(raw: string): void {
    const line = raw.trim();
    if (!line) return;
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    if (message.type === "ready") {
      if (this.#readyTimer) clearTimeout(this.#readyTimer);
      this.#readyTimer = null;
      const ready = this.#ready;
      this.#ready = null;
      ready?.done();
      return;
    }
    const id = typeof message.id === "number" ? message.id : null;
    if (id === null) return;
    const pending = this.#pending.get(id);
    if (!pending) return;
    this.#pending.delete(id);
    clearTimeout(pending.timer);
    if (message.ok === true) pending.resolve(message.result);
    else pending.reject(new Error(typeof message.error === "string" ? message.error : `${this.name} refused the request`));
  }

  #send(command: string, args: Record<string, unknown> | undefined, timeoutMs: number): Promise<unknown> {
    const child = this.#child;
    if (!child || !child.stdin || this.#exitInfo !== null) {
      return Promise.reject(new Error(`${this.name} is not running\n${this.#stderr}`));
    }
    const id = this.#nextId++;
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        rejectPromise(new Error(`${this.name} didn't answer ${command} in ${timeoutMs}ms\n${this.#stderr}`));
      }, timeoutMs);
      this.#pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer });
      child.stdin!.write(`${JSON.stringify({ id, command, args })}\n`, (error) => {
        if (!error) return;
        const pending = this.#pending.get(id);
        if (!pending) return;
        this.#pending.delete(id);
        clearTimeout(pending.timer);
        pending.reject(new Error(`${this.name} couldn't take ${command}: ${error.message}`));
      });
    });
  }

  async invoke<T = unknown>(
    command: string,
    args: Record<string, unknown> = {},
    timeoutMs = 120_000,
  ): Promise<T> {
    return (await this.#send("invoke", { command, args }, timeoutMs)) as T;
  }

  async dashboard(): Promise<DashboardSnapshot> {
    return this.invoke<DashboardSnapshot>("get_dashboard");
  }

  async stop(): Promise<void> {
    const child = this.#child;
    if (!child) return;
    try {
      await this.#send("shutdown", undefined, 30_000);
    } catch {
      // Fall through to waiting and then killing.
    }
    const exited = await Promise.race([
      this.#exited?.then(() => true) ?? Promise.resolve(true),
      sleep(15_000).then(() => false),
    ]);
    if (!exited) await this.kill();
  }

  async kill(): Promise<void> {
    const child = this.#child;
    if (!child) return;
    const pid = child.pid;
    if (pid && process.platform === "win32") {
      await new Promise<void>((done) => {
        const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
        killer.once("error", () => {
          try {
            child.kill();
          } catch {
            // Already gone.
          }
          done();
        });
        killer.once("close", () => done());
      });
    } else {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
    }
    await Promise.race([this.#exited ?? Promise.resolve(), sleep(5_000)]);
  }

  async restart(): Promise<void> {
    await this.stop();
    await this.start();
  }

  async readState(): Promise<Record<string, any>> {
    return JSON.parse(await fs.readFile(this.statePath, "utf8")) as Record<string, any>;
  }

  async readT3Settings(): Promise<Record<string, any>> {
    return JSON.parse(await fs.readFile(this.t3SettingsPath, "utf8")) as Record<string, any>;
  }

  /** Environment for test-run git commands on this copy's project, isolated from the real home. */
  gitEnv(): NodeJS.ProcessEnv {
    return {
      ...process.env,
      HOME: this.userHome,
      USERPROFILE: this.userHome,
      XDG_CONFIG_HOME: this.userHome,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(this.userHome, ".gitconfig"),
      GIT_TERMINAL_PROMPT: "0",
      LC_ALL: "C",
    };
  }

  /** Environment a program on this computer (such as T3 Code's connector) would see. */
  isolatedEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
    return {
      ...process.env,
      TOKENSHARE_HOME: this.home,
      T3CODE_HOME: this.t3Home,
      HOME: this.userHome,
      USERPROFILE: this.userHome,
      XDG_CONFIG_HOME: this.userHome,
      TOKENSHARE_ALLOW_LOCAL_REMOTES: "1",
      FAKE_COST_USD: "0.25",
      NO_PROXY: "*",
      no_proxy: "*",
      ...extra,
    };
  }
}
