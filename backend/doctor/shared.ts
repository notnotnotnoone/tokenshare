// Small pieces shared by the check code and the prompt without a cycle between them.
import { join } from "node:path";
import { errorText } from "../util";

export const REPOSITORY = "https://github.com/notnotnotnoone/tokenshare";

/** Joins a folder with the name of a launcher there. */
export function program(folder: string, name: string, platform: NodeJS.Platform = process.platform): string {
  return join(folder, platform === "win32" ? `${name}.cmd` : name);
}

/** A path as a command to paste into a terminal. */
export function quoted(path: string, platform: NodeJS.Platform = process.platform): string {
  // PowerShell prints a quoted path instead of running it, unless `&` comes first.
  const call = platform === "win32" ? "& " : "";
  return `${call}"${path}"`;
}

/** The error and its causes, the way anyhow's `{e:#}` shows them. */
export function errorDetail(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current !== undefined && current !== null; depth++) {
    parts.push(errorText(current));
    current =
      typeof current === "object" && current !== null && "cause" in current
        ? (current as { cause: unknown }).cause
        : undefined;
  }
  return parts.filter((part) => part.length > 0).join(": ");
}
