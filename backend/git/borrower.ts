// The borrower's side of project sync. Snapshots are made with a throwaway index and results are
// written file by file. Their branch and index only change for commits Claude made (see adopt.ts).
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { silentLog } from "../log";
import { randomHex, serial } from "../util";
import { adoptChange, type SentFrom } from "./adopt";
import { applyTurn, type Applied } from "./apply";
import { complete, makePack, MAX_REFS, MAX_SHALLOW, megabytes, present, takePack, type DirectProject, type ProjectLink, type RefAt } from "./pack";
import { checkRemoteUrl, historyRefs, isOid, isRefName, shadowRefName, withoutCredentials } from "./remote";
import {
  addAll, config, copyIndex, exists, gitAt, GitError, NETWORK, quietSsh, reason, removeFolder, SyncError,
  unlockIndex, type Git, type SyncOptions,
} from "./run";

import { objectsOf, type CopyGit, type GitChange } from "./workspace";

/** The repository a project is in. */
export interface Project {
  root: string;
  gitDir: string;
  /** Where in the repository the opened folder is, with `/`; empty at the top. */
  subfolder: string;
  /** The name of the git remote used, or null if there is none. */
  remote: string | null;
  /** Its address for the friend's computer, without any password or token. Empty if there is none to give. */
  remoteUrl: string;
  /** Where results are fetched from: the remote, or its push address when that differs. */
  fetchFrom: string;
}

const AUTHOR = {
  GIT_AUTHOR_NAME: "TokenShare",
  GIT_AUTHOR_EMAIL: "tokenshare@local",
  GIT_COMMITTER_NAME: "TokenShare",
  GIT_COMMITTER_EMAIL: "tokenshare@local",
};

function repository(root: string, gitDir: string, options: SyncOptions, signal?: AbortSignal): Git {
  const settings = config([
    "core.longpaths=true",
    "core.safecrlf=false",
    "core.fsmonitor=false",
    "core.untrackedCache=false",
    "core.splitIndex=false",
    // The user's hooks are for their own commits and pushes, not these.
    `core.hooksPath=${join(gitDir, "tokenshare-no-hooks")}`,
    "gc.auto=0",
    "maintenance.auto=false",
    "push.gpgSign=false",
    "commit.gpgSign=false",
    "submodule.recurse=false",
    "advice.addEmbeddedRepo=false",
  ]);
  return gitAt(["-C", root, `--git-dir=${gitDir}`, `--work-tree=${root}`, ...settings], options, signal);
}

