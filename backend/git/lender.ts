// The lender's side of project sync: a cached bare clone of each project, and a throwaway worktree
// per thread for the tool to work in. Everything that names them comes from the borrower.
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { silentLog } from "../log";
import { renameRetrying, serial } from "../util";
import { safePath } from "./apply";
import { complete, makePack, takePack, type DirectProject, type PackFile, type RefAt } from "./pack";
import { alternateUrl, checkRemoteUrl, historyRefs, isOid, isSessionId, shadowRefName, withoutCredentials } from "./remote";
import {
  addAll, config, copyIndex, exists, gitAt, GitError, NETWORK, quietSsh, reason, removeFolder, signInProblem,
  stopProcessesIn, SyncError, unlockIndex, type Git, type SyncOptions,
} from "./run";

import {
  configFile, detachWorkspace, objectsOf, openWorkspace, workspaceChange, workspaceObjects, type CopyGit, type GitChange, type Workspace,
} from "./workspace";

export const copiesDir = (dataDir: string) => join(dataDir, "worktrees");
/** Each copy's own git repository, kept out of the copy so it is never taken for a project file. */
const spacesDir = (dataDir: string) => join(dataDir, "gits");
const reposDir = (dataDir: string) => join(dataDir, "repos");

/** Unused cached projects are deleted after this long. */
const KEEP_REPO_MS = 30 * 24 * 3600 * 1000;
const RETRY_REMOVE_MS = [2_000, 10_000, 60_000, 300_000];

function settings(dataDir: string): string[] {
  const none = join(reposDir(dataDir), ".none");
  return [
    // Files come out byte for byte as the borrower has them, and stray CRLF doesn't go back.
    "core.autocrlf=input",
    // A link committed in a project could point anywhere on this computer.
    "core.symlinks=false",
    "core.longpaths=true",
    "core.safecrlf=false",
    "core.fsmonitor=false",
    "core.splitIndex=false",
    "core.protectNTFS=true",
    "core.protectHFS=true",
    `core.hooksPath=${none}`,
    `core.excludesFile=${none}`,
    `core.attributesFile=${none}`,
    // Large files stay as pointers: a project's .lfsconfig can name any server or folder.
    "filter.lfs.smudge=",
    "filter.lfs.clean=",
    "filter.lfs.process=",
    "filter.lfs.required=false",
    "submodule.recurse=false",
    "push.gpgSign=false",
    "commit.gpgSign=false",
  ];
}

const locks = new Map<string, { queue: ReturnType<typeof serial>; users: number }>();

/** One task at a time per repository or folder, shared by every session. */
async function locked<T>(path: string, task: () => Promise<T>): Promise<T> {
  const key = path.toLowerCase();
  let lock = locks.get(key);
  if (!lock) locks.set(key, (lock = { queue: serial(), users: 0 }));
  lock.users++;
  try {
    return await lock.queue(task);
  } finally {
    if (--lock.users === 0) locks.delete(key);
  }
}

/** How often each copy has been taken into use, so a late removal can tell it is no longer wanted. */
const claims = new Map<string, number>();
function claim(folder: string): number {
  const next = (claims.get(folder.toLowerCase()) ?? 0) + 1;
  claims.set(folder.toLowerCase(), next);
  return next;
}

/** Joins a folder sent by the borrower, or null if it would leave the project copy. */
export function insideCopy(copy: string, subfolder: string | null): string | null {
  if (!subfolder) return copy;
  return safePath(subfolder) ? join(copy, ...subfolder.split("/")) : null;
}

/** The git folder of the worktree at `folder`, if it really is a worktree of `bare`. */
async function worktreeOf(folder: string, bare: string): Promise<string | null> {
  try {
    const pointer = /^gitdir: (.+?)\r?\n?$/.exec(await fs.readFile(join(folder, ".git"), "utf8"));
    if (!pointer) return null;
    const admin = await fs.realpath(resolve(folder, pointer[1]));
    const below = relative(await fs.realpath(join(bare, "worktrees")), admin);
    if (!below || below.startsWith("..") || below.includes(sep)) return null;
    const back = (await fs.readFile(join(admin, "gitdir"), "utf8")).replace(/\r?\n$/, "");
    const same = relative(await fs.realpath(dirname(resolve(admin, back))), await fs.realpath(folder)) === "";
    return same ? admin : null;
  } catch {
    return null;
  }
}

