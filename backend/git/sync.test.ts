// Real git in temporary folders, with a bare repository on disk standing in for the shared remote.
import { execFile, spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sleep } from "../util";
import {
  BACKUP_REF, borrowerSync, copiesDir, describeApplied, findProject, lenderCopies, SyncError, sweepCopies,
  type BorrowerSync, type LenderCopies,
} from "./sync";

vi.setConfig({ testTimeout: 180_000 });
const execute = promisify(execFile);
const cleanups: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean().catch(() => {});
});

/** Settings that have broken sync before, as a user's own git config. */
const GITCONFIG = `[user]
  name = Daniel
  email = daniel@test.local
[init]
  defaultBranch = main
[core]
  autocrlf = true
  symlinks = false
[status]
  showUntrackedFiles = no
[diff]
  noprefix = true
  external = no-such-diff-tool
[push]
  gpgSign = true
  followTags = true
`;

async function world() {
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "ts-sync-")));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const home = join(root, "home");
  await fs.mkdir(home);
  const gitconfig = join(root, "gitconfig");
  await fs.writeFile(gitconfig, GITCONFIG);
  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: home,
    GIT_CONFIG_GLOBAL: gitconfig,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CEILING_DIRECTORIES: root,
  };
  const git = async (folder: string, ...args: string[]) =>
    (await execute("git", ["-C", folder, ...args], { env })).stdout.replace(/\n$/, "");
  const remote = join(root, "remote.git");
  const project = join(root, "my project");
  await git(root, "init", "--quiet", "--bare", remote);
  await git(root, "clone", "--quiet", remote, project);
  const options = { env, allowLocalRemotes: true };
  const data = join(root, "lender");

  const write = async (folder: string, name: string, text: string | Uint8Array) => {
    await fs.mkdir(dirname(join(folder, name)), { recursive: true });
    await fs.writeFile(join(folder, name), text);
  };
  const read = (folder: string, name: string) => fs.readFile(join(folder, name), "utf8");
  const commit = async (files: Record<string, string>) => {
    for (const [name, text] of Object.entries(files)) await write(project, name, text);
    await git(project, "add", "-A");
    await git(project, "commit", "--quiet", "-m", "work");
    await git(project, "-c", "push.gpgSign=false", "push", "--quiet", "origin", "HEAD");
  };
  const refs = () => git(remote, "for-each-ref", "--format=%(refname)", "refs/tokenshare");

  /** Both ends of one session. */
  const session = async (id = "sess-1") => {
    const sync = borrowerSync(await findProject(project, options), id, options);
    const copies = lenderCopies(data, id, { ...options, retryRemoveMs: [500, 1000, 2000, 4000] });
    cleanups.push(() => copies.close());
    return { sync, copies };
  };
  return { root, env, git, remote, project, data, options, write, read, commit, refs, session };
}

async function send(sync: BorrowerSync, copies: LenderCopies, name = "sess-1") {
  const base = await sync.upload();
  const copy = await copies.prepare({ name, remoteUrl: sync.remoteUrl, shadowRef: sync.shadowRef, commit: base });
  return { base, copy };
}

