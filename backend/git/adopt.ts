// Takes the commits, branches and pushes a friend's Claude made into the borrower's repository.
// Nothing here is overwritten: a branch that moved in the meantime keeps its place, and what Claude
// did to it goes beside it under another name.
import { join } from "node:path";
import { sleep } from "../util";
import { parseChanges } from "./apply";
import { exists, NETWORK, reason, type Git } from "./run";
import { UNFINISHED, type GitChange, type RefChange } from "./workspace";

/** The branch and commit the borrower was on when the turn's snapshot was made. */
export interface SentFrom {
  branch: string | null;
  head: string;
}

const LOG = ["--create-reflog", "-m", "from your friend's Claude, by TokenShare"];

const names = (list: string[]) => (list.length > 1 ? `${list.slice(0, -1).join(", ")} and ${list.at(-1)}` : (list[0] ?? ""));

/** Branches open in the repository's other folders, which must not move under them. */
async function openElsewhere(git: Git, own: string | null): Promise<Set<string>> {
  const listed = await git.line(["worktree", "list", "--porcelain"]).catch(() => "");
  const open = [...listed.matchAll(/^branch refs\/heads\/(.+)$/gm)].map((match) => match[1]);
  return new Set(open.filter((branch) => branch !== own));
}

/**
 * Whether these commits hold a large file itself where the project keeps a Git LFS pointer. The copy on
 * the friend's computer has no LFS, so what is committed there goes in whole.
 */
async function wholeLargeFiles(git: Git, from: string, tips: string[]): Promise<boolean> {
  const isPointer = async (oid: string) => {
    const size = Number(await git.line(["cat-file", "-s", oid]));
    return size === 0 || (size < 1024 && (await git(["cat-file", "blob", oid])).toString("utf8").startsWith("version https://git-lfs"));
  };
  for (const tip of new Set(tips)) {
    const changes = parseChanges(await git(["diff-tree", "-r", "-z", "--no-renames", from, tip])).filter((one) => one.newOid && one.newMode.startsWith("100"));
    if (!changes.length) continue;
    const said = (await git(["check-attr", "-z", "--stdin", "filter"], { input: Buffer.from(changes.map(({ path }) => `${path}\0`).join("")) })).toString("utf8").split("\0");
    for (const [i, { oldOid, newOid }] of changes.entries()) {
      if (said[i * 3 + 2] !== "lfs" || (await isPointer(newOid!))) continue;
      if (!oldOid || (await isPointer(oldOid))) return true;
    }
  }
  return false;
}