export interface CopyRequest {
  /** The copy's folder name, chosen by the lender's own code. */
  name: string;
  /** As the borrower sent them. */
  remoteUrl: string;
  shadowRef: string;
  commit: string;
  /** Their branch and name, so git works in the copy. Older versions don't send it. */
  git?: CopyGit | null;
  /** Set when the project came straight from them, through `receive`. */
  direct?: DirectProject | null;
}

export interface LenderCopies {
  /** The folder a thread opens in, created if need be. Null if it would leave the copy. */
  open(name: string, subfolder: string | null): Promise<string | null>;
  /** Downloads the borrower's snapshot and checks it out. The first time can take minutes. */
  prepare(request: CopyRequest): Promise<string>;
  /** The commits already here of a project they send directly, their last snapshot first. */
  known(project: string): Promise<string[]>;
  /** An empty folder for a pack that is arriving, if there is room for it. */
  packFolder(size: number): Promise<string>;
  /** Takes in a pack of a project they send directly, and deletes it. */
  receive(project: string, sha256: boolean, file: PackFile): Promise<void>;
  /** What the borrower needs to have these commits of a project they sent directly. Null if nothing. */
  packBack(name: string, oids: string[]): Promise<PackFile | null>;
  /** Pushes back what the tool changed since `prepare`. Null if it changed nothing. */
  commit(name: string): Promise<string | null>;
  /** What the tool did to git since `prepare`, sent where the borrower can fetch it. Null if nothing. */
  history(name: string): Promise<GitChange | null>;
  /** Stops whatever is downloading and removes this session's copies. */
  close(): Promise<void>;
  /** Takes the session's ref off the shared remote. Needs the network, so call it after `close`. */
  deleteRemoteSnapshot(): Promise<void>;
}