describe("a turn", () => {
  it("takes unsaved work there and the tool's changes back, leaving branch and index alone", async () => {
    const w = await world();
    await w.commit({ "app.txt": "one\n", "gone.txt": "bye\n", "staged.txt": "a\n", ".gitignore": "*.log\n" });
    await w.write(w.project, "app.txt", "one\nnot saved\n");
    await w.write(w.project, "staged.txt", "a\nstaged\n");
    await w.git(w.project, "add", "staged.txt");
    await w.write(w.project, "new dir/café file (1).txt", "untracked\n");
    await fs.rm(join(w.project, "gone.txt"));
    await w.write(w.project, "debug.log", "ignored\n");
    // The user's own hook must not get in the way.
    await w.write(w.project, ".git/hooks/pre-push", "#!/bin/sh\nexit 1\n");
    const untouched = async () => [
      await w.git(w.project, "symbolic-ref", "HEAD"),
      await w.git(w.project, "for-each-ref", "refs/heads", "refs/stash"),
      (await fs.readFile(join(w.project, ".git", "index"))).toString("base64"),
    ];
    const before = await untouched();
    const { sync, copies } = await w.session();

    const { base, copy } = await send(sync, copies);
    expect(await w.read(copy, "app.txt")).toBe("one\nnot saved\n");
    expect(await w.read(copy, "staged.txt")).toBe("a\nstaged\n");
    expect(await w.read(copy, "new dir/café file (1).txt")).toBe("untracked\n");
    await expect(fs.stat(join(copy, "gone.txt"))).rejects.toThrow();
    await expect(fs.stat(join(copy, "debug.log"))).rejects.toThrow();

    await w.write(copy, "app.txt", "one\nnot saved\nfrom the tool\n");
    await w.write(copy, "made/here.txt", "made\n");
    await fs.rm(join(copy, "staged.txt"));
    const result = (await copies.commit("sess-1"))!;
    const applied = await sync.bringBack(base, result);
    expect(applied).toMatchObject({ conflicts: [], refused: [], patch: null });
    expect(applied.changed.sort()).toEqual(["app.txt", "made/here.txt", "staged.txt"]);
    expect((await w.read(w.project, "app.txt")).replaceAll("\r", "")).toBe("one\nnot saved\nfrom the tool\n");
    expect((await w.read(w.project, "made/here.txt")).replaceAll("\r", "")).toBe("made\n");
    await expect(fs.stat(join(w.project, "staged.txt"))).rejects.toThrow();
    expect(await w.read(w.project, "debug.log")).toBe("ignored\n");
    expect(await untouched()).toEqual(before);
    // What the files were before the turn changed them can still be had.
    expect(await w.git(w.project, "show", `${BACKUP_REF}:staged.txt`)).toBe("a\nstaged");

    // Applying the same result again changes nothing.
    expect(await sync.bringBack(base, result)).toMatchObject({ changed: [], conflicts: [] });

    // Work the tool committed itself comes back, as one commit on what was sent.
    const second = await send(sync, copies);
    expect(await copies.commit("sess-1")).toBeNull();
    await w.write(second.copy, "own.txt", "committed by the tool\n");
    await w.git(second.copy, "add", "-A");
    await w.git(second.copy, "commit", "--quiet", "-m", "x");
    const own = (await copies.commit("sess-1"))!;
    expect(await w.git(w.remote, "rev-list", "--parents", "-n", "1", own)).toBe(`${own} ${second.base}`);
    expect((await sync.bringBack(second.base, own)).changed).toEqual(["own.txt"]);
    expect(await untouched()).toEqual(before);

    // Nothing is left on the lender or on the shared remote.
    await copies.close();
    await copies.deleteRemoteSnapshot();
    await sync.close();
    expect(await w.refs()).toBe("");
    expect(await fs.readdir(copiesDir(w.data))).toEqual([]);
  });

  it("keeps the rest of the turn when a file was also changed here (SIM-13)", async () => {
    const w = await world();
    const lines = "1\n2\n3\n4\n5\n6\n7\n8\n9\n";
    await w.commit({ "both.txt": lines, "apart.txt": lines, "removed.txt": "old\n" });
    const { sync, copies } = await w.session();
    const { base, copy } = await send(sync, copies);
    await w.write(copy, "both.txt", lines.replace("5\n", "5 from the tool\n"));
    await w.write(copy, "apart.txt", lines.replace("1\n", "1 from the tool\n"));
    await fs.rm(join(copy, "removed.txt"));
    await w.write(copy, "added.txt", "added\n");
    const result = (await copies.commit("sess-1"))!;

    await w.write(w.project, "both.txt", lines.replace("5\n", "5 from me\n"));
    await w.write(w.project, "apart.txt", lines.replace("9\n", "9 from me\n"));
    await w.write(w.project, "removed.txt", "old, but edited\n");
    const applied = await sync.bringBack(base, result);

    expect(applied.conflicts.sort()).toEqual(["both.txt", "removed.txt"]);
    expect(applied.changed.sort()).toEqual(["added.txt", "apart.txt"]);
    expect(await w.read(w.project, "both.txt")).toBe(lines.replace("5\n", "5 from me\n"));
    expect(await w.read(w.project, "removed.txt")).toBe("old, but edited\n");
    expect((await w.read(w.project, "apart.txt")).replaceAll("\r", "")).toBe(
      lines.replace("1\n", "1 from the tool\n").replace("9\n", "9 from me\n"),
    );
    const patch = await fs.readFile(applied.patch!, "utf8");
    expect(patch).toContain("+5 from the tool");
    expect(patch).toContain("a/both.txt");
    expect(describeApplied(applied)).toContain("both.txt");
    expect(describeApplied(applied)).toContain(".patch");
  });

  it("gives the tool the files byte for byte and keeps each file's line endings (SIM-11)", async () => {
    const w = await world();
    const binary = Uint8Array.from([0, 13, 10, 255, 0, 10]);
    await w.commit({ ".gitattributes": "* text=auto\n", "lf.txt": "a\nb\n", "windows.txt": "a\r\nb\r\n" });
    await w.write(w.project, "raw.bin", binary);
    const { sync, copies } = await w.session();
    const { base, copy } = await send(sync, copies);
    expect(await w.read(copy, "lf.txt")).toBe("a\nb\n");
    expect(await w.read(copy, "windows.txt")).toBe("a\nb\n");
    expect(new Uint8Array(await fs.readFile(join(copy, "raw.bin")))).toEqual(binary);

    await w.write(copy, "lf.txt", "a\r\nb\r\nc\r\n");
    await w.write(copy, "windows.txt", "a\nb\nc\n");
    const result = (await copies.commit("sess-1"))!;
    const applied = await sync.bringBack(base, result);
    expect(applied.conflicts).toEqual([]);
    expect(await w.read(w.project, "lf.txt")).toBe("a\nb\nc\n");
    expect(await w.read(w.project, "windows.txt")).toBe("a\r\nb\r\nc\r\n");
    expect(new Uint8Array(await fs.readFile(join(w.project, "raw.bin")))).toEqual(binary);
  });

  it("still sees edits to files marked assume-unchanged or skip-worktree (M-03)", async () => {
    const w = await world();
    await w.commit({ "hidden.txt": "one\n", "sparse.txt": "old\n", "kept.txt": "kept\n" });
    await w.git(w.project, "update-index", "--assume-unchanged", "hidden.txt");
    await w.git(w.project, "update-index", "--skip-worktree", "sparse.txt");
    await w.write(w.project, "hidden.txt", "one\nchanged anyway\n");
    await w.write(w.project, "sparse.txt", "old\nchanged in sparse checkout\n");
    await fs.rm(join(w.project, "kept.txt"));
    await w.git(w.project, "update-index", "--skip-worktree", "kept.txt");
    const { sync, copies } = await w.session();
    const { copy } = await send(sync, copies);
    expect((await w.read(copy, "hidden.txt")).replaceAll("\r", "")).toBe("one\nchanged anyway\n");
    expect((await w.read(copy, "sparse.txt")).replaceAll("\r", "")).toBe("old\nchanged in sparse checkout\n");
    // A skip-worktree file that isn't in the checkout stays as it was in HEAD.
    expect((await w.read(copy, "kept.txt")).replaceAll("\r", "")).toBe("kept\n");
  });

  it("works for two sessions on one project at once (SIM-02)", async () => {
    const w = await world();
    await w.commit({ "app.txt": "one\n" });
    const sessions = await Promise.all(["a", "b", "c"].map((id) => w.session(id)));
    const sent = [];
    for (const [i, { sync, copies }] of sessions.entries()) {
      const { base, copy } = await send(sync, copies, "abc"[i]);
      await w.write(copy, `${"abc"[i]}.txt`, "made\n");
      sent.push({ sync, base, result: (await copies.commit("abc"[i]))! });
    }
    const applied = await Promise.all(sent.map(({ sync, base, result }) => sync.bringBack(base, result)));
    expect(applied.map((one) => one.changed)).toEqual([["a.txt"], ["b.txt"], ["c.txt"]]);
  });
});

