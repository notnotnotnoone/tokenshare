// The borrower's T3 Code side: reads the provider entry out of settings.json, starts the
// configured connector, and talks to it with ACP JSON-RPC over stdin/stdout.
import { spawn, type ChildProcess } from "node:child_process";
import { promises as fs } from "node:fs";
import { createInterface } from "node:readline";
import { sleep } from "../../backend/util";

export interface T3Provider {
  id: string;
  displayName: string;
  commandPath: string;
  commandArgs: string[];
  env: Record<string, string>;
  entry: Record<string, any>;
}

export async function readT3Settings(path: string): Promise<Record<string, any>> {
  return JSON.parse((await fs.readFile(path, "utf8")).replace(/^\uFEFF/, "")) as Record<string, any>;
}

export function findT3Provider(
  settings: Record<string, any>,
  match: { grantId?: string; providerInstanceId?: string },
): T3Provider {
  const instances = (settings.providerInstances ?? {}) as Record<string, any>;
  for (const [id, entry] of Object.entries(instances)) {
    if (match.providerInstanceId && id !== match.providerInstanceId) continue;
    const config = entry?.config;
    if (!config || typeof config !== "object" || config.source !== "local") continue;
    if (typeof config.commandPath !== "string") continue;
    const commandArgs = Array.isArray(config.commandArgs) ? (config.commandArgs as unknown[]) : [];
    if (!commandArgs.every((arg) => typeof arg === "string")) continue;
    if (match.grantId) {
      const at = commandArgs.indexOf("--grant");
      if (at < 0 || commandArgs[at + 1] !== match.grantId) continue;
    }
    return {
      id,
      displayName: typeof entry.displayName === "string" ? entry.displayName : id,
      commandPath: config.commandPath,
      commandArgs: commandArgs as string[],
      env: Object.fromEntries(((entry.environment ?? []) as { name: string; value: string }[]).map((one) => [one.name, one.value])),
      entry,
    };
  }
  throw new Error(`T3 Code's settings have no local provider for ${JSON.stringify(match)}`);
}

export interface PromptResult {
  ok: boolean;
  text: string;
  chunks: string[];
  error: string | null;
  response: Record<string, any>;
  notifications: Record<string, any>[];
}

interface Waiting {
  resolve: (message: Record<string, any>) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export interface AcpStartOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  stderrLimit?: number;
}

export class AcpClient {
  #child: ChildProcess;
  #pending = new Map<number | string, Waiting>();
  #nextId = 1;
  #notifications: Record<string, any>[] = [];
  #stderr = "";
  #exited!: Promise<void>;
  #closed = false;

  private constructor(child: ChildProcess) {
    this.#child = child;
  }

  static start(provider: T3Provider, options: AcpStartOptions): AcpClient {
    // T3 Code starts tools without a shell, and refuses batch files.
    if (/[.](cmd|bat)$/i.test(provider.commandPath)) throw new Error(`T3 Code won't start ${provider.commandPath}`);
    const child = spawn(provider.commandPath, provider.commandArgs, {
      cwd: options.cwd,
      env: { ...options.env, ...provider.env },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const client = new AcpClient(child);
    const lines = createInterface({ input: child.stdout! });
    lines.on("line", (line) => client.#onLine(line));
    child.stderr?.on("data", (chunk: Buffer) => {
      client.#stderr = (client.#stderr + chunk.toString("utf8")).slice(-(options.stderrLimit ?? 16000));
    });
    child.on("error", (error) => {
      client.#stderr += `\nspawn error: ${error.message}`;
    });
    child.once("exit", () => {
      const error = new Error(`connector exited\n${client.stderrTail}`);
      for (const waiting of client.#pending.values()) {
        clearTimeout(waiting.timer);
        waiting.reject(error);
      }
      client.#pending.clear();
    });
    client.#exited = new Promise((done) => {
      child.once("exit", () => done());
      child.once("error", () => done());
    });
    return client;
  }

  /** Every notification so far, as T3 Code would get it. */
  get notifications(): readonly Record<string, any>[] {
    return this.#notifications;
  }

  get stderrTail(): string {
    return this.#stderr;
  }

  get pid(): number | undefined {
    return this.#child.pid;
  }

  #onLine(raw: string): void {
    const line = raw.trim();
    if (!line) return;
    let message: Record<string, any>;
    try {
      message = JSON.parse(line) as Record<string, any>;
    } catch {
      return;
    }
    if (message.method !== undefined && message.id === undefined) {
      this.#notifications.push(message);
      return;
    }
    if (message.id !== undefined && message.method === undefined) {
      const waiting = this.#pending.get(message.id as number | string);
      if (!waiting) return;
      this.#pending.delete(message.id as number | string);
      clearTimeout(waiting.timer);
      waiting.resolve(message);
    }
  }

