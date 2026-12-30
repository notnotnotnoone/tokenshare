import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { adoptChange } from "./adopt";
import { gitAt } from "./run";

vi.setConfig({ testTimeout: 60_000 });

const execute = promisify(execFile);
const cleanups: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean().catch(() => {});
});

async function repo() {
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "ts-adopt-")));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const project = join(root, "repo");
  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
    HOME: root,
    USERPROFILE: root,
    XDG_CONFIG_HOME: root,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@local",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@local",
  };
  const run = async (cwd: string, ...args: string[]) => (await execute("git", ["-C", cwd, ...args], { env })).stdout.trim();
  await run(root, "init", "--quiet", "-b", "main", project);
  await fs.writeFile(join(project, "a.txt"), "one\n");
  await run(project, "add", "-A");
  await run(project, "commit", "--quiet", "-m", "first");
  const head = await run(project, "rev-parse", "HEAD");
  const gitDir = join(project, ".git");
  const git = gitAt(["-C", project, `--git-dir=${gitDir}`, `--work-tree=${project}`], { env });
  return { root, project, gitDir, head, git, run, env };
}

describe("adoptChange", () => {
  it("deletes nested branches before creating their parent branch name", async () => {
    const r = await repo();
    await r.run(r.project, "branch", "feat/old", r.head);
    const notes = await adoptChange(
      r.git,
      { gitDir: r.gitDir, remote: null, network: {} },
      { branch: "main", head: r.head },
      {
        head: { branch: "main", oid: r.head },
        // Sorted alphabetically, just as git for-each-ref emits them.
        branches: [
          { name: "feat", from: null, to: r.head },
          { name: "feat/old", from: r.head, to: null },
        ],
        tags: [],
        pushes: [],
      },
      true,
    );
    expect(notes).toEqual([]);
    expect(await r.run(r.project, "for-each-ref", "--format=%(refname)", "refs/heads/feat")).toBe("refs/heads/feat");
    expect(await r.run(r.project, "for-each-ref", "--format=%(refname)", "refs/heads/feat/old")).toBe("");
  });

  it("does not set upstream tracking when pushing a branch fails", async () => {
    const r = await repo();
    const remote = join(r.root, "remote.git");
    await r.run(r.root, "init", "--quiet", "--bare", remote);
    await r.run(r.project, "remote", "add", "origin", remote);
    await r.run(r.project, "push", "--quiet", "origin", "main:refs/heads/feature/nope");
    await r.run(r.project, "fetch", "--quiet", "origin");
    // Create a new commit so git push actually invokes pre-receive instead of treating it as up-to-date.
    await fs.writeFile(join(r.project, "a.txt"), "two\n");
    await r.run(r.project, "commit", "--quiet", "-am", "second");
    const second = await r.run(r.project, "rev-parse", "HEAD");
    await r.run(r.project, "reset", "--quiet", "--hard", r.head);
    await fs.writeFile(join(remote, "hooks", "pre-receive"), "#!/bin/sh\nexit 1\n");
    await fs.chmod(join(remote, "hooks", "pre-receive"), 0o755);

    const notes = await adoptChange(
      r.git,
      { gitDir: r.gitDir, remote: "origin", network: {} },
      { branch: "main", head: r.head },
      {
        head: { branch: "main", oid: r.head },
        branches: [{ name: "feature/nope", from: r.head, to: second }],
        tags: [],
        pushes: [{ name: "refs/heads/feature/nope", from: r.head, to: second }],
      },
      true,
    );
    expect(notes.join("; ")).toContain("feature/nope couldn't be pushed");
    expect(await r.run(r.project, "config", "--get", "branch.feature/nope.remote").catch(() => "")).toBe("");
  });
});