export async function adoptChange(
  git: Git,
  place: { gitDir: string; remote: string | null; network: Record<string, string> },
  sent: SentFrom,
  change: GitChange,
  /** False if some of the turn's files couldn't be added. Moving the branch would then make those look undone. */
  filesIn: boolean,
): Promise<string[]> {
  const notes: string[] = [];
  const nobody = "0".repeat(sent.head.length);
  const { gitDir, remote } = place;
  const oidOf = (ref: string) => git.line(["rev-parse", "--verify", "--quiet", ref]).catch(() => null);
  const now = {
    branch: await git.line(["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => null),
    head: await oidOf("HEAD^{commit}"),
  };
  // Editors hold this for a moment at a time. Moving the branch while the index can't follow would make the commits look undone.
  for (let i = 0; i < 20 && (await exists(join(gitDir, "index.lock"))); i++) await sleep(100);
  const busy = (await Promise.all([...UNFINISHED, "index.lock"].map((name) => exists(join(gitDir, name))))).includes(true);
  const tips = [change.head?.oid, ...change.branches.map(({ to }) => to), ...change.pushes.map(({ to }) => to)];
  const lfs = await wholeLargeFiles(git, sent.head, tips.filter((oid) => typeof oid === "string"));
  const untouched = filesIn && !busy && !lfs && now.branch === sent.branch && now.head === sent.head;
  const elsewhere = await openElsewhere(git, now.branch);
  const follows = (older: string, newer: string) => git(["merge-base", "--is-ancestor", older, newer]).then(() => true, () => false);

  /** Puts a branch's new commit under its own name, or a free one beside it. Returns the name used. */
  const settle = async (name: string, from: string | null, to: string): Promise<string | null> => {
    const have = await oidOf(`refs/heads/${name}`);
    if (have === to) return name;
    const open = lfs || elsewhere.has(name) || (name === now.branch && !untouched);
    if (!open && (have === null || have === from || (await follows(have, to)))) {
      const moved = await git(["update-ref", ...LOG, `refs/heads/${name}`, to, have ?? nobody]).then(() => true, () => false);
      if (moved) return name;
    }
    for (let n = 1; n < 100; n++) {
      const aside = `tokenshare/${name}${n > 1 ? `-${n}` : ""}`;
      const there = await oidOf(`refs/heads/${aside}`);
      if (there !== null && there !== to) continue;
      if (there === null) await git(["update-ref", ...LOG, `refs/heads/${aside}`, to, nobody]);
      if (lfs) notes.push(`this project keeps large files in Git LFS, which your friend's computer can't, so nothing was pushed and the commits are on the branch ${aside}. The files are here: commit them yourself`);
      else notes.push(`${name} is in use or changed here too, so your friend's Claude's commits are on the branch ${aside}`);
      return aside;
    }
    return null;
  };

  const placed = new Map<string, string | null>();
  // Delete removed branches first so a name like "feat/old" doesn't block creating "feat".
  for (const { name, from, to } of change.branches) {
    // Only a branch that is still exactly what Claude saw goes.
    if (to === null && from && name !== now.branch && !elsewhere.has(name)) {
      await git(["update-ref", "-d", `refs/heads/${name}`, from]).catch(() => {});
    }
  }
  for (const { name, from, to } of change.branches) {
    if (to !== null) placed.set(name, await settle(name, from, to));
  }
  for (const { name, to } of change.tags) {
    if (to !== null) await git(["update-ref", `refs/tags/${name}`, to, nobody]).catch(() => {});
  }

  if (!change.head) notes.push("your friend's Claude left a merge or rebase unfinished, so only its files were added");
  else if (untouched) {
    const { branch, oid } = change.head;
    const target = branch === null ? null : (placed.get(branch) ?? branch);
    if (target === null) {
      if (sent.branch !== null || oid !== sent.head) await git(["update-ref", "--no-deref", ...LOG, "HEAD", oid]);
    } else if (target !== now.branch) {
      if (!elsewhere.has(target) && (await oidOf(`refs/heads/${target}`)) === oid) {
        await git(["symbolic-ref", "-m", "from your friend's Claude, by TokenShare", "HEAD", `refs/heads/${target}`]);
        notes.push(`you're now on the branch ${target}`);
      }
    }
    // The files are already right. This makes the index agree, keeping what was staged where it can.
    const landed = await oidOf("HEAD^{commit}");
    if (landed && landed !== sent.head) {
      await git(["read-tree", "-i", "-m", sent.head, landed]).catch(async () => {
        // A file that is only partly staged is in the way. Only what the commits touch changes, so the rest stays staged.
        const input = await git(["diff-tree", "-r", "-z", "--name-only", "--no-renames", sent.head, landed]);
        if (input.length) {
          await git(["reset", "--quiet", landed, "--pathspec-from-file=-", "--pathspec-file-nul"], { input, extraEnv: { GIT_LITERAL_PATHSPECS: "1" } });
        }
      });
    }
  }

  // Without a remote there was nothing it could have pushed to.
  if (remote === null || lfs) return notes;
  const pushed = await push(git, remote, place.network, change.pushes, notes);
  for (const { name, to } of change.branches) {
    const here = placed.get(name);
    if (to === null || here !== name || !pushed.has(`refs/heads/${name}`)) continue;
    if (await git.line(["config", "--get", `branch.${name}.remote`]).catch(() => "")) continue;
    await git(["branch", "--quiet", `--set-upstream-to=${remote}/${name}`, name]).catch(() => {});
  }
  return notes;
}

/** Makes the pushes for real, each only if the remote still has what Claude saw there. */
async function push(git: Git, remote: string, network: Record<string, string>, pushes: RefChange[], notes: string[]): Promise<Set<string>> {
  const done: string[] = [];
  const pushed = new Set<string>();
  for (const { name, from, to } of pushes) {
    const short = name.replace(/^refs\/(heads|tags)\//, "");
    try {
      await git(
        [...NETWORK, "push", "--no-verify", "--no-follow-tags", "--recurse-submodules=no", "--quiet",
          `--force-with-lease=${name}:${from ?? ""}`, "--", remote, `${to ?? ""}:${name}`],
        { extraEnv: network },
      );
      pushed.add(name);
      done.push(to === null ? `the removal of ${short}` : short);
    } catch (error) {
      const stale = /stale info|fetch first|non-fast-forward/i.test(String((error as { stderr?: string }).stderr));
      notes.push(`${short} couldn't be pushed (${stale ? `${remote} changed in the meantime. Pull, then push again` : reason(error, true)})`);
    }
  }
  if (done.length) notes.unshift(`pushed ${names(done)} to ${remote}`);
  return pushed;
}