  #write(message: unknown): void {
    if (this.#closed || !this.#child.stdin?.writable) {
      throw new Error(`connector isn't accepting input\n${this.#stderr}`);
    }
    this.#child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  request(method: string, params: Record<string, unknown>, timeoutMs = 60_000): Promise<Record<string, any>> {
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`connector didn't answer ${method} in ${timeoutMs}ms\n${this.#stderr}`));
      }, timeoutMs);
      this.#pending.set(id, { resolve, reject, timer });
      try {
        this.#write({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        this.#pending.delete(id);
        clearTimeout(timer);
        reject(error as Error);
      }
    });
  }

  async initialize(timeoutMs = 30_000): Promise<Record<string, any>> {
    const response = await this.request(
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: "t3-code", version: "0.0.0-e2e" },
      },
      timeoutMs,
    );
    if (response.error) throw new Error(`initialize failed: ${response.error.message ?? JSON.stringify(response.error)}`);
    return response;
  }

  async newSession(cwd: string, timeoutMs = 60_000): Promise<string> {
    const response = await this.request("session/new", { cwd, mcpServers: [] }, timeoutMs);
    if (response.error) {
      throw new Error(`session/new refused: ${response.error.message ?? JSON.stringify(response.error)}`);
    }
    const id = response.result?.sessionId;
    if (typeof id !== "string" || !id) throw new Error(`session/new had no sessionId: ${JSON.stringify(response)}`);
    return id;
  }

  async loadSession(sessionId: string, cwd: string, timeoutMs = 60_000): Promise<Record<string, any>> {
    return this.request("session/load", { sessionId, cwd, mcpServers: [] }, timeoutMs);
  }

  async prompt(sessionId: string, text: string, timeoutMs = 90_000): Promise<PromptResult> {
    const mark = this.#notifications.length;
    const response = await this.request(
      "session/prompt",
      { sessionId, prompt: [{ type: "text", text }] },
      timeoutMs,
    );
    const notifications = this.#notifications.slice(mark);
    const chunks: string[] = [];
    for (const note of notifications) {
      if (note.method !== "session/update") continue;
      const update = note.params?.update;
      if (update?.sessionUpdate !== "agent_message_chunk") continue;
      const content = update.content;
      if (typeof content?.text === "string") chunks.push(content.text);
      else if (Array.isArray(content)) {
        for (const part of content) if (typeof part?.text === "string") chunks.push(part.text);
      }
    }
    const error = response.error
      ? typeof response.error.message === "string"
        ? response.error.message
        : JSON.stringify(response.error)
      : null;
    return {
      ok: !response.error,
      text: chunks.join("\n"),
      chunks,
      error,
      response,
      notifications,
    };
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    try {
      this.#child.stdin?.end();
    } catch {
      // It may already be closed.
    }
    const gone = await Promise.race([this.#exited.then(() => true), sleep(15_000).then(() => false)]);
    if (gone) return;
    const pid = this.#child.pid;
    if (pid && process.platform === "win32") {
      await new Promise<void>((done) => {
        const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
        killer.once("error", () => done());
        killer.once("close", () => done());
      });
    } else {
      try {
        this.#child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
    }
    await Promise.race([this.#exited, sleep(3_000)]);
  }
}
