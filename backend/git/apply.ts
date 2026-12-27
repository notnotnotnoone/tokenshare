// Puts what the friend's tool changed into the borrower's files, one file at a time, without
// touching the index or a branch. A file also changed here is merged, or left exactly as it is.
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { randomHex, renameRetrying } from "../util";
import { exists, removeFolder, SyncError, type Git } from "./run";

export interface Applied {
  /** Files written or removed here. */
  changed: string[];
  /** Also changed here during the turn, or not a plain file: left as they are. */
  conflicts: string[];
  /** Names no honest tool would write, such as one inside .git. */
  refused: string[];
  /** The friend's version of the conflicting files. */
  patch: string | null;
}

/** A ref whose history holds the files as they were before each turn changed them. */
export const BACKUP_REF = "refs/tokenshare-backup";

const MAX_CHANGES = 20_000;
const MAX_FILE = 200 * 1024 * 1024;

interface Change {
  path: string;
  oldMode: string;
  newMode: string;
  oldOid: string | null;
  newOid: string | null;
}

type Disk = { kind: "missing" } | { kind: "blocked" } | { kind: "file"; data: Buffer; mode: number };

/** What to tell the user about a result that didn't go in whole, or null if it did. */
export function describeApplied({ conflicts, refused, patch }: Applied): string | null {
  const names = (list: string[]) =>
    list.slice(0, 5).join(", ") + (list.length > 5 ? ` and ${list.length - 5} more` : "");
  const said: string[] = [];
  if (conflicts.length) {
    said.push(
      `these files were left as you have them, because they also changed here or can't be merged: ${names(conflicts)}` +
        (patch ? `. Your friend's version is saved in ${patch} (add it with git apply --3way)` : ""),
    );
  }
  if (refused.length) said.push(`these unsafe file names were ignored: ${names(refused)}`);
  return said.length ? said.join("; ") : null;
}

const IGNORABLE = /[‌-‏‪-‮⁪-⁯﻿]/g;

/** Whether a path from the other computer names an ordinary file inside a folder. */
export function safePath(path: string): boolean {
  if (!path || path.length > 4096 || path.includes("\\") || path.includes("�") || /\p{Cc}/u.test(path)) return false;
  return path.split("/").every((part) => {
    const plain = part.replace(IGNORABLE, "").replace(/[. ]+$/, "").toLowerCase();
    if (!part || part === "." || part === ".." || plain === ".git" || /^git~\d+$/.test(plain)) return false;
    // Names Windows would take for something other than a file of that name.
    if (process.platform !== "win32") return true;
    return !/[<>:"|?*]|[. ]$/.test(part) && !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part);
  });
}

export function parseChanges(output: Buffer): Change[] {
  const fields = output.toString("utf8").split("\0");
  const changes: Change[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [oldMode, newMode, oldOid, newOid] = fields[i].slice(1).split(" ");
    const oid = (value: string) => (/^0+$/.test(value) ? null : value);
    changes.push({ path: fields[i + 1], oldMode, newMode, oldOid: oid(oldOid), newOid: oid(newOid) });
  }
  return changes;
}

function parseTree(output: Buffer): Map<string, string> {
  const files = new Map<string, string>();
  for (const entry of output.toString("utf8").split("\0")) {
    const tab = entry.indexOf("\t");
    if (tab > 0) files.set(entry.slice(tab + 1), entry.slice(0, tab).split(" ")[2]);
  }
  return files;
}

async function look(root: string, path: string): Promise<Disk> {
  const parts = path.split("/");
  let at = root;
  for (const [i, part] of parts.entries()) {
    at = join(at, part);
    const stat = await fs.lstat(at).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!stat) return { kind: "missing" };
    if (i === parts.length - 1) {
      if (!stat.isFile() || stat.size > MAX_FILE) break;
      return { kind: "file", data: await fs.readFile(at), mode: stat.mode };
    }
    // Writing through a link, or into another repository, would change files outside this project.
    if (!stat.isDirectory() || (await exists(join(at, ".git")))) break;
  }
  return { kind: "blocked" };
}