describe("what must not be sent or started", () => {
  it("refuses a project with no commits before any quota is spent (SIM-07)", async () => {
    const w = await world();
    await w.write(w.project, "draft.txt", "first\n");
    const { sync } = await w.session();
    const refused = await sync.upload().catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(SyncError);
    expect(refused).toMatchObject({ blocksTurn: true, message: expect.stringContaining("no commits yet") });
    expect(await w.refs()).toBe("");
    // The same session works once there is a commit.
    await w.commit({ "draft.txt": "first\n" });
    expect(await sync.upload()).toMatch(/^[0-9a-f]{40}$/);
  });

  it("says what is missing without blocking when there is nothing to sync", async () => {
    const w = await world();
    const plain = join(w.root, "plain");
    await fs.mkdir(plain);
    await expect(findProject(plain, w.options)).rejects.toMatchObject({ blocksTurn: false, message: "this project isn't in git" });
    await w.git(w.project, "remote", "remove", "origin");
    await expect(findProject(w.project, w.options)).rejects.toMatchObject({
      blocksTurn: false,
      message: "this project has no git remote named origin",
    });
    await w.git(w.project, "remote", "add", "origin", w.remote);
    await expect(findProject(w.project, { env: w.env })).rejects.toMatchObject({
      blocksTurn: false,
      message: expect.stringContaining("needs an https or ssh address"),
    });
  });

  it("finds the folder within the project, the right remote, and hides its password", async () => {
    const w = await world();
    await w.commit({ "apps/web/index.txt": "x\n" });
    await w.git(w.project, "remote", "rename", "origin", "company");
    await w.git(w.project, "remote", "set-url", "company", "https://me:ghp_secretsecret@example.invalid/a/b.git");
    const found = await findProject(join(w.project, "apps", "web"), { env: w.env });
    expect(found).toMatchObject({
      subfolder: "apps/web",
      remote: "company",
      remoteUrl: "https://example.invalid/a/b.git",
      fetchFrom: "company",
    });
  });

  it("uploads a project holding a repository that was never committed to", async () => {
    const w = await world();
    await w.commit({ "app.txt": "one\n" });
    await w.git(w.project, "init", "--quiet", "scratch");
    await w.write(w.project, "scratch/x.txt", "x\n");
    await w.write(w.project, "also.txt", "also\n");
    const { sync, copies } = await w.session();
    const { copy } = await send(sync, copies);
    expect(await w.read(copy, "also.txt")).toBe("also\n");
  });

  it("leaves no snapshot behind when the session ends during a slow push (SIM-06)", async () => {
    const w = await world();
    await w.commit({ "app.txt": "one\n" });
    await w.write(w.remote, "hooks/pre-receive", "#!/bin/sh\nsleep 4\n");
    await fs.chmod(join(w.remote, "hooks", "pre-receive"), 0o755);
    for (const grace of [100, 30_000]) {
      const { sync } = await w.session(`slow-${grace}`);
      const upload = sync.upload().catch((error: unknown) => error);
      await sleep(1500);
      await sync.close(grace);
      await upload;
      await sleep(4000);
      expect(await w.refs()).toBe("");
      await expect(sync.upload()).rejects.toThrow("this session has ended");
    }
  });
});

