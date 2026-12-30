// The key that lets a program on this computer use the daemon. A web page can reach the port, but
// can't read this file.
import { execFile } from "node:child_process";
import { constants, promises as fs } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { registerSecret } from "../redact";
import { randomHex, sleep } from "../util";

export const KEY_HEADER = "x-tokenshare-key";
export const keyPath = (dataDir: string) => join(dataDir, "local.key");

const KEY = /^[0-9a-f]{32,128}$/;

/** The key, or null before one was made. */
export async function readLocalKey(dataDir: string): Promise<string | null> {
  const path = keyPath(dataDir);
  // Another program may be in the middle of writing it.
  for (let attempt = 0; ; attempt++) {
    let text = "";
    try {
      if ((await fs.stat(path)).size <= 1024) text = (await fs.readFile(path, "utf8")).trim();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return null;
      if (attempt < 4 && ["EPERM", "EACCES", "EBUSY"].includes(code ?? "")) {
        await sleep(20 * (attempt + 1));
        continue;
      }
      throw error;
    }
    if (KEY.test(text)) {
      registerSecret(text);
      return text;
    }
    if (attempt >= 4) throw new Error(`${path} is damaged. Delete it and restart TokenShare.`);
    await sleep(20 * (attempt + 1));
  }
}

/** Unix does this with the file mode; Windows needs the rules inherited from the folder taken off. */
export async function onlyThisUser(path: string): Promise<void> {
  if (process.platform !== "win32") return fs.chmod(path, 0o600);
  const name = userInfo().username;
  const user = process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${name}` : name;
  const icacls = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe");
  // A file system without permissions, such as on a USB stick, has nothing to restrict.
  await new Promise<void>((done) =>
    execFile(icacls, [path, "/inheritance:r", "/grant:r", `${user}:F`], { windowsHide: true, timeout: 10_000 }, () => done()),
  );
}

/** Reads this computer's key, making it the first time. */
export async function localKey(dataDir: string): Promise<string> {
  const known = await readLocalKey(dataDir);
  if (known) return known;
  await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
  const path = keyPath(dataDir);
  const temporary = `${path}.${randomHex(4)}.tmp`;
  await fs.writeFile(temporary, randomHex(32), { flag: "wx", mode: 0o600 });
  try {
    await onlyThisUser(temporary);
    // A link, unlike a rename, never replaces a key another program made first.
    await fs.link(temporary, path).catch(async (error: NodeJS.ErrnoException) => {
      if (error.code === "EEXIST") return;
      // Some file systems have no hard links.
      await fs.copyFile(temporary, path, constants.COPYFILE_EXCL).then(
        () => onlyThisUser(path),
        (failed: NodeJS.ErrnoException) => {
          if (failed.code !== "EEXIST") throw failed;
        },
      );
    });
  } finally {
    await fs.rm(temporary, { force: true });
  }
  const key = await readLocalKey(dataDir);
  if (!key) throw new Error(`${path} couldn't be made.`);
  return key;
}