/** Replaces or creates a file all at once, unless it changed since `expected` was read. */
async function replaceFile(full: string, data: Buffer, expected: Buffer | null, mode: number): Promise<void> {
  await fs.mkdir(dirname(full), { recursive: true });
  const tmp = join(dirname(full), `.tokenshare-${randomHex(6)}.tmp`);
  await fs.writeFile(tmp, data, { flag: "wx", mode });
  try {
    if (expected) await fs.chmod(tmp, mode);
    const same = expected ? expected.equals(await fs.readFile(full)) : !(await exists(full));
    if (!same) throw new Error("changed while being written");
    await renameRetrying(tmp, full);
  } finally {
    await fs.rm(tmp, { force: true });
  }
}

async function removeFile(root: string, full: string, expected: Buffer): Promise<void> {
  if (!expected.equals(await fs.readFile(full))) throw new Error("changed while being removed");
  await fs.unlink(full);
  for (let folder = dirname(full); relative(root, folder); folder = dirname(folder)) {
    if (!(await fs.rmdir(folder).then(() => true, () => false))) break;
  }
}

/** The blob that has both sets of edits, or null if they overlap or the file isn't text. */
async function merge(git: Git, base: string, ours: string, theirs: string): Promise<string | null> {
  const folder = await fs.mkdtemp(join(tmpdir(), "tokenshare-merge-"));
  try {
    const files = ["ours", "base", "theirs"].map((name) => join(folder, name));
    for (const [i, oid] of [ours, base, theirs].entries()) await fs.writeFile(files[i], await git(["cat-file", "blob", oid]));
    const merged = await git(["merge-file", "-p", "--quiet", ...files]).catch(() => null);
    return merged && (await git.line(["hash-object", "-w", "--no-filters", "--stdin"], { input: merged }));
  } finally {
    await removeFolder(folder);
  }
}

/** Gives the bytes the line endings the borrower's file already has. */
function keepLineEndings(data: Buffer, current: Buffer | null): Buffer {
  if (!current || data.includes(0) || current.includes(0)) return data;
  const have = current.toString("latin1");
  const bytes = data.toString("latin1");
  const wantsCrlf = have.includes("\r\n") && !/(^|[^\r])\n/.test(have);
  const wantsLf = !have.includes("\r\n") && have.includes("\n");
  if (wantsCrlf && !bytes.includes("\r\n") && bytes.includes("\n")) {
    return Buffer.from(bytes.replace(/\n/g, "\r\n"), "latin1");
  }
  if (wantsLf && bytes.includes("\r\n")) return Buffer.from(bytes.replace(/\r\n/g, "\n"), "latin1");
  return data;
}

async function applyOne(
  git: Git,
  root: string,
  change: Change,
  before: Disk,
  ours: string | null,
): Promise<"changed" | "conflict" | "same"> {
  const { path, oldOid: base, newOid: theirs } = change;
  const full = join(root, ...path.split("/"));
  const now = await look(root, path);
  if (now.kind === "blocked") return "conflict";

  const write = async (oid: string, current: Buffer | null, existing: number | null) => {
    // New files stay as the tool wrote them; existing files keep the line endings they have here.
    const data = current
      ? keepLineEndings(await git(["cat-file", "--filters", `--path=${path}`, oid]), current)
      : await git(["cat-file", "blob", oid]);
    const executable = change.newMode === "100755";
    let mode = executable ? 0o777 : 0o666;
    if (existing !== null) {
      mode = existing & 0o777;
      if (change.oldMode !== change.newMode) mode = executable ? mode | 0o111 : mode & 0o666;
    }
    await replaceFile(full, data, current, mode);
  };

  if (now.kind === "missing") {
    if (theirs === null) return "same";
    if (base !== null) return "conflict";
    await write(theirs, null, null);
    return "changed";
  }
  if (before.kind !== "file" || !before.data.equals(now.data)) return "conflict";
  // A file git ignores isn't in the snapshot, so it is never overwritten.
  const have = ours ?? (await git.line(["hash-object", "--stdin", `--path=${path}`], { input: now.data }));
  if (have === theirs) {
    // Only whether it can be run changed, which Windows doesn't keep.
    if (process.platform === "win32" || base === null || change.oldMode === change.newMode) return "same";
    await fs.chmod(full, change.newMode === "100755" ? (now.mode & 0o777) | 0o111 : now.mode & 0o666);
    return "changed";
  }
  if (ours !== null && ours === base) {
    if (theirs === null) await removeFile(root, full, now.data);
    else await write(theirs, now.data, now.mode);
    return "changed";
  }
  if (ours === null || base === null || theirs === null) return "conflict";
  const merged = await merge(git, base, ours, theirs);
  if (merged === null) return "conflict";
  await write(merged, now.data, now.mode);
  return "changed";
}