export function lenderCopies(
  dataDir: string,
  sessionId: string,
  options: SyncOptions & {
    retryRemoveMs?: number[];
    /** Who the session is with, as the connection proves it. Projects sent directly are kept apart by it. */
    peer?: string;
  } = {},
): LenderCopies {
  const ref = shadowRefName(sessionId);
  const log = options.log ?? silentLog;
  const stop = new AbortController();
  const queue = serial();
  const names = new Map<string, Set<string>>();
  /** `known` is null for a project that comes through its git remote. */
  const ready = new Map<string, { bare: string; admin: string; url: string; base: string; known: string[] | null }>();
  const bares = new Set<string>();
  const bareByName = new Map<string, string>();
  const remotes = new Map<string, string>();
  const spaces = new Map<string, Workspace>();
  /** Refs of ours on the shared remote, by project. */
  const waiting = new Map<string, Set<string>>();
  const settled = settings(dataDir);
  const copyOf = (name: string) => {
    if (!isSessionId(name)) throw new SyncError("invalid session id");
    return join(copiesDir(dataDir), name);
  };
  const opened = (name: string) => names.get(name) ?? names.set(name, new Set()).get(name)!;
  const inBare = (bare: string, signal?: AbortSignal) => gitAt([`--git-dir=${bare}`, ...config(settled)], options, signal);
  const inCopy = (folder: string, admin: string) =>
    gitAt(["-C", folder, `--git-dir=${admin}`, `--work-tree=${folder}`, ...config(settled)], options, stop.signal);

  // One friend must not learn what another has sent, so each has their own.
  const directBare = (project: string) => {
    if (!/^[0-9a-f]{32}$/.test(project) || !options.peer) throw new SyncError("invalid project");
    return join(reposDir(dataDir), `${createHash("sha256").update(`direct\0${options.peer}\0${project}`).digest("hex").slice(0, 32)}.git`);
  };

  const refsIn = async (git: Git, ...prefixes: string[]): Promise<RefAt[]> =>
    (await git.line(["for-each-ref", "--format=%(objectname) %(refname)", ...prefixes])).split("\n").filter(Boolean)
      .map((line) => ({ oid: line.slice(0, line.indexOf(" ")), name: line.slice(line.indexOf(" ") + 1) }));

  async function receive(project: string, sha256: boolean, file: PackFile): Promise<void> {
    const bare = directBare(project);
    await locked(bare, async () => {
      const git = inBare(bare, stop.signal);
      const healthy = await git.line(["rev-parse", "--is-bare-repository"]).then((said) => said === "true", () => false);
      if (!healthy) {
        await removeFolder(bare);
        await fs.mkdir(reposDir(dataDir), { recursive: true });
        const partial = await fs.mkdtemp(join(reposDir(dataDir), ".tmp-"));
        try {
          const made = join(partial, "repo.git");
          await gitAt([], options, stop.signal)(["init", "--quiet", "--bare", "--template=", `--object-format=${sha256 ? "sha256" : "sha1"}`, made]);
          // Saved in the copy, so the tool's own git sees them too.
          const pairs = settled.map((one): [string, string] => [one.slice(0, one.indexOf("=")), one.slice(one.indexOf("=") + 1)]);
          await fs.appendFile(join(made, "config"), configFile(pairs));
          await renameRetrying(made, bare);
        } finally {
          await removeFolder(partial);
        }
      }
      try {
        await takePack(git, file.path, false);
      } catch (error) {
        if (!stop.signal.aborted) await startOver(git);
        throw error;
      }
    });
  }

  const ourRefs = (git: Git) => refsIn(git, "refs/kept", "refs/origin", "refs/local", "refs/tags");

  /** Forgets what is known to be here, so the next time everything is sent again. */
  const startOver = async (git: Git) => {
    await setRefs(git, []).catch((error) => log.warn("couldn't reset a project copy", error));
  };

  /** Makes these the only branches and tags of a project sent directly. */
  async function setRefs(git: Git, wanted: RefAt[], current?: RefAt[]): Promise<void> {
    const next = new Map<string, string>();
    const taken = new Set<string>();
    for (const { name, oid } of wanted) {
      // Two names that differ only in case are one file on Windows and Macs.
      if (taken.has(name.toLowerCase())) continue;
      taken.add(name.toLowerCase());
      next.set(name, oid);
    }
    const now = new Map((current ?? (await ourRefs(git))).map(({ name, oid }) => [name, oid]));
    const gone = [...now.keys()].filter((name) => !next.has(name)).map((name) => `delete ${name}\0\0`);
    const set = [...next].filter(([name, oid]) => now.get(name) !== oid).map(([name, oid]) => `update ${name}\0${oid}\0\0`);
    // Apart, since a branch "a" has to be gone before there can be an "a/b".
    for (const changes of [gone, set]) if (changes.length) await git(["update-ref", "--stdin", "-z"], { input: changes.join("") });
  }

  /** Points the project's branches and tags at what has just arrived, once all of it is there. */
  async function settle(direct: DirectProject, commit: string): Promise<{ bare: string; url: string; known: string[] }> {
    const bare = directBare(direct.project);
    return locked(bare, async () => {
      const git = inBare(bare, stop.signal);
      const under = (prefix: string, list: RefAt[]) => list.map(({ name, oid }) => ({ name: prefix + name, oid }));
      const refs = [...under("refs/origin/", direct.remote), ...under("refs/local/", direct.local), ...under("refs/tags/", direct.tags)];
      if (direct.shallow.length && (await exists(bare))) await fs.writeFile(join(bare, "shallow"), direct.shallow.map((oid) => `${oid}\n`).join(""));
      const current = await ourRefs(git).catch(() => undefined);
      const before = (current ?? []).map(({ oid }) => oid);
      const tips = [...new Set([commit, ...refs.map(({ oid }) => oid)])];
      if (!(await complete(git, tips, before))) {
        if (!stop.signal.aborted) await startOver(git);
        throw new SyncError("part of the project didn't arrive. Send your message again");
      }
      // The snapshot is kept, so the next session only needs what changed since.
      await setRefs(git, [...refs, { name: "refs/kept/last", oid: commit }, { name: ref, oid: commit }], current);
      if (direct.main) await git(["symbolic-ref", "HEAD", `refs/heads/${direct.main}`]);
      await fs.writeFile(join(bare, "tokenshare-used"), "");
      return { bare, url: "", known: refs.map(({ oid }) => oid) };
    });
  }

  /** What the copy calls their remote. It leads to a stand-in, so it only has to look right. */
  function shownUrl(direct: DirectProject, url: string): string | null {
    if (!direct.hasRemote) return null;
    try {
      return checkRemoteUrl(withoutCredentials(url), options.allowLocalRemotes);
    } catch {
      return "https://your-friends-computer.invalid/project.git";
    }
  }

  async function packBack(name: string, oids: string[]): Promise<PackFile | null> {
    const copy = ready.get(name);
    if (!copy?.known || !oids.length) return null;
    const space = spaces.get(name);
    return locked(copy.bare, () =>
      makePack(inBare(copy.bare, stop.signal), oids, [copy.base, ...copy.known!], space && workspaceObjects(space)),
    );
  }

  async function download(url: string, commit: string): Promise<{ bare: string; url: string }> {
    const repos = reposDir(dataDir);
    await fs.mkdir(repos, { recursive: true });
    const bare = join(repos, `${createHash("sha256").update(url).digest("hex").slice(0, 16)}.git`);
    return locked(bare, async () => {
      const anywhere = gitAt([...NETWORK, ...config(settled), "-c", "protocol.ext.allow=never"], options, stop.signal);
      const extraEnv = {
        ...(await quietSsh(anywhere, options)),
        GIT_ALLOW_PROTOCOL: options.allowLocalRemotes ? "https:http:ssh:file" : "https:http:ssh",
      };
      // Asking for the one ref first: nothing is downloaded unless the borrower could write it there.
      const check = async (address: string) => {
        const listed = await anywhere.line(["ls-remote", "--", address, ref], { extraEnv });
        if (!listed.split("\n").includes(`${commit}\t${ref}`)) {
          throw new SyncError("the project on the git remote isn't the one just sent. Send your message again");
        }
        return address;
      };
      const address = await check(url).catch(async (error: unknown) => {
        const other = alternateUrl(url);
        if (!other || !signInProblem(error)) throw error;
        return check(other).catch(() => {
          throw error;
        });
      });
      const git = gitAt([...NETWORK, `--git-dir=${bare}`, ...config(settled)], options, stop.signal);

      const clone = async () => {
        await removeFolder(bare);
        // Under another name first, so an interrupted download isn't mistaken for a copy.
        const partial = await fs.mkdtemp(join(repos, ".tmp-"));
        try {
          const target = join(partial, "repo.git");
          // Given to clone as well, the settings are saved in the copy, so the tool's own git sees them.
          await anywhere(["clone", "--bare", "--quiet", ...config(settled), "--", address, target], {
            extraEnv,
            timeoutMs: options.timeoutMs ?? 30 * 60_000,
          });
          await renameRetrying(target, bare);
        } finally {
          await removeFolder(partial);
        }
      };
      const fetch = async () => {
        await git(["fetch", "--no-write-fetch-head", "--no-tags", "--no-recurse-submodules", "--quiet", "--prune", "--",
          address, `+${ref}:${ref}`, "+refs/heads/*:refs/origin/*", "+refs/tags/*:refs/tags/*"], { extraEnv });
      };

      const healthy = await git.line(["rev-parse", "--is-bare-repository"]).then((said) => said === "true", () => false);
      if (!healthy) await clone();
      await fetch().catch(async (error: unknown) => {
        if (!(error instanceof GitError) || !/corrupt|bad object|unable to read|did not send all|\.lock/i.test(error.stderr)) {
          throw error;
        }
        log.warn("downloading a damaged project copy again", error);
        await clone();
        await fetch();
      });
      if ((await git.line(["rev-parse", "--verify", `${ref}^{commit}`])) !== commit) {
        throw new SyncError("the project on the git remote isn't the one just sent. Send your message again");
      }
      await fs.writeFile(join(bare, "tokenshare-used"), "");
      return { bare, url: address };
    });
  }

  /** Makes `folder` a worktree of `bare` without removing it: a tool may already be running in it. */
  async function attach(folder: string, bare: string, commit: string): Promise<string> {
    const git = inBare(bare, stop.signal);
    const known = await worktreeOf(folder, bare);
    if (known) return known;
    await fs.mkdir(folder, { recursive: true });
    await removeFolder(join(folder, ".git"));
    await git(["worktree", "prune", "--expire=now"]);
    const add = (at: string) => git(["worktree", "add", "--no-checkout", "--detach", "--force", "--quiet", at, commit]);
    if ((await fs.readdir(folder)).length === 0) {
      await add(folder);
    } else {
      // Git only adds a worktree in an empty folder, so make it elsewhere and move its pointer in.
      const staging = await fs.mkdtemp(join(copiesDir(dataDir), ".attach-"));
      try {
        const temporary = join(staging, relative(copiesDir(dataDir), folder));
        await add(temporary);
        await renameRetrying(join(temporary, ".git"), join(folder, ".git"));
        await git(["worktree", "repair", folder]);
      } finally {
        await removeFolder(staging);
      }
    }
    const admin = await worktreeOf(folder, bare);
    if (!admin) throw new SyncError("the project copy couldn't be made");
    return admin;
  }

  async function checkOut(folder: string, bare: string, commit: string): Promise<string> {
    const admin = await attach(folder, bare, commit);
    const git = inCopy(folder, admin);
    // An unfinished merge or rebase, or a branch the tool switched to, must not stop the next turn.
    for (const left of ["rebase-merge", "rebase-apply", "sequencer", "MERGE_HEAD", "CHERRY_PICK_HEAD", "index.lock"]) {
      await removeFolder(join(admin, left));
    }
    await git(["checkout", "--force", "--detach", "--quiet", commit]);
    await git(["clean", "-ffd", "--quiet"]).catch((error) => log.warn("some old files couldn't be removed", error));
    return admin;
  }

  async function commit(name: string): Promise<string | null> {
    const copy = ready.get(name);
    if (!copy) return null;
    const folder = copyOf(name);
    // Sending back a copy that was deleted would delete the borrower's files too.
    if (!(await exists(join(folder, ".git")))) throw new SyncError("the project copy was removed during the turn");
    const git = inCopy(folder, copy.admin);
    const scratch = await fs.mkdtemp(join(tmpdir(), "tokenshare-index-"));
    try {
      const index = join(scratch, "index");
      const extraEnv = { GIT_INDEX_FILE: index };
      await copyIndex(join(copy.admin, "index"), index);
      // Whatever the tool did to the index or its history, only the files count.
      await git(["read-tree", "--reset", copy.base], { extraEnv });
      await unlockIndex(git, extraEnv, (path) => exists(join(folder, ...path.split("/"))));
      await addAll(git, extraEnv);
      const tree = await git.line(["write-tree"], { extraEnv });
      if (tree === (await git.line(["rev-parse", `${copy.base}^{tree}`]))) return null;
      const result = await git.line(["commit-tree", tree, "-p", copy.base, "-m", "tokenshare turn result"], {
        extraEnv: {
          GIT_AUTHOR_NAME: "TokenShare Agent",
          GIT_AUTHOR_EMAIL: "agent@tokenshare.local",
          GIT_COMMITTER_NAME: "TokenShare Agent",
          GIT_COMMITTER_EMAIL: "agent@tokenshare.local",
        },
      });
      if (copy.known) return result;
      return await locked(copy.bare, async () => {
        const bare = gitAt([...NETWORK, `--git-dir=${copy.bare}`, ...config(settled)], options, stop.signal);
        await bare(
          ["push", "--force", "--no-verify", "--no-follow-tags", "--recurse-submodules=no", "--quiet", "--",
            copy.url, `${result}:${ref}`],
          { extraEnv: await quietSsh(bare, options) },
        );
        return result;
      });
    } finally {
      await removeFolder(scratch);
    }
  }

  async function history(name: string): Promise<GitChange | null> {
    const copy = ready.get(name);
    const space = spaces.get(name);
    if (!copy || !space) return null;
    const change = await workspaceChange(space, settled, options, stop.signal);
    if (!change) return null;
    const refs = objectsOf(change).map((oid, i) => [oid, `${historyRefs(sessionId)}${i}`]);
    if (refs.length && !copy.known) {
      await locked(copy.bare, async () => {
        const bare = gitAt([...NETWORK, `--git-dir=${copy.bare}`, ...config(settled)], options, stop.signal);
        const ours = waiting.get(copy.bare) ?? waiting.set(copy.bare, new Set()).get(copy.bare)!;
        for (const [, there] of refs) ours.add(there);
        await bare(
          ["push", "--force", "--no-verify", "--no-follow-tags", "--recurse-submodules=no", "--quiet", "--",
            copy.url, ...refs.map(([oid, there]) => `${oid}:${there}`)],
          { extraEnv: { ...(await quietSsh(bare, options)), ...workspaceObjects(space) } },
        );
      });
    }
    return change;
  }

  const forget = (bare: string) =>
    locked(bare, async () => {
      const git = inBare(bare);
      await git(["worktree", "prune", "--expire=now"]);
      await git(["update-ref", "-d", ref]);
    }).catch((error) => log.warn("could not tidy a project copy", error));

  /** A program the tool started may still hold the folder open; Windows then refuses for a while. */
  function removeLater(folder: string, claimed: number, delays: number[], bare: string | undefined): void {
    const [wait, ...rest] = delays;
    if (wait === undefined) return log.warn(`left a project copy behind: ${folder}`);
    setTimeout(() => {
      void locked(folder, async () => claims.get(folder.toLowerCase()) !== claimed || removeFolder(folder)).then(
        async (done) => {
          if (!done) removeLater(folder, claimed, rest, bare);
          else if (bare) await forget(bare);
        },
      );
    }, wait).unref();
  }

  const explain = (error: unknown): never => {
    log.warn("project sync failed", error);
    if (error instanceof SyncError) throw error;
    throw new SyncError(reason(error, false), true, error);
  };

  return {
    async open(name, subfolder) {
      const copy = copyOf(name);
      const folder = insideCopy(copy, subfolder);
      if (!folder) return null;
      opened(name);
      claim(copy);
      return locked(copy, async () => {
        await fs.mkdir(copy, { recursive: true });
        // A link made inside the copy must not lead the tool out of it.
        let at = copy;
        for (const part of relative(copy, folder).split(sep).filter(Boolean)) {
          at = join(at, part);
          await fs.mkdir(at).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "EEXIST") throw error;
          });
          if (!(await fs.lstat(at)).isDirectory()) return null;
        }
        if (folder !== copy) opened(name).add(folder);
        return folder;
      });
    },

    known: async (project) => {
      const bare = directBare(project);
      if (!(await exists(bare))) return [];
      const git = inBare(bare, stop.signal);
      // Git lists them by name, so the last snapshot comes first.
      const refs = await locked(bare, () => ourRefs(git)).catch(() => []);
      return [...new Set(refs.map(({ oid }) => oid))];
    },

    async packFolder(size) {
      const repos = reposDir(dataDir);
      await fs.mkdir(repos, { recursive: true });
      // Room for the pack, for what it becomes, and for the files.
      const free = await fs.statfs(repos).then(({ bavail, bsize }) => bavail * bsize, () => Infinity);
      if (free < size * 4 + 512 * 1024 ** 2) throw new SyncError("there isn't enough free disk space on your friend's computer for this project");
      return fs.mkdtemp(join(repos, ".tmp-"));
    },

    receive: (project, sha256, file) =>
      queue(() => receive(project, sha256, file)).finally(() => file.remove()).catch(explain),

    packBack: (name, oids) => queue(() => packBack(name, oids)).catch(explain),

    async prepare({ name, remoteUrl, shadowRef, commit: wanted, git: theirs, direct }) {
      // Refuse before anything is created.
      const folder = copyOf(name);
      if (shadowRef !== ref) throw new SyncError("invalid session id");
      if (!isOid(wanted)) throw new SyncError("invalid commit");
      const url = direct ? "" : checkRemoteUrl(withoutCredentials(remoteUrl), options.allowLocalRemotes);
      opened(name);
      return queue(async () => {
        if (stop.signal.aborted) throw new SyncError("this session has ended");
        ready.delete(name);
        const { bare, url: used, known } = direct ? await settle(direct, wanted) : { ...(await download(url, wanted)), known: null };
        bares.add(bare);
        bareByName.set(name, bare);
        if (!direct) remotes.set(bare, used);
        claim(folder);
        const dir = join(spacesDir(dataDir), name);
        spaces.delete(name);
        const admin = await locked(bare, () =>
          locked(folder, async () => {
            await detachWorkspace(dir, folder);
            const own = await checkOut(folder, bare, wanted);
            if (theirs) {
              const head = await inBare(bare).line(["rev-parse", `${wanted}^1`]);
              const shown = direct ? shownUrl(direct, remoteUrl) : url;
              const place = { dir, folder, admin: own, bare, head, url: shown, git: theirs, settled, shallow: direct?.shallow };
              // The files matter more: without this, git in the copy only shows a snapshot.
              await openWorkspace(place, options, stop.signal).then(
                (space) => spaces.set(name, space),
                async (error) => {
                  log.warn("git couldn't be set up in a project copy", error);
                  await detachWorkspace(dir, folder);
                },
              );
            }
            return own;
          }),
        );
        // A thread opened in a subfolder that git doesn't keep still needs it to be there.
        // Skip paths where the checkout placed a file or link instead of a directory.
        for (const inside of opened(name)) {
          let at = folder;
          for (const part of relative(folder, inside).split(sep).filter(Boolean)) {
            at = join(at, part);
            const stat = await fs.lstat(at).catch((error: NodeJS.ErrnoException) => {
              if (error.code === "ENOENT") return null;
              throw error;
            });
            if (stat) {
              if (!stat.isDirectory()) break;
            } else {
              await fs.mkdir(at);
            }
          }
        }
        ready.set(name, { bare, admin, url: used, base: wanted, known });
        return folder;
      }).catch(explain);
    },

    commit: (name) => queue(() => commit(name)).catch(explain),

    history: (name) => queue(() => history(name)).catch(explain),

    async close() {
      stop.abort();
      await queue(async () => {
        for (const name of names.keys()) {
          const folder = copyOf(name);
          const bare = ready.get(name)?.bare ?? bareByName.get(name);
          const claimed = claim(folder);
          await removeFolder(join(spacesDir(dataDir), name));
          let removed = await locked(folder, () => removeFolder(folder, 2));
          if (!removed) {
            // A server the tool left running holds the folder open.
            await stopProcessesIn(folder);
            removed = await locked(folder, () => removeFolder(folder, 4));
          }
          if (!removed) {
            removeLater(folder, claimed, options.retryRemoveMs ?? RETRY_REMOVE_MS, bare);
          }
        }
        for (const bare of bares) await forget(bare);
        ready.clear();
        bareByName.clear();
        spaces.clear();
        names.clear();
      });
    },

    async deleteRemoteSnapshot() {
      await queue(async () => {
        for (const [bare, url] of remotes) {
          await locked(bare, async () => {
            const git: Git = gitAt([...NETWORK, `--git-dir=${bare}`, ...config(settled)], options);
            const extraEnv = await quietSsh(git, options);
            const refs = [ref, ...(waiting.get(bare) ?? [])];
            const ok = await git(["push", "--no-verify", "--quiet", "--", url, ...refs.map((one) => `:${one}`)], {
              extraEnv,
              timeoutMs: 20_000,
            }).then(() => true, () => false);
            if (!ok && refs.length > 1) {
              // One missing history ref makes an atomic delete fail; retry each ref so the rest still go.
              for (const one of refs) {
                await git(["push", "--no-verify", "--quiet", "--", url, `:${one}`], {
                  extraEnv,
                  timeoutMs: 10_000,
                }).catch(() => {});
              }
            }
          });
        }
      });
    },
  };
}

