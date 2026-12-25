// Keeps codes, keys and login tokens out of anything an agent, a log or a chat could keep.

const HIDDEN = "[hidden]";

/** Secrets this computer holds, hidden wherever they turn up, whatever shape they have. */
const known = new Set<string>();

export function registerSecret(secret: string): void {
  if (secret.length >= 16) known.add(secret);
}

const PATTERNS: [RegExp, (match: string, ...groups: string[]) => string][] = [
  // Codes, including ones a chat wrapped onto more lines. T3 Code ids start with a small "ts-" and are not secret.
  [/(TS-|SQ-)[A-Za-z0-9_-]{13,}(?:[\s`>*"']{1,8}(?=[A-Za-z0-9_-]*[0-9_])[A-Za-z0-9_-]{16,})*/g, (_, start) => start + HIDDEN],
  // JSON escapes can glue a letter to the front, as in "\nsk-...".
  [/(?<![A-Za-z0-9_-])(\\[nrt])?(sk-)[A-Za-z0-9_-]{13,}/g, (_, glued, start) => (glued ?? "") + start + HIDDEN],
  [/\b(gh[pousr]_|github_pat_|xox[abprs]-|AIza|AKIA)[A-Za-z0-9_-]{8,}/g, (_, start) => start + HIDDEN],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+/g, () => HIDDEN],
  [/\b(Bearer)(\s+)[A-Za-z0-9._~+/=-]{8,}/gi, (_, word, space) => word + space + HIDDEN],
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@'"]*:[^\s/@'"]*@/gi, (_, scheme) => `${scheme}${HIDDEN}@`],
  [/\b(https?:\/\/)[^\s/@'":]{16,}@/gi, (_, scheme) => `${scheme}${HIDDEN}@`],
  [/([?&](?:access_token|token|key|secret|api_key)=)[^&\s'"]+/gi, (_, name) => name + HIDDEN],
  [
    /((?:secret|x-tokenshare-key|api[_-]?key|auth[_-]?token|password)\\?["']?\s*[:=]\s*\\?["']?)(?!\[hidden\])[A-Za-z0-9._~+/=-]{8,}/gi,
    (_, name) => name + HIDDEN,
  ],
];

/** Replaces every code and key in `text`, keeping just enough to tell what it was. */
export function redact(text: string): string {
  let out = text;
  for (const [pattern, replace] of PATTERNS) out = out.replace(pattern, replace as (match: string) => string);
  for (const secret of known) out = out.replaceAll(secret, HIDDEN);
  return out;
}

export function redactJson<T>(value: T): T {
  if (typeof value === "string") return redact(value) as T;
  if (Array.isArray(value)) return value.map(redactJson) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, redactJson(inner)])) as T;
  }
  return value;
}
