// Everything TokenShare remembers, in ~/.tokenshare: saved state, this computer's network key,
// and the facts that only matter while it runs.
import { createHash, randomBytes } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import net from "node:net";
import { homedir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { silentLog, type Log } from "./log";
import { registerSecret } from "./redact";
import { persistedState, type ActiveSession, type PersistedState, type PlanLeft, type QuotaReading } from "./types";
import { errorText, serial, shortName, writeAtomic } from "./util";

/** 1 is the Rust app, 2 is 0.4, and 3 ended squad pools. */
export const SCHEMA = 3;

/** `TOKENSHARE_HOME` moves it, for trying things without touching the real one. */
export const defaultDataDir = (env = process.env) => env.TOKENSHARE_HOME || join(homedir(), ".tokenshare");

export function defaultState(): PersistedState {
  let user = "Me";
  try {
    user = shortName(userInfo().username) || user;
  } catch {
    // Some systems have no user entry.
  }
  return persistedState.parse({
    schema: SCHEMA,
    displayName: user,
    lendingEnabled: true,
    localProviders: [
      { id: "claude-code", displayName: "Claude Code", kind: "claudeCode", commandPath: "claude-agent-acp", commandArgs: [], enabled: true },
      { id: "opencode", displayName: "OpenCode", kind: "openCode", commandPath: "opencode", commandArgs: ["acp"], enabled: true },
    ],
  });
}

export class Store {
  /** Why the saved data couldn't be read, until the user has seen it. */
  loadError: string | null = null;
  readonly activeSessions: ActiveSession[] = [];
  /** Project copies a running session is using. */
  readonly foldersInUse = new Set<string>();
  /** Each lender tool's own plan limits, by local provider id, as last read. */
  readonly quotaReadings = new Map<string, QuotaReading>();
  /** Which squad members answered the last time we tried, by peer id. */
  readonly reached = new Map<string, boolean>();
  /** What squad members said they have left on their own plans, by peer id. */
  readonly plans = new Map<string, { plans: PlanLeft[]; at: number }>();
  /** Friends' shares that T3 Code on this computer has open, once per session. */
  #using: string[] = [];
  #queue = serial();

  private constructor(
    readonly dataDir: string,
    public state: PersistedState,
  ) {}

  static async open(dataDir: string, log: Log = silentLog): Promise<Store> {
    await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
    const path = join(dataDir, "state.json");
    let raw: string | null = null;
    try {
      raw = await fs.readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (raw === null) {
      const store = new Store(dataDir, defaultState());
      await store.save();
      return store;
    }
    let state: PersistedState;
    try {
      state = persistedState.parse(JSON.parse(raw.replace(/^﻿/, "")));
    } catch (error) {
      // The next save would overwrite codes and squads that could still be rescued, so keep a copy.
      const aside = join(dataDir, `state.unreadable-${Date.now()}.json`);
      await fs.copyFile(path, aside);
      log.error(`Couldn't read saved data, kept a copy at ${aside}`, error);
      const store = new Store(dataDir, defaultState());
      store.loadError = `TokenShare couldn't read its saved data, so it started fresh. The old file is kept at ${aside}. (${errorText(error).slice(0, 200)})`;
      return store;
    }
    const store = new Store(dataDir, state);
    if (state.schema < SCHEMA) await store.#upgrade(raw);
    store.#hideSecrets();
    return store;
  }

  async #upgrade(raw: string): Promise<void> {
    // The old app can still use this copy if this version doesn't work out.
    await fs.writeFile(join(this.dataDir, this.state.schema < 2 ? "state.v030.json" : "state.v041.json"), raw, { flag: "wx", mode: 0o600 }).catch((error) => {
      if (error.code !== "EEXIST") throw error;
    });
    // Version 1 assumed the whole plan was left until told otherwise, which let a safety floor do nothing.
    if (this.state.schema < 2 && this.state.lenderRemainingPct === 100) this.state.lenderRemainingPct = null;
    // Pools are gone. What was in them has to be sent to people again.
    for (const grant of this.state.issuedGrants) if (grant.squadId !== null) grant.revoked = true;
    this.state.schema = SCHEMA;
    await this.save();
  }

  #hideSecrets(): void {
    for (const grant of this.state.issuedGrants) registerSecret(grant.secret);
    for (const borrowed of this.state.borrowedGrants) registerSecret(borrowed.ticket.secret);
    for (const offer of this.state.offers) for (const { ticket } of offer.items) registerSecret(ticket.secret);
    for (const squad of this.state.squads) {
      registerSecret(squad.secret);
      for (const member of Object.values(squad.members)) for (const share of member.shares) registerSecret(share.secret);
    }
  }

  save(): Promise<void> {
    this.#hideSecrets();
    return this.#queue(() => writeAtomic(join(this.dataDir, "state.json"), JSON.stringify(this.state, null, 2)));
  }

  /** Changes the state and saves it. `change` must finish without waiting for anything. */
  async update<T>(change: (state: PersistedState) => T): Promise<T> {
    const result = change(this.state);
    await this.save();
    return result;
  }

  /** This computer's 32-byte network key, made once. Sent codes point at it, so it never changes. */
  async identity(): Promise<Buffer> {
    const path = join(this.dataDir, "identity.key");
    if (!(await fs.stat(path).then(() => true, () => false))) {
      const temp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
      const handle = await fs.open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
      try {
        try {
          await handle.writeFile(randomBytes(32));
          await handle.sync();
        } finally {
          await handle.close();
        }
        try {
          await fs.link(temp, path);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST") {
            // Another process created it first.
          } else {
            // Some file systems have no hard links.
            await fs.copyFile(temp, path, constants.COPYFILE_EXCL).catch((copyError: NodeJS.ErrnoException) => {
              if (copyError.code !== "EEXIST") throw copyError;
            });
          }
        }
      } finally {
        await fs.rm(temp, { force: true }).catch(() => {});
      }
    }
    const key = await fs.readFile(path);
    if (key.length !== 32) throw new Error(`${path} is damaged`);
    return key;
  }

  using(): string[] {
    return [...this.#using];
  }

  /** Notes that this computer runs on a friend's share, until the returned function is called. */
  useShare(grantId: string): () => void {
    this.#using.push(grantId);
    let done = false;
    return () => {
      const at = this.#using.indexOf(grantId);
      if (!done && at >= 0) this.#using.splice(at, 1);
      done = true;
    };
  }
}

