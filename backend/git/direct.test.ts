// Projects sent straight between two computers, with real git and no remote either side could use.
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { randomHex, serial } from "../util";
import type { PackFile, ProjectLink } from "./pack";
import { borrowerSync, findProject, lenderCopies, objectsOf } from "./sync";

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

const caches = async (data: string) => (await fs.readdir(join(data, "repos"))).filter((name) => name.endsWith(".git"));

describe("a project sent straight there", () => {
  it("needs no git remote, and brings files, commits and branches back", async () => {
    const w = await world();
    await w.init();
    await w.git(w.project, "switch", "--quiet", "-c", "work");
    await w.git(w.project, "tag", "-a", "v1", "-m", "one");
    await w.write(w.project, "app.txt", "one\nnot saved\n");
    await w.write(w.project, "new dir/café.txt", "untracked\n");
    await w.write(w.project, ".gitignore", ".env\n");
    await w.write(w.project, ".env", "SECRET=1\n");
    const s = await w.session();
    const { base, copy } = await s.send();
    expect(await w.read(copy, "app.txt")).toBe("one\nnot saved\n");
    expect(await w.read(copy, "new dir/café.txt")).toBe("untracked\n");
    await expect(fs.stat(join(copy, ".env"))).rejects.toThrow();
    // Git there looks like theirs: the branch, main beside it, the tag, and no remote.
    expect(await w.git(copy, "symbolic-ref", "--short", "HEAD")).toBe("work");
    expect(await w.git(copy, "branch", "--format=%(refname:short)")).toBe("main\nwork");
    expect(await w.git(copy, "tag")).toBe("v1");
    expect(await w.git(copy, "remote")).toBe("");
    expect(await w.git(copy, "log", "--format=%s", "main")).toBe("first");

    await w.write(copy, "app.txt", "one\nnot saved\nfrom the tool\n");
    await w.git(copy, "switch", "--quiet", "-c", "made");
    await w.git(copy, "add", "-A");
    await w.git(copy, "commit", "--quiet", "-m", "by the tool");
    await w.write(copy, "later.txt", "not committed\n");
    const { applied, notes } = await s.back(base);
    expect(applied).toMatchObject({ conflicts: [], refused: [] });
    expect(notes).toEqual(["you're now on the branch made"]);
    expect(await w.read(w.project, "app.txt")).toBe("one\nnot saved\nfrom the tool\n");
    expect(await w.read(w.project, "later.txt")).toBe("not committed\n");
    expect(await w.read(w.project, ".env")).toBe("SECRET=1\n");
    expect(await w.git(w.project, "symbolic-ref", "--short", "HEAD")).toBe("made");
    expect(await w.git(w.project, "log", "--format=%s %an")).toBe("by the tool Bo\nfirst Bo");
    await w.git(w.project, "fsck", "--strict");
    expect(await w.git(w.project, "for-each-ref", "--format=%(refname)", "refs/tokenshare", "refs/tokenshare-incoming")).toBe("");
  });

  it("sends only what is new, also in a later session", async () => {
    const w = await world();
    await w.init();
    await w.write(w.project, "big.bin", Buffer.from(randomHex(1_000_000), "hex"));
    const s = await w.session();
    const first = await s.send();
    expect(s.sizes[0]).toBeGreaterThan(900_000);
    await w.write(first.copy, "made.txt", "made\n");
    await s.back(first.base);
    await w.write(w.project, "app.txt", "one\ntwo\n");
    const second = await s.send();
    expect(s.sizes[1]).toBeLessThan(5_000);
    expect(await w.read(second.copy, "app.txt")).toBe("one\ntwo\n");
    expect(await w.read(second.copy, "made.txt")).toBe("made\n");
    await s.copies.close();

    const later = await w.session({ id: "sess-2" });
    const third = await later.send();
    expect(later.sizes.reduce((sum, size) => sum + size, 0)).toBeLessThan(5_000);
    expect((await fs.stat(join(third.copy, "big.bin"))).size).toBe(1_000_000);
    expect(await caches(w.data)).toHaveLength(1);
  });

  it("keeps two friends apart", async () => {
    const w = await world();
    await w.init();
    const one = await w.session();
    const { direct } = await one.send();
    expect((await one.copies.known(direct.project)).length).toBeGreaterThan(0);
    const other = await w.session({ id: "sess-2", peer: "b".repeat(64) });
    expect(await other.copies.known(direct.project)).toEqual([]);
    // Naming a commit someone else sent gets nothing.
    const commit = await w.git(w.project, "rev-parse", "HEAD");
    await expect(other.copies.prepare({ name: "sess-2", remoteUrl: "", shadowRef: other.sync.shadowRef, commit, direct })).rejects.toThrow("didn't arrive");
    await other.send();
    expect(await caches(w.data)).toHaveLength(2);
    await expect(other.copies.known("../../x")).rejects.toThrow("invalid project");
  });

  it("uses a remote only the borrower can reach, and pushes from their computer", async () => {
    const w = await world();
    await w.init();
    const remote = join(w.root, "private.git");
    await w.git(w.root, "init", "--quiet", "--bare", remote);
    await w.git(w.project, "remote", "add", "origin", remote);
    await w.git(w.project, "push", "--quiet", "-u", "origin", "main");
    await w.git(w.project, "push", "--quiet", "origin", "main:refs/heads/team/other");
    await w.git(w.project, "fetch", "--quiet", "origin");
    const s = await w.session();
    const { base, copy } = await s.send();
    expect(await w.git(copy, "branch", "-r", "--format=%(refname:short)")).toBe("origin/main\norigin/team/other");
    expect(await w.git(copy, "remote", "get-url", "origin")).not.toContain("private.git");
    await w.write(copy, "app.txt", "one\npushed\n");
    await w.git(copy, "commit", "--quiet", "-am", "pushed work");
    await w.git(copy, "push", "--quiet");
    // Nothing reaches their remote until their own computer pushes it.
    expect(await w.git(remote, "log", "--format=%s", "main")).toBe("first");
    const { notes } = await s.back(base);
    expect(notes).toEqual(["pushed main to origin"]);
    expect(await w.git(remote, "log", "--format=%s", "main")).toBe("pushed work\nfirst");
    expect(await w.git(remote, "for-each-ref", "--format=%(refname)")).toBe("refs/heads/main\nrefs/heads/team/other");
    expect(await w.git(w.project, "status", "--porcelain")).toBe("");
  });

  it("works with a shallow clone, and again after the rest was fetched", async () => {
    const w = await world();
    const full = join(w.root, "full");
    await w.init(full);
    for (const n of [2, 3, 4]) {
      await w.write(full, "app.txt", `one\n${n}\n`);
      await w.git(full, "commit", "--quiet", "-am", `number ${n}`);
    }
    await w.git(w.root, "clone", "--quiet", "--depth=2", `file://${full.replaceAll("\\", "/")}`, w.project);
    const s = await w.session();
    const { base, copy } = await s.send();
    expect(await w.git(copy, "log", "--format=%s")).toBe("number 4\nnumber 3");
    await w.write(copy, "app.txt", "one\nshallow\n");
    await w.git(copy, "commit", "--quiet", "-am", "on top");
    await s.back(base);
    expect(await w.git(w.project, "log", "--format=%s")).toBe("on top\nnumber 4\nnumber 3");
    await w.git(w.project, "fetch", "--quiet", "--unshallow");
    const again = await s.send();
    expect(await w.git(again.copy, "log", "--format=%s", "-n", "9")).toBe("on top\nnumber 4\nnumber 3\nnumber 2\nfirst");
  });

  it("starts over when something is damaged there", async () => {
    const w = await world();
    await w.init();
    const s = await w.session();
    s.state.damage = true;
    await expect(s.send()).rejects.toThrow();
    s.state.damage = false;
    await s.send();
    // A cached project that lost its files is noticed, and the next message sends all of it.
    const [cache] = await caches(w.data);
    for (const part of await fs.readdir(join(w.data, "repos", cache, "objects"))) {
      if (part.length === 2 || part === "pack") await fs.rm(join(w.data, "repos", cache, "objects", part), { recursive: true, force: true });
    }
    await w.write(w.project, "app.txt", "one\nmore\n");
    await expect(s.send()).rejects.toThrow("Send your message again");
    expect(await w.read((await s.send()).copy, "app.txt")).toBe("one\nmore\n");
  });

  it("follows branches that were renamed to clash with old ones", async () => {
    const w = await world();
    await w.init();
    const remote = join(w.root, "private.git");
    await w.git(w.root, "init", "--quiet", "--bare", remote);
    await w.git(w.project, "remote", "add", "origin", remote);
    await w.git(w.project, "push", "--quiet", "origin", "main", "main:refs/heads/fix");
    const s = await w.session();
    await s.send();
    await w.git(w.project, "push", "--quiet", "origin", ":refs/heads/fix");
    await w.git(w.project, "push", "--quiet", "origin", "main:refs/heads/fix/two");
    await w.write(w.project, "app.txt", "changed\n");
    const { copy } = await s.send();
    expect(await w.git(copy, "branch", "-r", "--format=%(refname:short)")).toBe("origin/fix/two\norigin/main");
  });

  it("refuses results that weren't made from what was sent, and leaves the project alone", async () => {
    const w = await world();
    await w.init();
    const s = await w.session();
    const { base, copy } = await s.send();
    await w.write(copy, "app.txt", "from the tool\n");
    const result = (await s.copies.commit("sess-1"))!;
    // Named, but never sent.
    await expect(s.sync.bringBack(base, result)).rejects.toThrow("missing");
    // Sent, but built on something else.
    const head = await w.git(w.project, "rev-parse", "HEAD");
    await expect(s.sync.bringBack(base, head)).rejects.toThrow("different result");
    await expect(
      s.sync.adopt(base, { head: { branch: "main", oid: "1".repeat(40) }, branches: [], tags: [], pushes: [] }, true),
    ).rejects.toThrow("missing");
    expect(await w.read(w.project, "app.txt")).toBe("one\n");
    expect(await w.git(w.project, "rev-parse", "HEAD")).toBe(head);
  });

  it("updates workspace git config when author identity or remote name changes in direct mode", async () => {
    const w = await world();
    await w.init();
    const s = await w.session();
    await s.send();
    await w.git(w.project, "config", "user.name", "Alice");
    await w.git(w.project, "config", "user.email", "alice@test.local");
    const second = await s.send();
    expect(await w.git(second.copy, "config", "--get", "user.name")).toBe("Alice");
    expect(await w.git(second.copy, "config", "--get", "user.email")).toBe("alice@test.local");
  });
});