describe("a hostile other computer", () => {
  it("is refused by the lender before anything is written", async () => {
    const w = await world();
    await w.commit({ "app.txt": "one\n" });
    const copies = lenderCopies(w.data, "sess-1", { env: w.env });
    const oid = "a".repeat(40);
    const good = { name: "sess-1", remoteUrl: "https://example.invalid/a.git", shadowRef: "refs/tokenshare/sess-1", commit: oid };
    for (const bad of [
      { name: "../../home" },
      { name: "NUL" },
      { shadowRef: "refs/tokenshare/other" },
      { shadowRef: "HEAD:refs/heads/main" },
      { commit: "--upload-pack=calc" },
      { remoteUrl: "--upload-pack=calc" },
      { remoteUrl: "ext::sh -c calc" },
      { remoteUrl: w.remote },
      { remoteUrl: `file://${w.remote}` },
    ]) {
      await expect(copies.prepare({ ...good, ...bad }), JSON.stringify(bad)).rejects.toThrow(SyncError);
    }
    await expect(copies.open("../x", null)).rejects.toThrow("invalid session id");
    expect(await copies.open("sess-1", "../../escape")).toBeNull();
    await expect(fs.stat(w.data)).rejects.toThrow();
  });

  it("downloads nothing it cannot prove it wrote, and tells the borrower no lender paths", async () => {
    const w = await world();
    await w.commit({ "app.txt": "one\n" });
    const { sync, copies } = await w.session();
    const request = { name: "sess-1", remoteUrl: sync.remoteUrl, shadowRef: sync.shadowRef, commit: "a".repeat(40) };
    await expect(copies.prepare(request)).rejects.toThrow("isn't the one just sent");
    expect(await fs.readdir(join(w.data, "repos"))).toEqual([]);
    const missing = await copies.prepare({ ...request, remoteUrl: join(w.root, "nowhere.git") }).catch((e: Error) => e.message);
    expect(missing).not.toContain("lender");
    expect(missing).not.toContain(w.root);
  });

  it("cannot overwrite ignored files, write links or reach outside the project", async () => {
    const w = await world();
    await w.commit({ ".gitignore": ".env\nlinked\n", "app.txt": "one\n" });
    await w.write(w.project, ".env", "SECRET\n");
    const outside = join(w.root, "outside");
    await fs.mkdir(outside);
    await fs.symlink(outside, join(w.project, "linked"), "junction");
    const { sync } = await w.session();
    const base = await sync.upload();

    // Builds a result by hand, with entries an honest lender would never produce.
    const index = join(w.root, "evil-index");
    const git = (...args: string[]) =>
      execute("git", ["-C", w.project, ...args], { env: { ...w.env, GIT_INDEX_FILE: index } }).then((r) => r.stdout.trim());
    await w.write(w.root, "evil.txt", "evil\n");
    const blob = await git("hash-object", "-w", join(w.root, "evil.txt"));
    await git("read-tree", base);
    for (const [mode, oid, path] of [
      ["100644", blob, ".env"],
      ["100644", blob, "linked/evil.txt"],
      ["120000", blob, "a-link"],
      ["160000", base, "a-module"],
      ["100644", blob, "fine.txt"],
    ]) {
      await git("update-index", "--add", "--cacheinfo", `${mode},${oid},${path}`);
    }
    const evil = await git("commit-tree", await git("write-tree"), "-p", base, "-m", "x");
    await w.git(w.project, "-c", "push.gpgSign=false", "push", "--quiet", "--no-verify", "origin", `+${evil}:${sync.shadowRef}`);

    const applied = await sync.bringBack(base, evil);
    expect(applied.changed).toEqual(["fine.txt"]);
    expect(applied.conflicts.sort()).toEqual([".env", "a-link", "a-module", "linked/evil.txt"]);
    expect(await w.read(w.project, ".env")).toBe("SECRET\n");
    expect(await fs.readdir(outside)).toEqual([]);
    await expect(fs.lstat(join(w.project, "a-link"))).rejects.toThrow();

    // A result that isn't built on what was sent, or isn't the one announced, is not applied.
    const stray = await git("commit-tree", `${base}^{tree}`, "-m", "no parent");
    await w.git(w.project, "-c", "push.gpgSign=false", "push", "--quiet", "--no-verify", "origin", `+${stray}:${sync.shadowRef}`);
    await expect(sync.bringBack(base, stray)).rejects.toThrow("different result");
    await expect(sync.bringBack(base, evil)).rejects.toThrow("different result");
    await expect(sync.bringBack(base, "--upload-pack=calc")).rejects.toThrow("invalid commit");
    expect(await w.git(w.project, "for-each-ref", "refs/tokenshare-incoming")).toBe("");
  });

  it("gets links as plain files, so none leads out of the copy", async () => {
    const w = await world();
    await w.commit({ "app.txt": "one\n" });
    const blob = await w.git(w.project, "hash-object", "-w", "app.txt");
    await w.git(w.project, "update-index", "--add", "--cacheinfo", `120000,${blob},apps`);
    await w.git(w.project, "commit", "--quiet", "-m", "link");
    // With symlinks off Git writes the link target as a plain file.
    await w.git(w.project, "reset", "--hard", "--quiet", "HEAD");
    const { sync, copies } = await w.session();
    const { copy } = await send(sync, copies);
    expect((await fs.lstat(join(copy, "apps"))).isSymbolicLink()).toBe(false);
    expect(await w.read(copy, "apps")).toBe("one\n");
    expect(await copies.open("sess-1", "apps/web")).toBeNull();
  });
});

