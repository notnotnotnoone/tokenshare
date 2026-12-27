// Checks on names and addresses that arrive from the other computer before git sees them.
import { isAbsolute } from "node:path";
import { PLAIN_ID } from "../types";
import { SyncError } from "./run";

/** Session ids come from the other computer and become folder and ref names. */
export const isSessionId = (id: string) => PLAIN_ID.test(id) && !/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(id);

export const isOid = (text: string) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(text);

/** Git's own rules for a branch or tag name, near enough. Git checks it again before using it. */
export const REF_NAME = /^(?![-/.])(?!.*(?:\.\.|@\{|\/\/|\.lock$|[/.]$))[^\s~^:?*[\\\p{Cc}]+$/u;
export const isRefName = (name: string) => name.length <= 250 && REF_NAME.test(name);

/** The hidden ref a session's snapshots travel through. */
export function shadowRefName(sessionId: string): string {
  if (!isSessionId(sessionId)) throw new SyncError("invalid session id");
  return `refs/tokenshare/${sessionId}`;
}

/** Where a session's commits, branches and tags wait for the borrower, numbered. */
export const historyRefs = (sessionId: string) => `${shadowRefName(sessionId).replace("refs/tokenshare/", "refs/tokenshare-git/")}/`;

const URL_FORM = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)(.*)$/;
const AUTHORITY = /^(?:[A-Za-z0-9_][A-Za-z0-9._~%+-]*@)?(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9.])?)(?::\d{1,5})?$/;
/** `user@host:path`. A one-letter host would be a Windows drive. */
const SCP = /^(?:[A-Za-z0-9_][A-Za-z0-9._+-]*@)?([A-Za-z0-9][A-Za-z0-9._-]*[A-Za-z0-9]|\[[0-9A-Fa-f:]+\]):(?!\/\/|-|:)(.+)$/;

/** The address without any password or token written into it. */
export function withoutCredentials(url: string): string {
  const parts = URL_FORM.exec(url);
  if (!parts) return url;
  const [, scheme, authority, path] = parts;
  const kind = scheme.toLowerCase();
  const web = kind === "http" || kind === "https";
  const at = authority.lastIndexOf("@");
  // Over ssh the user name says which account to use; over http it is often the token itself.
  const user = at >= 0 && !web ? `${authority.slice(0, at).split(":")[0]}@` : "";
  // Query strings and fragments carry tokens as often as userinfo does.
  return `${kind}://${user}${authority.slice(at + 1)}${path}`;
}

function isThisComputer(host: string): boolean {
  let name: string;
  try {
    // Turns forms such as http://2130706433 into the address they mean.
    name = new URL(`http://${host}/`).hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return true;
  }
  if (name === "localhost" || name.endsWith(".localhost")) return true;
  if (/^(127|0)\.|^169\.254\./.test(name)) return true;
  return name.startsWith("[") && /^\[(::1?\]|fe[89ab]|::ffff:)/.test(name);
}

/**
 * Lets through https and ssh addresses of other computers, and nothing else: git would also read
 * folders on this computer, run programs (`ext::`) or take an address for an option.
 */
export function checkRemoteUrl(url: string, allowLocal = false): string {
  const refuse = () => {
    throw new SyncError("invalid git remote: it has to be an https or ssh address of another computer");
  };
  if (!url || url.length > 2048 || url !== url.trim() || /\p{Cc}/u.test(url) || url.startsWith("-")) refuse();
  if (/^[A-Za-z0-9+.-]+::/.test(url)) refuse();
  const parts = URL_FORM.exec(url);
  if (parts) {
    const [, scheme, authority, path] = parts;
    const kind = scheme.toLowerCase();
    if (allowLocal && kind === "file") return url;
    const host = AUTHORITY.exec(authority)?.[1];
    if (!["https", "http", "ssh"].includes(kind) || !host || path.includes("\\")) return refuse();
    if (!allowLocal && isThisComputer(host)) return refuse();
    return url;
  }
  const host = SCP.exec(url)?.[1];
  // `user:password@host:path` is not a form git understands, and would send the password along.
  if (host && !url.includes("\\") && !/^[^/@]*:[^/]*@/.test(url)) {
    if (!allowLocal && isThisComputer(host)) return refuse();
    return url;
  }
  if (allowLocal && isAbsolute(url)) return url;
  return refuse();
}

const KNOWN_HOSTS = /^(github\.com|gitlab\.com|bitbucket\.org|codeberg\.org)$/i;

/** The same repository over the other protocol, for a lender who signs in the other way. */
export function alternateUrl(url: string): string | null {
  const lower = url.replace(/^[A-Za-z][A-Za-z0-9+.-]*:/, (scheme) => scheme.toLowerCase());
  const web = /^https:\/\/([^/@:]+)\/(.+)$/.exec(lower);
  if (web) return KNOWN_HOSTS.test(web[1]) ? `git@${web[1]}:${web[2]}` : null;
  const ssh = /^(?:git@([^/:]+):|ssh:\/\/git@([^/:]+)(?::22)?\/)(.+)$/.exec(lower);
  const host = ssh?.[1] ?? ssh?.[2];
  return host && KNOWN_HOSTS.test(host) ? `https://${host}/${ssh![3]}` : null;
}