/** A name only one running program can hold, freed by the system even after a crash. */
function lockAddress(dataDir: string): string {
  const full = resolve(dataDir);
  const hash = createHash("sha1").update(process.platform === "win32" ? full.toLowerCase() : full).digest("hex").slice(0, 16);
  if (process.platform === "win32") return `\\\\.\\pipe\\tokenshare-${hash}`;
  const inside = join(full, "app.sock");
  return Buffer.byteLength(inside) < 100 ? inside : `/tmp/tokenshare-${hash}.sock`;
}

const answers = (address: string) =>
  new Promise<boolean>((done) => {
    const socket = net.connect(address);
    const finish = (ok: boolean) => {
      socket.destroy();
      done(ok);
    };
    socket.setTimeout(500, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });

/** Resolves symlinks and Windows 8.3 short names so lock names match across callers. */
const canonicalDir = (dataDir: string) => fs.realpath(dataDir).catch(() => resolve(dataDir));

/** Whether the app (or a command changing things) has this folder open. */
export async function isHeld(dataDir: string): Promise<boolean> {
  return answers(lockAddress(await canonicalDir(dataDir)));
}

/** Claims the folder, so the app and the command never overwrite each other's saved state. */
export async function holdFolder(dataDir: string): Promise<() => Promise<void>> {
  await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
  const address = lockAddress(await canonicalDir(dataDir));
  const server = net.createServer((socket) => socket.end());
  const listen = () =>
    new Promise<void>((done, failed) => {
      server.once("error", failed);
      server.listen(address, () => (server.off("error", failed), done()));
    });
  try {
    await listen();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // A Unix socket file outlives a crash. Only take it over once nobody answers on EADDRINUSE.
    if (
      process.platform === "win32" ||
      code !== "EADDRINUSE" ||
      (await answers(address))
    ) {
      server.close();
      throw code === "EADDRINUSE"
        ? new Error("Another TokenShare is using this folder")
        : error;
    }
    await fs.rm(address, { force: true });
    try {
      await listen();
    } catch (retryError) {
      server.close();
      throw retryError;
    }
  }
  server.unref();
  return () => new Promise<void>((done) => server.close(() => done()));
}
