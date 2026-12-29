// How many git processes a sync starts: each one costs hundreds of milliseconds on a busy computer.
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { randomHex, serial } from "../util";
import type { PackFile, ProjectLink } from "./pack";
import { borrowerSync, findProject, lenderCopies, objectsOf } from "./sync";

const started: string[][] = [];
vi.mock("node:child_process", async (original) => {
  const real = await original<typeof import("node:child_process")>();
  return {
    ...real,
    spawn: (...args: Parameters<typeof real.spawn>) => {
      if (args[0] === "git") started.push(args[1] as string[]);
      return real.spawn(...args);
    },
  };
});

vi.setConfig({ testTimeout: 180_000 });
const execute = promisify(execFile);
const cleanups: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean().catch(() => {});
});

async function world() {
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "ts-direct-")));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const home = join(root, "home");
  await fs.mkdir(home);
  const gitconfig = join(root, "gitconfig");
  await fs.writeFile(gitconfig, "[user]\n  name = Bo\n  email = bo@test.local\n[init]\n  defaultBranch = main\n[core]\n  autocrlf = true\n[protocol \"file\"]\n  allow = always\n");
  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
    HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: "1", GIT_CEILING_DIRECTORIES: root,
  };
  const git = async (folder: string, ...args: string[]) => (await execute("git", ["-C", folder, ...args], { env })).stdout.replace(/\n$/, "");
  // Remotes on this computer are refused, as they are for real.
  const options = { env };
  const data = join(root, "lender");
  const write = async (folder: string, name: string, text: string | Uint8Array) => {
    await fs.mkdir(dirname(join(folder, name)), { recursive: true });
    await fs.writeFile(join(folder, name), text);
  };
  const read = async (folder: string, name: string) => (await fs.readFile(join(folder, name), "utf8")).replaceAll("\r", "");
  const project = join(root, "my project");
  const init = async (folder = project, ...args: string[]) => {
    await git(root, "init", "--quiet", ...args, folder);
    await write(folder, "app.txt", "one\n");
    await git(folder, "add", "-A");
    await git(folder, "commit", "--quiet", "-m", "first");
  };

  /** Both ends of one session, joined by copying files. */
  const session = async ({ id = "sess-1", peer = "a".repeat(64), folder = project } = {}) => {
    const copies = lenderCopies(data, id, { ...options, peer });
    cleanups.push(() => copies.close());
    const exchange = serial();
    const sizes: number[] = [];
    const state = { back: null as PackFile | null, damage: false };
    let asked = { project: "", sha256: false };
    const copyOf = async (from: string, size: number): Promise<PackFile> => {
      const path = join(root, `${randomHex(6)}.pack`);
      await fs.copyFile(from, path);
      return { path, size, remove: () => fs.rm(path, { force: true }) };
    };
    const link: ProjectLink = {
      exchange,
      ask: async (project, sha256) => {
        asked = { project, sha256 };
        return copies.known(project);
      },
      send: async (file, size) => {
        sizes.push(size);
        const there = await copyOf(file, size);
        if (state.damage) await fs.truncate(there.path, Math.floor(size / 2));
        await copies.receive(asked.project, asked.sha256, there);
      },
      arrived: async () => {
        const file = state.back;
        state.back = null;
        return file;
      },
    };
    const sync = borrowerSync(await findProject(folder, options, true), id, options, link);
    const send = async (name = id) => {
      const base = await sync.upload();
      const direct = sync.directFor(base)!;
      const copy = await copies.prepare({ name, remoteUrl: sync.remoteUrl, shadowRef: sync.shadowRef, commit: base, git: sync.gitFor(base), direct });
      return { base, copy, direct };
    };
    const back = async (base: string, name = id) => {
      const result = await copies.commit(name);
      const change = await copies.history(name);
      state.back = await copies.packBack(name, [...(result ? [result] : []), ...(change ? objectsOf(change) : [])]);
      const applied = result ? await sync.bringBack(base, result) : null;
      const notes = change ? await sync.adopt(base, change, true) : [];
      return { result, change, applied, notes };
    };
    return { sync, copies, sizes, state, send, back };
  };
  return { root, env, git, options, data, project, write, read, init, session };
}

describe("syncing again with nothing changed", () => {
  it("starts few git processes, and still puts the copy back as they have it", async () => {
    const w = await world();
    await w.init();
    const s = await w.session();
    const first = await s.send();
    await w.write(first.copy, "app.txt", "the tool's leftover\n");
    await w.write(first.copy, "junk.txt", "junk\n");
    started.length = 0;

    const { copy } = await s.send();

    // The borrower's own commands go through the same spawn, so only the lender's are counted.
    const lender = started.filter((args) => args.some((arg) => arg.includes(w.data)));
    expect(lender.length).toBeLessThanOrEqual(22);
    expect(await w.read(copy, "app.txt")).toBe("one\n");
    await expect(fs.access(join(copy, "junk.txt"))).rejects.toThrow();
  });
});