/** The repository `folder` is in, and the remote to send it through. Sent `direct`, it needs no remote. */
export async function findProject(folder: string, options: SyncOptions = {}, direct = false): Promise<Project> {
  let found: string;
  try {
    found = await gitAt(["-C", folder], options).line(["rev-parse", "--show-toplevel", "--absolute-git-dir", "--show-prefix"]);
  } catch (error) {
    if (error instanceof GitError && error.why === "missing") {
      throw new SyncError("git isn't installed on this computer", false, error);
    }
    if (error instanceof GitError && /dubious ownership/.test(error.stderr)) {
      throw new SyncError(
        "git won't use this project because another user owns its folder. Add it to git's safe.directory setting, then try again",
        false,
        error,
      );
    }
    throw new SyncError("this project isn't in git", false, error);
  }
  const [top, gitFolder, prefix = ""] = found.split("\n");
  const root = resolve(top);
  const gitDir = resolve(gitFolder);
  const git = repository(root, gitDir, options);
  const setting = (key: string) => git.line(["config", "--get", key]).catch(() => "");

  const remotes = (await git.line(["remote"])).split("\n").filter(Boolean);
  const branch = await git.line(["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => "");
  // Where the user pushes comes before what the branch follows, which may be someone else's repository.
  const preferred = [
    branch && (await setting(`branch.${branch}.pushRemote`)),
    await setting("remote.pushDefault"),
    "origin",
    branch && (await setting(`branch.${branch}.remote`)),
    remotes.length === 1 ? remotes[0] : "",
  ];
  const remote = preferred.find((name) => name && remotes.includes(name));
  const place = { root, gitDir, subfolder: prefix.replace(/\/$/, "") };
  if (!remote) {
    if (direct) return { ...place, remote: null, remoteUrl: "", fetchFrom: "" };
    const why = remotes.length
      ? "this project has several git remotes and none is named origin"
      : "this project has no git remote named origin";
    throw new SyncError(why, false);
  }
  const fetchUrl = await git.line(["remote", "get-url", "--", remote]);
  const pushUrl = await git.line(["remote", "get-url", "--push", "--", remote]);
  let remoteUrl = "";
  try {
    remoteUrl = checkRemoteUrl(withoutCredentials(pushUrl), options.allowLocalRemotes);
  } catch (error) {
    // Sent straight there, it only has to work on this computer.
    if (!direct) throw new SyncError(
      `your friend's computer can't use this project's git remote "${remote}". It needs an https or ssh address`,
      false,
      error,
    );
  }
  return { ...place, remote, remoteUrl, fetchFrom: pushUrl === fetchUrl ? remote : pushUrl };
}

/** The tree of the files as they are now, unsaved and new ones included, and the commit they are on. */
async function snapshotTree(git: Git, root: string): Promise<{ tree: string; head: string }> {
  const head = await git.line(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]).catch((error: unknown) => {
    throw new SyncError("this project has no commits yet. Make a first commit, then send your message again", true, error);
  });
  const folder = await fs.mkdtemp(join(tmpdir(), "tokenshare-index-"));
  try {
    const index = join(folder, "index");
    const extraEnv = { GIT_INDEX_FILE: index };
    const real = resolve(root, await git.line(["rev-parse", "--git-path", "index"]));
    if (!(await copyIndex(real, index))) await git(["read-tree", head], { extraEnv });
    await unlockIndex(git, extraEnv, (path) => exists(join(root, ...path.split("/"))));
    await addAll(git, extraEnv);
    return { tree: await git.line(["write-tree"], { extraEnv }), head };
  } finally {
    await removeFolder(folder);
  }
}

/** What travels along with a snapshot: the branches and tags the tool should see, and an id for the project. */
async function surroundings(git: Git, project: Project, branch: string | null, sha256: boolean): Promise<DirectProject> {
  const { root, remote } = project;
  const list = async (prefix: string, sort: string): Promise<RefAt[]> => {
    const said = await git.line(["for-each-ref", `--sort=-${sort}`, `--count=${MAX_REFS}`, "--format=%(objectname) %(refname)", prefix]);
    return said.split("\n").filter(Boolean)
      .map((line) => ({ oid: line.slice(0, line.indexOf(" ")), name: line.slice(line.indexOf(" ") + 1 + prefix.length) }))
      .filter(({ name }) => isRefName(name));
  };
  const common = resolve(root, await git.line(["rev-parse", "--git-common-dir"]));
  const cut = await fs.readFile(join(common, "shallow"), "utf8").catch(() => "");
  const shallow = cut.split(/\r?\n/).filter(isOid).sort();
  if (shallow.length > MAX_SHALLOW) throw new SyncError("this project's history is cut off in too many places. Run git fetch --unshallow, then send your message again");

  let main: string | null = null;
  let local: RefAt[] = [];
  if (remote !== null) {
    const prefix = `refs/remotes/${remote}/`;
    const head = await git.line(["symbolic-ref", "--quiet", `${prefix}HEAD`]).catch(() => "");
    if (head.startsWith(prefix) && isRefName(head.slice(prefix.length))) main = head.slice(prefix.length);
  } else {
    // Only the main branch: others may never have been meant for anyone else.
    const usual = [await git.line(["config", "--get", "init.defaultBranch"]).catch(() => ""), "main", "master"];
    for (const name of usual.filter(isRefName)) {
      const oid = await git.line(["rev-parse", "--verify", "--quiet", `refs/heads/${name}`]).catch(() => "");
      if (!oid) continue;
      main = name;
      if (name !== branch) local = [{ name, oid }];
      break;
    }
  }
  const place = process.platform === "win32" ? common.toLowerCase() : common;
  return {
    // Another cut-off point is another project to them: what they have would no longer fit together.
    project: createHash("sha256").update([place, sha256 ? "sha256" : "sha1", ...shallow].join("\0")).digest("hex").slice(0, 32),
    name: basename(root).slice(0, 200),
    hasRemote: remote !== null,
    main,
    remote: remote === null ? [] : (await list(`refs/remotes/${remote}/`, "committerdate")).filter(({ name }) => name !== "HEAD"),
    local,
    tags: await list("refs/tags/", "creatordate"),
    shallow,
  };
}

export interface BorrowerSync {
  readonly shadowRef: string;
  readonly remoteUrl: string;
  /** How the snapshot `base` was sent straight to the friend's computer, or null if it wasn't. */
  directFor(base: string): DirectProject | null;
  /** Snapshots the project and sends it. Resolves with the commit to tell the lender about. */
  upload(): Promise<string>;
  /** Adds what the tool changed since the snapshot `base`, which the lender sent back as `result`. */
  bringBack(base: string, result: string): Promise<Applied>;
  /** What the lender needs to make git work in the copy, for the snapshot `base`. */
  gitFor(base: string): CopyGit | null;
  /** Takes in the commits, branches and pushes made since `base`, after its files. Says what to tell the user. */
  adopt(base: string, change: GitChange, filesIn: boolean): Promise<string[]>;
  /** Removes the snapshot from the shared remote. An upload still running gets `graceMs` to finish. */
  close(graceMs?: number): Promise<void>;
}

/** With a `link`, the project goes straight to the friend's computer instead of through its git remote. */
export function borrowerSync(project: Project, sessionId: string, options: SyncOptions = {}, link: ProjectLink | null = null): BorrowerSync {
  const shadowRef = shadowRefName(sessionId);
  const log = options.log ?? silentLog;
  const { root, gitDir, remote } = project;
  // Two uploads to the same place could finish in the wrong order.
  const queue = serial();
  const stop = new AbortController();
  let closed = false;
  let pushed = false;
  const sent = new Map<string, SentFrom & { git: CopyGit; direct: DirectProject | null }>();
  const waiting = new Set<string>();

  async function upload(): Promise<string> {
    if (closed) throw new SyncError("this session has ended");
    const git = repository(root, gitDir, options, stop.signal);
    const branch = await git.line(["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => null);
    const setting = (key: string) => git.line(["config", "--get", key]).catch(() => "");
    const who = { name: (await setting("user.name")).slice(0, 200), email: (await setting("user.email")).slice(0, 200) };
    const { tree, head } = await snapshotTree(git, root);
    const commit = await git.line(["commit-tree", tree, "-p", head, "-m", "tokenshare snapshot"], { extraEnv: AUTHOR });
    const theirs = { branch, remote: remote ?? "origin", ...who };
    if (link) {
      const direct = await sendDirect(git, link, commit, branch);
      sent.set(commit, { branch, head, git: theirs, direct });
      return commit;
    }
    if (remote === null) throw new SyncError("this project has no git remote", false);
    const extraEnv = await quietSsh(git, options);
    const common = resolve(root, await git.line(["rev-parse", "--git-common-dir"]));
    // Servers refuse a commit whose large files they don't have, and the hook that sends them is off.
    if (await exists(join(common, "lfs", "objects"))) {
      await git([...NETWORK, "lfs", "push", remote, commit], { extraEnv }).catch((error) => log.warn("git lfs push", error));
    }
    pushed = true;
    sent.set(commit, { branch, head, git: theirs, direct: null });
    await git(
      [...NETWORK, "push", "--force", "--no-verify", "--no-follow-tags", "--recurse-submodules=no", "--quiet",
        "--", remote, `${commit}:${shadowRef}`],
      { extraEnv },
    );
    return commit;
  }

  async function sendDirect(git: Git, to: ProjectLink, commit: string, branch: string | null): Promise<DirectProject> {
    const sha256 = commit.length === 64;
    const direct = await surroundings(git, project, branch, sha256);
    const want = [commit, ...[...direct.remote, ...direct.local, ...direct.tags].map(({ oid }) => oid)];
    await to.exchange(async () => {
      const have = await present(git, await to.ask(direct.project, sha256));
      // What they have may be something this repository has since thrown half away.
      const pack = await makePack(git, want, have).catch((error: unknown) => {
        if (!have.length || error instanceof SyncError || stop.signal.aborted) throw error;
        log.warn("sending the whole project again", error);
        return makePack(git, want, []);
      });
      if (!pack) return;
      try {
        log.info(`Sending ${megabytes(pack.size)} of the project straight to the friend's computer`);
        await to.send(pack.path, pack.size);
      } finally {
        await pack.remove();
      }
    });
    return direct;
  }

  /** Takes in the objects that came with the last answer. */
  async function unpack(git: Git, from: ProjectLink): Promise<void> {
    const file = await from.arrived();
    if (!file) return;
    try {
      await takePack(git, file.path, true);
    } finally {
      await file.remove();
    }
  }

  /** What they sent must be there, and all of what it leads to, before anything here points at it. */
  async function checkArrived(git: Git, base: string, oids: string[]): Promise<void> {
    const direct = sent.get(base)?.direct;
    const known = direct ? await present(git, [...direct.remote, ...direct.local, ...direct.tags].map(({ oid }) => oid)) : [];
    if ((await present(git, oids)).length !== new Set(oids).size || !(await complete(git, oids, [base, ...known]))) {
      throw new SyncError("part of what your friend's computer sent back is missing");
    }
  }

  async function bringBack(base: string, result: string): Promise<Applied> {
    if (!isOid(base) || !isOid(result)) throw new SyncError("your friend's computer sent back an invalid commit");
    const git = repository(root, gitDir, options);
    if (link) {
      await unpack(git, link);
      await checkArrived(git, base, [result]);
      if ((await git.line(["rev-list", "--parents", "-n", "1", result])) !== `${result} ${base}`) {
        throw new SyncError("your friend's computer sent back a different result");
      }
      return apply(git, base, result);
    }
    // A ref of its own: FETCH_HEAD is shared with every other fetch in this repository.
    const incoming = `refs/tokenshare-incoming/${sessionId}-${randomHex(6)}`;
    let fetched: string;
    try {
      await git(
        [...NETWORK, "-c", "fetch.fsckObjects=true", "fetch", "--no-write-fetch-head", "--no-tags", "--no-prune",
          "--no-recurse-submodules", "--quiet", "--", project.fetchFrom, `+${shadowRef}:${incoming}`],
        { extraEnv: await quietSsh(git, options) },
      );
      fetched = await git.line(["rev-parse", "--verify", `${incoming}^{commit}`]);
    } finally {
      await git(["update-ref", "-d", incoming]).catch(() => {});
    }
    // The result must be this turn's, built on exactly what was sent.
    const parents = await git.line(["rev-list", "--parents", "-n", "1", fetched]);
    if (fetched !== result || parents !== `${result} ${base}`) {
      throw new SyncError("the git remote holds a different result from the one your friend's computer sent");
    }
    return apply(git, base, fetched);
  }

  /** What was made is kept when it can't be added at all: their copy starts over with the next message. */
  async function apply(git: Git, base: string, result: string): Promise<Applied> {
    try {
      return await applyTurn(git, { root, gitDir }, base, result, () => snapshotTree(git, root));
    } catch (error) {
      const ref = `refs/tokenshare-kept/${result.slice(0, 10)}`;
      const saved = await git(["update-ref", ref, result]).then(() => true, () => false);
      const hint = saved ? `. To add them yourself, run git cherry-pick -n ${ref}` : "";
      throw new SyncError(`the changes couldn't be added to your files (${reason(error, true)})${hint}`, true, error);
    }
  }

  async function adopt(base: string, change: GitChange, filesIn: boolean): Promise<string[]> {
    const from = sent.get(base);
    const objects = objectsOf(change);
    if (!from || !objects.every(isOid)) throw new SyncError("your friend's computer sent back an invalid commit");
    const git = repository(root, gitDir, options);
    const network = await quietSsh(git, options);
    if (link) {
      await unpack(git, link);
      if (objects.length) await checkArrived(git, base, objects);
      return adoptChange(git, { gitDir, remote, network }, from, change, filesIn);
    }
    const incoming = `refs/tokenshare-incoming/${sessionId}-${randomHex(6)}`;
    const refs = objects.map((_, i) => `${historyRefs(sessionId)}${i}`);
    for (const ref of refs) waiting.add(ref);
    try {
      if (refs.length) {
        await git(
          [...NETWORK, "-c", "fetch.fsckObjects=true", "fetch", "--no-write-fetch-head", "--no-tags", "--no-prune",
            "--no-recurse-submodules", "--quiet", "--", project.fetchFrom, ...refs.map((ref, i) => `+${ref}:${incoming}/${i}`)],
          { extraEnv: network },
        );
      }
      for (const [i, oid] of objects.entries()) {
        if ((await git.line(["rev-parse", "--verify", `${incoming}/${i}`])) !== oid) {
          throw new SyncError("the git remote holds different commits from the ones your friend's computer sent");
        }
      }
      return await adoptChange(git, { gitDir, remote, network }, from, change, filesIn);
    } finally {
      for (const i of objects.keys()) await git(["update-ref", "-d", `${incoming}/${i}`]).catch(() => {});
      await forget(git, network);
    }
  }

  /** Takes commits that have arrived off the shared remote again. */
  async function forget(git: Git, network: Record<string, string>): Promise<void> {
    if (!waiting.size || remote === null) return;
    const refs = [...waiting];
    const ok = await git([...NETWORK, "push", "--no-verify", "--quiet", "--", remote, ...refs.map((ref) => `:${ref}`)], {
      extraEnv: network,
      timeoutMs: 20_000,
    }).then(() => true, (error) => {
      log.warn("could not remove the turn's commits from the git remote", error);
      return false;
    });
    if (ok) {
      waiting.clear();
      return;
    }
    if (refs.length > 1) {
      for (const ref of refs) {
        await git([...NETWORK, "push", "--no-verify", "--quiet", "--", remote, `:${ref}`], {
          extraEnv: network,
          timeoutMs: 10_000,
        }).then(() => waiting.delete(ref), () => {});
      }
    }
  }

  const explain = (what: string) => (error: unknown): never => {
    log.warn(what, error);
    if (error instanceof SyncError) throw error;
    throw new SyncError(`${what} (${reason(error, true)})`, true, error);
  };

  return {
    shadowRef,
    remoteUrl: project.remoteUrl,
    directFor: (base) => sent.get(base)?.direct ?? null,
    upload: () => queue(upload).catch(explain(link ? "your project couldn't be sent to your friend's computer" : "your project couldn't be pushed to its git remote")),
    bringBack: (base, result) =>
      queue(() => bringBack(base, result)).catch(explain("the changes couldn't be added to your files")),
    gitFor: (base) => sent.get(base)?.git ?? null,
    adopt: (base, change, filesIn) =>
      queue(() => adopt(base, change, filesIn)).catch(explain("your friend's Claude's commits couldn't be added to your repository")),
    async close(graceMs = 10_000) {
      closed = true;
      const timer = setTimeout(() => stop.abort(), graceMs);
      // Deleting while a push is still running would let it put the snapshot back.
      await queue(async () => {});
      clearTimeout(timer);
      if (!pushed || remote === null) return;
      const git = repository(root, gitDir, options);
      const network = await quietSsh(git, options);
      await forget(git, network);
      await git([...NETWORK, "push", "--no-verify", "--quiet", "--", remote, `:${shadowRef}`], {
        extraEnv: network,
        timeoutMs: 20_000,
      }).catch((error) => log.warn("could not remove the snapshot from the git remote", error));
    },
  };
}
