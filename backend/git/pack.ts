// Projects sent straight between two computers, as git packs cut into chunks. A pack holds only what
// the other computer doesn't have yet.
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serial } from "../util";
import { removeFolder, SyncError, type Git } from "./run";

/** Bytes in one chunk. Small enough that messages in between don't wait long. */
export const CHUNK = 768 * 1024;
/** The most one pack may be. */
export const MAX_PACK = 4 * 1024 ** 3;
/** The most branches, and the most tags, that travel along. The newest go first. */
export const MAX_REFS = 1000;
export const MAX_SHALLOW = 10_000;
/** Below this many objects they are stored one by one, so a repository doesn't fill up with tiny packs. */
const LOOSE = 100;

export interface RefAt {
  name: string;
  oid: string;
}

/** A project that comes straight from the borrower, and what goes with its snapshot. */
export interface DirectProject {
  /** The borrower's id for this repository. Their own id is added, so it only ever means theirs. */
  project: string;
  name: string;
  /** False when their repository has no remote, so the copy has none either. */
  hasRemote: boolean;
  /** Their main branch, if they know it. */
  main: string | null;
  /** The remote's branches as they last saw them. */
  remote: RefAt[];
  /** Branches of their own beside the one they are on. */
  local: RefAt[];
  tags: RefAt[];
  /** Where their history is cut off, if they don't have all of it. */
  shallow: string[];
}

/** The line to the friend's computer, for one connector. */
export interface ProjectLink {
  /** Runs one exchange at a time, since an answer belongs to the last question. */
  exchange<T>(task: () => Promise<T>): Promise<T>;
  /** The commits the friend's computer has of this project. */
  ask(project: string, sha256: boolean): Promise<string[]>;
  /** Resolves once the friend's computer has taken the pack in. */
  send(file: string, size: number): Promise<void>;
  /** The pack that came with the last answer, if any. The caller deletes it. */
  arrived(): Promise<PackFile | null>;
}

export interface PackFile {
  path: string;
  size: number;
  remove(): Promise<unknown>;
}

const lines = (list: string[]) => list.map((one) => `${one}\n`).join("");

export const megabytes = (size: number) => (size >= 1024 ** 3 ? `${(size / 1024 ** 3).toFixed(1)} GB` : `${Math.max(1, Math.round(size / 1024 ** 2))} MB`);

/** Which of these objects the repository has. */
export async function present(git: Git, oids: string[], extraEnv: Record<string, string> = {}): Promise<string[]> {
  const unique = [...new Set(oids)];
  if (!unique.length) return [];
  const said = await git.line(["cat-file", "--batch-check=%(objectname)"], {
    input: lines(unique),
    extraEnv: { ...extraEnv, GIT_NO_LAZY_FETCH: "1" },
  });
  const missing = new Set(said.split("\n").filter((line) => line.endsWith(" missing")).map((line) => line.split(" ")[0]));
  return unique.filter((oid) => !missing.has(oid));
}

/**
 * Everything `want` needs that isn't already in `have`. Null if that is nothing. The first of `have` is
 * the snapshot nearest to it.
 */
export async function makePack(git: Git, want: string[], have: string[], extraEnv: Record<string, string> = {}): Promise<PackFile | null> {
  const folder = await fs.mkdtemp(join(tmpdir(), "tokenshare-pack-"));
  const path = join(folder, "out.pack");
  const remove = () => removeFolder(folder);
  try {
    await git(["pack-objects", "--revs", "--thin", "--stdout", "--delta-base-offset", "--quiet"], {
      // Git only leaves out the files of commits that `want` builds on. A snapshot is never one of those,
      // so its files are named too, or a big untracked file would go along every time.
      input: lines([...new Set(want), ...[...new Set(have)].map((oid) => `^${oid}`), ...have.slice(0, 1).map((oid) => `^${oid}^{tree}`)]),
      extraEnv,
      toFile: path,
    });
    const { size } = await fs.stat(path);
    if (size > MAX_PACK) throw new SyncError(`this project is too big to send (${megabytes(size)}, and the most is ${megabytes(MAX_PACK)})`);
    if ((await objectsIn(path)) === 0) {
      await remove();
      return null;
    }
    return { path, size, remove };
  } catch (error) {
    await remove();
    throw error;
  }
}