async function savePatch(git: Git, gitDir: string, base: string, theirs: string, paths: string[]): Promise<string> {
  const parts: Buffer[] = [];
  // Windows limits how long a command can be.
  for (let i = 0; i < paths.length; i += 100) {
    parts.push(
      await git(
        ["diff-tree", "-r", "-p", "--binary", "--no-renames", "--no-ext-diff", "--no-textconv",
          "--src-prefix=a/", "--dst-prefix=b/", base, theirs, "--", ...paths.slice(i, i + 100)],
        { extraEnv: { GIT_LITERAL_PATHSPECS: "1" } },
      ),
    );
  }
  const file = join(gitDir, `tokenshare-${theirs.slice(0, 10)}.patch`);
  await fs.writeFile(file, Buffer.concat(parts));
  return file;
}

/**
 * Applies the difference between the commits `base` and `theirs` to the files in `root`.
 * `snapshot` returns the tree of the files as they are now, made the same way as `base`.
 */
export async function applyTurn(
  git: Git,
  place: { root: string; gitDir: string },
  base: string,
  theirs: string,
  snapshot: () => Promise<{ tree: string; head: string }>,
): Promise<Applied> {
  const { root, gitDir } = place;
  const changes = parseChanges(await git(["diff-tree", "-r", "-z", "--no-renames", base, theirs]));
  if (changes.length > MAX_CHANGES) throw new SyncError("your friend's computer sent back too many files to be believable");
  const applied: Applied = { changed: [], conflicts: [], refused: [], patch: null };
  const wanted = changes.filter((change) => {
    if (safePath(change.path)) return true;
    applied.refused.push(change.path.replace(/\p{Cc}/gu, "?"));
    return false;
  });
  if (!wanted.length) return applied;

  // Read what is there before the snapshot, so a save made while we work is noticed.
  const before = new Map<string, Disk>();
  for (const change of wanted) before.set(change.path, await look(root, change.path));
  const { tree, head } = await snapshot();
  const identity = {
    GIT_AUTHOR_NAME: "TokenShare",
    GIT_AUTHOR_EMAIL: "tokenshare@local",
    GIT_COMMITTER_NAME: "TokenShare",
    GIT_COMMITTER_EMAIL: "tokenshare@local",
  };
  const backup = await git.line(["commit-tree", tree, "-p", head, "-m", "your files before TokenShare changed them"], {
    extraEnv: identity,
  });
  await git(["update-ref", "--create-reflog", "-m", "before a turn", BACKUP_REF, backup]);
  const current = parseTree(await git(["ls-tree", "-r", "-z", "--full-tree", tree]));

  // Deletions first: a file may turn into a folder.
  wanted.sort((a, b) => Number(a.newOid !== null) - Number(b.newOid !== null));
  for (const change of wanted) {
    // Links and submodules are never written: a link could point anywhere on this computer.
    const plain = [change.oldMode, change.newMode].every((mode) => ["000000", "100644", "100755"].includes(mode));
    const outcome = plain
      ? await applyOne(git, root, change, before.get(change.path)!, current.get(change.path) ?? null).catch(
          () => "conflict" as const,
        )
      : "conflict";
    if (outcome === "changed") applied.changed.push(change.path);
    else if (outcome === "conflict") applied.conflicts.push(change.path);
  }
  if (applied.conflicts.length) applied.patch = await savePatch(git, gitDir, base, theirs, applied.conflicts);
  return applied;
}
