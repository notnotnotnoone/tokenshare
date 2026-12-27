// Two isolated TokenShare copies (or three, with a second lender), a local bare remote and a borrower's clone for one e2e test.
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpClient, findT3Provider, readT3Settings, type T3Provider } from "./acp";
import { driverBundle, repoRoot } from "./build";
import { Copy, freePorts } from "./copy";
import { E2eProject } from "./git";
import { waitFor } from "./wait";

export interface WorldOptions {
  aName?: string;
  bName?: string;
  /** Adds a second lender with this name. */
  cName?: string;
  bT3Settings?: Record<string, unknown>;
}

const DEFAULT_B_T3_SETTINGS = {
  theme: "dark",
  notificationSound: true,
  providerInstances: {
    "my-own-provider": {
      driver: "acpRegistry",
      displayName: "My own provider",
      enabled: true,
      usageAccess: "allowed",
      config: { source: "local", commandPath: "my-own-tool", commandArgs: [] },
    },
  },
  usageLimitSources: {
    mine: { kind: "http", label: "Mine", url: "http://127.0.0.1:4999/quotas", enabled: true },
  },
};

export class World {
  readonly root: string;
  readonly a: Copy;
  readonly b: Copy;
  /** The second lender, when there is one. */
  readonly c: Copy | null;
  readonly project: E2eProject;
  readonly driverDir: string;
  #connectors = new Set<AcpClient>();

  private constructor(root: string, driverDir: string, a: Copy, b: Copy, c: Copy | null, project: E2eProject) {
    this.root = root;
    this.driverDir = driverDir;
    this.a = a;
    this.b = b;
    this.c = c;
    this.project = project;
  }

  static async create(options: WorldOptions = {}): Promise<World> {
    const shim = join(repoRoot, "dist-app", "shim.cjs");
    await fs.access(shim).catch(() => {
      throw new Error(`The connector bundle is missing at ${shim}. Run "npm run test:e2e" or "npm run build:app" first.`);
    });
    const { file, dir } = await driverBundle();
    const root = await fs.mkdtemp(join(tmpdir(), "tokenshare-e2e-"));
    const [aPort, bPort, cPort] = await freePorts(3);
    const a = await Copy.create({
      root,
      name: "lender",
      port: aPort,
      displayName: options.aName ?? "Ana",
      driverPath: file,
      repoRoot,
      t3Settings: { theme: "light" },
    });
    const b = await Copy.create({
      root,
      name: "borrower",
      port: bPort,
      displayName: options.bName ?? "Bo",
      driverPath: file,
      repoRoot,
      t3Settings: options.bT3Settings ?? DEFAULT_B_T3_SETTINGS,
    });
    const c = options.cName
      ? await Copy.create({ root, name: "lender-2", port: cPort, displayName: options.cName, driverPath: file, repoRoot, t3Settings: { theme: "light" } })
      : null;
    try {
      await a.start();
      await b.start();
      await c?.start();
      const project = await E2eProject.create(root);
      return new World(root, dir, a, b, c, project);
    } catch (error) {
      await a.kill().catch(() => {});
      await b.kill().catch(() => {});
      await c?.kill().catch(() => {});
      await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }).catch(() => {});
      throw error;
    }
  }

  /** Starts the connector script T3 Code on B would run for this grant, exactly from B's settings. */
  async connectFromSettings(grantId: string): Promise<{ client: AcpClient; provider: T3Provider }> {
    const settings = await readT3Settings(this.b.t3SettingsPath);
    const provider = findT3Provider(settings, { grantId });
    const client = AcpClient.start(provider, {
      cwd: this.project.dir,
      env: this.b.isolatedEnv(),
    });
    this.#connectors.add(client);
    return { client, provider };
  }

  async release(client: AcpClient): Promise<void> {
    this.#connectors.delete(client);
    await client.close();
  }

  async waitForShadowRefsGone(timeoutMs = 20_000): Promise<void> {
    await waitFor("remote shadow refs removed", async () => (await this.project.remoteShadowRefs()).length === 0, timeoutMs);
  }

  async cleanup(): Promise<void> {
    const connectors = [...this.#connectors];
    this.#connectors.clear();
    await Promise.all(connectors.map((client) => client.close().catch(() => {})));
    await this.project.close().catch(() => {});
    await this.a.stop().catch(() => this.a.kill().catch(() => {}));
    await this.b.stop().catch(() => this.b.kill().catch(() => {}));
    await this.c?.stop().catch(() => this.c?.kill().catch(() => {}));
    await fs.rm(this.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }).catch(() => {});
  }
}