async function objectsIn(path: string): Promise<number> {
  const file = await fs.open(path, "r");
  try {
    const header = Buffer.alloc(12);
    const { bytesRead } = await file.read(header, 0, 12, 0);
    if (bytesRead < 12 || header.toString("latin1", 0, 4) !== "PACK") throw new SyncError("the project arrived damaged. Send your message again");
    return header.readUInt32BE(8);
  } finally {
    await file.close();
  }
}

/** Adds a pack's objects to the repository. `strict` also has git look for malformed ones. */
export async function takePack(git: Git, path: string, strict: boolean): Promise<void> {
  const count = await objectsIn(path);
  const check = strict ? ["--strict"] : [];
  if (count === 0) return;
  if (count < LOOSE) await git(["unpack-objects", "-q", ...check, `--max-input-size=${MAX_PACK}`], { fromFile: path });
  else await git(["index-pack", "--stdin", "--fix-thin", ...check, `--max-input-size=${MAX_PACK}`], { fromFile: path, timeoutMs: 30 * 60_000 });
}

/** Whether everything `tips` lead to is there, up to what `have` leads to. */
export const complete = (git: Git, tips: string[], have: string[]): Promise<boolean> =>
  git(["rev-list", "--objects", "--quiet", "--stdin"], { input: lines([...tips, ...have.map((oid) => `^${oid}`)]), timeoutMs: 30 * 60_000 }).then(
    () => true,
    () => false,
  );

/** Puts the chunks of a pack back together in a file. */
export class PackInbox {
  #queue = serial();
  #open: { folder: string; path: string; total: number; got: number } | null = null;
  #done: PackFile | null = null;

  constructor(private readonly folder: (size: number) => Promise<string>) {}

  /** Resolves with how much has arrived, and with the file once it is all there. */
  add(total: number, data: Buffer): Promise<{ got: number; file: PackFile | null }> {
    return this.#queue(async () => {
      if (!this.#open) {
        if (!Number.isSafeInteger(total) || total <= 0) {
          throw new SyncError("the project arrived damaged. Send your message again");
        }
        if (total > MAX_PACK) throw new SyncError("this project is too big to send");
        const folder = await this.folder(total);
        this.#open = { folder, path: join(folder, "in.pack"), total, got: 0 };
      }
      const open = this.#open;
      if (!data.length || open.total !== total || open.got + data.length > total) {
        await this.#drop();
        throw new SyncError("the project arrived damaged. Send your message again");
      }
      try {
        await fs.appendFile(open.path, data);
      } catch (error) {
        await this.#drop();
        throw error;
      }
      open.got += data.length;
      if (open.got < total) return { got: open.got, file: null };
      this.#open = null;
      const file = { path: open.path, size: total, remove: () => removeFolder(open.folder) };
      return { got: total, file };
    });
  }

  /** Forgets a pack that hasn't all arrived. */
  drop(): Promise<void> {
    return this.#queue(() => this.#drop());
  }

  async #drop(): Promise<void> {
    const open = this.#open;
    this.#open = null;
    if (open) await removeFolder(open.folder);
  }

  /** Keeps a complete pack until it is asked for. */
  async keep(file: PackFile): Promise<void> {
    await this.#done?.remove();
    this.#done = file;
  }

  /** The kept pack, once everything handed in so far has been written. */
  async collect(): Promise<PackFile | null> {
    await this.#queue(async () => {});
    const file = this.#done;
    this.#done = null;
    return file;
  }
}

/** A pack's bytes, cut into chunks for sending. */
export async function* chunksOf(path: string): AsyncGenerator<Buffer> {
  const file = await fs.open(path, "r");
  try {
    for (;;) {
      const chunk = Buffer.alloc(CHUNK);
      const { bytesRead } = await file.read(chunk, 0, CHUNK);
      if (!bytesRead) return;
      yield chunk.subarray(0, bytesRead);
    }
  } finally {
    await file.close();
  }
}
