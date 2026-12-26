// Makes text from a friend's chat fit to keep and show: this computer's own folders become paths inside
// the project, and nothing in it can move the cursor, hide or turn around other text.
const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function rootPattern(root: string): RegExp | null {
  const parts = root.trim().replace(/[\\/]+$/, "").split(/[\\/]+/);
  // Something as short as "/" or "C:\" would match everywhere.
  if (parts.filter(Boolean).length < 2) return null;
  const drive = /^([a-z]):$/i.exec(parts[0]);
  const start = drive ? `(?:${drive[1]}:|[\\\\/]${drive[1]})` : escapeRegex(parts[0]);
  const body = [start, ...parts.slice(1).map(escapeRegex)].join("[\\\\/]+");
  return new RegExp(`${body}(?:[\\\\/]+(?=[^\\s"'\`\\\\/])|(?![\\w.-]))`, drive ? "gi" : "g");
}

const ANSI = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
/** Control characters, and the ones that hide text or turn it around. */
const UNSEEN = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u200b\u200e\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;

export const plain = (text: string) => text.replace(ANSI, "").replace(/\r\n?/g, "\n").replace(UNSEEN, "");

export type Clean = (text: string, max: number) => string;

/** `roots` are the folders the project is in, on either computer. */
export function cleaner(roots: (string | null | undefined)[]): Clean {
  const patterns = [...new Set(roots)]
    .filter((root): root is string => !!root)
    .sort((a, b) => b.length - a.length)
    .map(rootPattern)
    .filter((one): one is RegExp => one !== null);
  return (text, max) => {
    // Cut first, so a huge message isn't searched whole.
    let out = plain(text.length > max * 2 ? text.slice(0, max * 2) : text);
    for (const pattern of patterns) out = out.replace(pattern, (found) => (/[\\/]$/.test(found) ? "" : "."));
    return out.length > max ? `${out.slice(0, max)}\n(cut off here)` : out;
  };
}

/** Keeps the start and the end, which say the most about a command. */
export function middleOut(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.floor(max / 4);
  return `${text.slice(0, head)}\n(${(text.length - max).toLocaleString("en-US")} characters left out)\n${text.slice(text.length - (max - head))}`;
}
