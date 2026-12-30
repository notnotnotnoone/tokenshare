// The git repository a friend's Claude sees in a project copy. It has the borrower's branch, their
// name and their uncommitted work, and a stand-in for their git remote, so commits, branches,
// fetches and pushes all work with nobody signed in. The files that go back never depend on it.
import { promises as fs } from "node:fs";
import { delimiter, join } from "node:path";
import { config, exists, gitAt, removeFolder, SyncError, type Git, type SyncOptions } from "./run";

/** What the borrower's repository looked like when a turn started. */
export interface CopyGit {
  /** Null when no branch is checked out. */
  branch: string | null;
  /** What they call the shared remote. */
  remote: string;
  name: string;
  email: string;
}

export interface RefChange {
  name: string;
  from: string | null;
  to: string | null;
}

/** What a turn did to git, apart from the files. */
export interface GitChange {
  /** Null when a merge or rebase was left unfinished, which can't be sent back. */
  head: { branch: string | null; oid: string } | null;
  branches: RefChange[];
  tags: RefChange[];
  /** By full ref name. Done for real by the borrower's computer. */
  pushes: RefChange[];
}

/** Far more than a turn makes, and each one is a ref on the shared remote for a moment. */
export const MAX_REF_CHANGES = 64;

export const UNFINISHED = ["rebase-merge", "rebase-apply", "sequencer", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD"];

type Refs = Map<string, string>;

export interface Workspace {
  readonly own: string;
  readonly origin: string;
  readonly head: string;
  readonly branch: string | null;
  readonly refs: Refs;
  readonly remoteRefs: Refs;
}

async function refsOf(git: Git): Promise<Refs> {
  const refs: Refs = new Map();
  for (const line of (await git.line(["for-each-ref", "--format=%(objectname) %(refname)", "refs/heads", "refs/tags"])).split("\n")) {
    const space = line.indexOf(" ");
    if (space > 0) refs.set(line.slice(space + 1), line.slice(0, space));
  }
  return refs;
}

/** A git config file. Names from the other computer end up here, so every value is quoted. */
export function configFile(settings: [string, string][]): string {
  const quoted = (value: string) => `"${value.replace(/\p{Cc}/gu, " ").replace(/[\\"]/g, "\\$&")}"`;
  return settings
    .map(([key, value]) => {
      const [section, last] = [key.slice(0, key.indexOf(".")), key.slice(key.lastIndexOf(".") + 1)];
      const middle = key.slice(section.length + 1, -last.length - 1);
      return `[${section}${middle ? ` ${quoted(middle)}` : ""}]\n\t${last} = ${quoted(value)}\n`;
    })
    .join("");
}

const pointer = (folder: string) => join(folder, ".git");

/** Gives the folder back to TokenShare's own worktree, which is what refreshes its files. */
export async function detachWorkspace(dir: string, folder: string): Promise<void> {
  const admin = await fs.readFile(join(dir, "worktree"), "utf8").catch(() => null);
  if (admin && (await exists(pointer(folder)))) await writePointer(folder, admin);
}

async function writePointer(folder: string, gitDir: string): Promise<void> {
  // The tool may have left a folder there instead.
  await removeFolder(pointer(folder));
  await fs.writeFile(pointer(folder), `gitdir: ${gitDir.replaceAll("\\", "/")}\n`);
}

/** Sets up git in `folder`, whose files are already the borrower's, on the commit `head`. */
export async function openWorkspace(
  { dir, folder, admin, bare, head, url, git: theirs, settled, shallow = [] }: {
    dir: string;
    folder: string;
    /** The git folder of TokenShare's own worktree there. */
    admin: string;
    bare: string;
    head: string;
    /** Null when their repository has no remote. */
    url: string | null;
    git: CopyGit;
    settled: string[];
    /** Where the history is cut off, if it is. */
    shallow?: string[];
  },
  options: SyncOptions,
  signal?: AbortSignal,
): Promise<Workspace> {
  const own = join(dir, "repo.git");
  const origin = join(dir, "origin.git");
  const at = (gitDir: string) => gitAt([`--git-dir=${gitDir}`, ...config(settled)], options, signal);
  const slashed = (path: string) => path.replaceAll("\\", "/");
  const { branch, remote } = theirs;

  const pairs = settled.map((setting): [string, string] => [setting.slice(0, setting.indexOf("=")), setting.slice(setting.indexOf("=") + 1)]);
  const seedConfig = configFile([
    ["core.repositoryformatversion", "0"],
    ["core.bare", "false"],
    ["core.worktree", slashed(folder)],
    ["core.logAllRefUpdates", "true"],
    ...pairs,
    ["gc.auto", "0"],
    ["push.default", "current"],
    ["push.autoSetupRemote", "true"],
    ["user.name", theirs.name],
    ["user.email", theirs.email],
    ...(url === null ? [] : [
      [`remote.${remote}.url`, url],
      [`remote.${remote}.fetch`, `+refs/heads/*:refs/remotes/${remote}/*`],
      [`url.${slashed(origin)}.insteadOf`, url],
    ] as [string, string][]),
  ]);

  const open = async () => {
    const shares = `${slashed(join(bare, "objects"))}\n`;
    const same =
      (await fs.readFile(join(own, "objects", "info", "alternates"), "utf8").then((found) => found === shares, () => false)) &&
      (await fs.readFile(join(dir, "config.seed"), "utf8").then((found) => found === seedConfig, () => false));
    if (!same) {
      await removeFolder(dir);
      await fs.mkdir(dir, { recursive: true });
      const format = head.length === 64 ? "sha256" : "sha1";
      for (const made of [origin, own]) {
        await gitAt([], options, signal)(["init", "--quiet", "--bare", "--template=", `--object-format=${format}`, made]);
        await fs.mkdir(join(made, "objects", "info"), { recursive: true });
        await fs.writeFile(join(made, "objects", "info", "alternates"), shares);
        if (shallow.length) await fs.writeFile(join(made, "shallow"), shallow.map((oid) => `${oid}\n`).join(""));
      }
      await fs.writeFile(join(own, "config"), seedConfig);
      await fs.writeFile(join(dir, "config.seed"), seedConfig);
    }
    const quiet = ["fetch", "--quiet", "--prune", "--no-tags", "--no-write-fetch-head"];
    await at(origin)([...quiet, bare, "+refs/origin/*:refs/heads/*", "+refs/tags/*:refs/tags/*"]);
    const main = await at(bare).line(["symbolic-ref", "HEAD"]).catch(() => "");
    if (main) await at(origin)(["symbolic-ref", "HEAD", main]);
    const git = at(own);
    for (const left of [...UNFINISHED, "index.lock"]) await removeFolder(join(own, left));
    // Off any branch while they are replaced.
    await git(["update-ref", "--no-deref", "HEAD", head]);
    await git([...quiet, origin, `+refs/heads/*:refs/remotes/${remote}/*`, "+refs/tags/*:refs/tags/*"]);
    // Their other branches, when those came along. What the tool made in an earlier turn stays.
    await git(["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", bare, "+refs/local/*:refs/heads/*"]);
    if (branch) {
      await git(["update-ref", "-m", "your friend's branch", `refs/heads/${branch}`, head]);
      await git(["symbolic-ref", "HEAD", `refs/heads/${branch}`]);
      if (await git.line(["rev-parse", "--verify", "--quiet", `refs/remotes/${remote}/${branch}`]).catch(() => "")) {
        await git(["config", `branch.${branch}.remote`, remote]);
        await git(["config", `branch.${branch}.merge`, `refs/heads/${branch}`]);
      }
    }
    // Uncommitted work shows as such: the files are there, the index is still on their commit.
    await git([`--work-tree=${folder}`, "read-tree", "--reset", head]);
  };
  await open().catch(async (error) => {
    if (signal?.aborted) throw error;
    // Whatever the tool left there, a new one has none of it.
    await removeFolder(dir);
    await open();
  });
  await fs.writeFile(join(dir, "worktree"), admin);
  await writePointer(folder, own);
  return { own, origin, head, branch, refs: await refsOf(at(own)), remoteRefs: await refsOf(at(origin)) };
}

/** What changed since the turn began, or null if nothing did. */
export async function workspaceChange(space: Workspace, settled: string[], options: SyncOptions, signal?: AbortSignal): Promise<GitChange | null> {
  const at = (gitDir: string) => gitAt([`--git-dir=${gitDir}`, ...config(settled)], options, signal);
  const git = at(space.own);
  const compare = (before: Refs, after: Refs) =>
    [...new Set([...before.keys(), ...after.keys()])]
      .map((name): RefChange => ({ name, from: before.get(name) ?? null, to: after.get(name) ?? null }))
      .filter(({ from, to }) => from !== to);
  const changed = compare(space.refs, await refsOf(git));
  const pushes = compare(space.remoteRefs, await refsOf(at(space.origin)));
  const under = (prefix: string) =>
    changed.filter(({ name }) => name.startsWith(prefix)).map((change) => ({ ...change, name: change.name.slice(prefix.length) }));

  let head: GitChange["head"] = null;
  const unfinished = await Promise.all(UNFINISHED.map((name) => exists(join(space.own, name))));
  if (!unfinished.includes(true)) {
    const branch = await git.line(["symbolic-ref", "--quiet", "HEAD"]).catch(() => "");
    const oid = await git.line(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]).catch(() => "");
    // A branch without commits has nothing to send.
    if (oid) head = { branch: branch.startsWith("refs/heads/") ? branch.slice(11) : null, oid };
    else head = { branch: space.branch, oid: space.head };
  }
  const still = head !== null && head.branch === space.branch && head.oid === space.head;
  if (still && !changed.length && !pushes.length) return null;
  if (changed.length + pushes.length > MAX_REF_CHANGES) throw new SyncError("too many branches or tags changed to send them back");
  return { head, branches: under("refs/heads/"), tags: under("refs/tags/"), pushes };
}

/** Every object the borrower needs to follow a change. */
export function objectsOf(change: GitChange): string[] {
  const all = [...change.branches, ...change.tags, ...change.pushes].map(({ to }) => to);
  return [...new Set([...all, change.head?.oid ?? null].filter((oid) => oid !== null))];
}

/** Lets git in another repository read what the tool committed. */
export const workspaceObjects = (space: Workspace) => ({
  GIT_ALTERNATE_OBJECT_DIRECTORIES: [space.own, space.origin].map((gitDir) => join(gitDir, "objects")).join(delimiter),
});