/**
 * Removes what earlier runs left behind, and cached projects nobody has used for a month.
 * Call it when the app starts; `inUse` names copies that must stay.
 */
export async function sweepCopies(
  dataDir: string,
  now: number,
  inUse: ReadonlySet<string> = new Set(),
  options: SyncOptions = {},
): Promise<void> {
  const list = (folder: string) => fs.readdir(folder).catch(() => [] as string[]);
  for (const name of await list(copiesDir(dataDir))) {
    if (!inUse.has(name)) await removeFolder(join(copiesDir(dataDir), name));
  }
  for (const name of await list(spacesDir(dataDir))) {
    if (!inUse.has(name)) await removeFolder(join(spacesDir(dataDir), name));
  }
  for (const name of await list(reposDir(dataDir))) {
    const path = join(reposDir(dataDir), name);
    if (name.startsWith(".tmp-")) await removeFolder(path);
    if (!name.endsWith(".git")) continue;
    await locked(path, async () => {
      await gitAt([`--git-dir=${path}`], options)(["worktree", "prune", "--expire=now"]).catch(() => {});
      if ((await list(join(path, "worktrees"))).length) return;
      const used = await fs.stat(join(path, "tokenshare-used")).catch(() => fs.stat(path));
      if (now - used.mtimeMs > KEEP_REPO_MS) await removeFolder(path);
      // Every turn adds a little. Git itself decides whether that is worth tidying.
      else await gitAt([`--git-dir=${path}`], options)(["gc", "--auto", "--quiet"]).catch(() => {});
    });
  }
}