describe("the lender's copy", () => {
  it("is refreshed however the tool left it (H-02)", async () => {
    const w = await world();
    await w.commit({ "app.txt": "one\n" });
    const { sync, copies } = await w.session();
    const { copy } = await send(sync, copies);
    await w.git(copy, "checkout", "--quiet", "-b", "tool-branch");
    await w.write(copy, "app.txt", "tool was here\n");
    await w.write(copy, "clash.txt", "tool's\n");
    await w.git(copy, "init", "--quiet", "nested");
    await w.write(copy, "nested/x", "x");
    await w.write(w.project, "clash.txt", "borrower's\n");
    await w.write(w.project, "app.txt", "two\n");
    await send(sync, copies);
    expect(await w.read(copy, "app.txt")).toBe("two\n");
    expect(await w.read(copy, "clash.txt")).toBe("borrower's\n");
    await expect(fs.stat(join(copy, "nested"))).rejects.toThrow();

    // The borrower moved the project to another remote.
    const moved = join(w.root, "moved.git");
    await w.git(w.root, "clone", "--quiet", "--bare", w.remote, moved);
    await w.git(w.project, "remote", "set-url", "origin", moved);
    await w.write(w.project, "app.txt", "three\n");
    const again = borrowerSync(await findProject(w.project, w.options), "sess-1", w.options);
    await send(again, copies);
    expect(await w.read(copy, "app.txt")).toBe("three\n");
  });

  it("is filled in place when a tool already started in it (H-01)", async () => {
    const w = await world();
    await w.commit({ "apps/web/index.txt": "x\n", "app.txt": "one\n" });
    const { sync, copies } = await w.session();
    const folder = (await copies.open("sess-1", "apps/web"))!;
    await w.write(copiesDir(w.data), "sess-1/.tool-state", "s");
    const tool = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: folder });
    cleanups.push(async () => tool.kill());
    await sleep(300);
    const { copy } = await send(sync, copies);
    expect(await w.read(copy, "apps/web/index.txt")).toBe("x\n");
    expect(await w.read(copy, "app.txt")).toBe("one\n");
    tool.kill();
  });

  it("goes even when a program still holds it open at the end (SIM-05)", async () => {
    const w = await world();
    await w.commit({ "app.txt": "one\n" });
    const { sync, copies } = await w.session();
    const { copy } = await send(sync, copies);
    const outside = join(w.root, "outside");
    await w.write(outside, "precious.txt", "keep\n");
    await fs.symlink(outside, join(copy, "shortcut"), "junction");
    const tool = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: copy });
    cleanups.push(async () => tool.kill());
    await sleep(300);
    setTimeout(() => tool.kill(), 6500);
    await copies.close();
    for (let i = 0; i < 100 && (await fs.readdir(copiesDir(w.data))).length; i++) await sleep(100);
    expect(await fs.readdir(copiesDir(w.data))).toEqual([]);
    expect(await w.read(outside, "precious.txt")).toBe("keep\n");
  });

  it("is not committed back once it has been deleted, which would delete the project", async () => {
    const w = await world();
    await w.commit({ "app.txt": "one\n" });
    const { sync, copies } = await w.session();
    const { copy } = await send(sync, copies);
    await fs.rm(copy, { recursive: true, force: true });
    await expect(copies.commit("sess-1")).rejects.toThrow("removed during the turn");
    expect(await copies.commit("never-prepared")).toBeNull();
  });

  it("recovers from a damaged cache and is swept up later", async () => {
    const w = await world();
    await w.commit({ "app.txt": "one\n" });
    const first = await w.session();
    await send(first.sync, first.copies);
    await first.copies.close();
    const repos = join(w.data, "repos");
    const [name] = (await fs.readdir(repos)).filter((entry) => entry.endsWith(".git"));
    await fs.writeFile(join(repos, name, "HEAD"), "garbage");
    const second = await w.session("sess-2");
    const { copy } = await send(second.sync, second.copies, "sess-2");
    expect(await w.read(copy, "app.txt")).toBe("one\n");

    await fs.mkdir(join(repos, ".tmp-half"));
    await fs.mkdir(join(copiesDir(w.data), "stale"));
    await sweepCopies(w.data, Date.now(), new Set(["sess-2"]), w.options);
    expect(await fs.readdir(copiesDir(w.data))).toEqual(["sess-2"]);
    expect(await fs.readdir(repos)).toEqual([name]);
    await sweepCopies(w.data, Date.now() + 40 * 24 * 3600 * 1000, new Set(), w.options);
    expect(await fs.readdir(repos)).toEqual([]);
  });

  it("stops downloading when the session ends", async () => {
    const w = await world();
    await w.commit({ "app.txt": "one\n" });
    const { sync, copies } = await w.session();
    const base = await sync.upload();
    const preparing = copies
      .prepare({ name: "sess-1", remoteUrl: sync.remoteUrl, shadowRef: sync.shadowRef, commit: base })
      .catch((error: Error) => error.message);
    await copies.close();
    expect(await preparing).toMatch(/stopped|ended/);
    expect(await fs.readdir(copiesDir(w.data)).catch(() => [])).toEqual([]);
  });
});
