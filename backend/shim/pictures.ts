// A picture made during a turn isn't on this computer until the turn ends, but T3 Code asks for it once,
// as soon as the step is done. So it gets a copy from the friend's computer, outside the project.
import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { PICTURE_META, pictureFrom, pictureName, PictureReads, readPictureInside } from "../acp/pictures";
import { KEEP_DAYS } from "../chats/store";

type Json = Record<string, unknown>;
const objectOf = (value: unknown): Json | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : null;

const DAY = 24 * 60 * 60 * 1000;
/** For one session, so nothing the other computer does can fill this one's disk. */
const MAX_SAVED = 300;
const folderOf = (dataDir: string) => join(dataDir, "pictures");

export class ReadPictures {
  readonly #reads = new PictureReads();
  readonly #dataDir: string;
  #saved = 0;

  constructor(dataDir: string) {
    this.#dataDir = dataDir;
  }

  /** Points a step that read a picture at a copy that is here, and takes the copy out of the message. */
  async bring(message: Json, root: string | null): Promise<void> {
    const update = objectOf(objectOf(message.params)?.update);
    if (!update) return;
    const meta = objectOf(update._meta);
    const sent = meta?.[PICTURE_META];
    if (meta && sent !== undefined) {
      delete meta[PICTURE_META];
      if (Object.keys(meta).length === 0) delete update._meta;
    }
    const read = this.#reads.observe(message);
    if (!read?.path) return;
    const picture = read.pictures[0] ?? pictureFrom(sent);
    if (!picture || this.#saved >= MAX_SAVED) return;
    const here = root ? await readPictureInside(root, read.path) : null;
    if (here?.data.equals(picture.data)) return;
    try {
      const day = new Date().toISOString().slice(0, 10);
      const folder = join(folderOf(this.#dataDir), day, randomBytes(8).toString("hex"));
      await fs.mkdir(folder, { recursive: true });
      const path = join(folder, pictureName(read.path, picture.type));
      await fs.writeFile(path, picture.data, { flag: "wx" });
      this.#saved += 1;
      update.locations = [{ path }];
    } catch {
      // T3 Code says it can't show the picture, as it would have.
    }
  }
}

/** Copies are kept as long as a chat is. */
export async function prunePictures(dataDir: string, now: number): Promise<void> {
  const folder = folderOf(dataDir);
  for (const day of await fs.readdir(folder).catch(() => [])) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Date.parse(day) + (KEEP_DAYS + 1) * DAY > now) continue;
    await fs.rm(join(folder, day), { recursive: true, force: true });
  }
}
