const INVISIBLE = /[\u200B-\u200D\uFEFF\u00AD]/g;
const PURE_CHUNK = /^[A-Za-z0-9_-]+$/;
const MAX_JOIN_LINES = 20;

/**
 * Extracts candidate TS- or SQ- codes from arbitrary pasted chat text.
 * Handles bare codes, multi-line invites, Markdown wrappers (` * _ ~ >),
 * zero-width characters, multiple occurrences, and line-wrapped codes
 * without gluing trailing chat prose onto the payload.
 */
export function extractCodes(text: string): string[] {
  const cleaned = text
    .replace(INVISIBLE, "")
    .replace(/^[ \t]*>+[ \t]?/gm, "")
    .replace(/[`*~]/g, "");

  const seen = new Set<string>();
  const candidates: string[] = [];
  const push = (code: string) => {
    if (code.length >= 6 && !seen.has(code)) {
      seen.add(code);
      candidates.push(code);
    }
  };

  const prefix = /(?:TS|SQ)-/g;
  let match: RegExpExecArray | null;
  while ((match = prefix.exec(cleaned)) !== null) {
    const start = match.index;
    // Must not be attached to an alphanumeric/hyphen prefix (e.g. "FOOTS-"),
    // while allowing Markdown italics like "_TS-..." or quotes/punctuation.
    const prev = start > 0 ? cleaned[start - 1] : "";
    if (prev && /[A-Za-z0-9-]/.test(prev)) continue;

    const rest = cleaned.slice(start);
    const tokenMatch = rest.match(/^[A-Za-z0-9_-]+/);
    if (!tokenMatch) continue;
    const single = tokenMatch[0];
    const wrappedUnderscore = prev === "_" && single.endsWith("_");

    // Check whether the code continues onto subsequent pure base64url lines.
    const lines = rest.split(/\r?\n/);
    const firstLineTrimmed = lines[0].trim();
    let likelyWrapped: string | null = null;
    const extraContinuations: string[] = [];
    if (firstLineTrimmed === single && lines.length > 1) {
      let acc = single;
      const allJoined: string[] = [];
      let best = single;
      let stoppedLikely = false;
      for (let i = 1; i < Math.min(lines.length, MAX_JOIN_LINES); i++) {
        const line = lines[i].trim();
        if (!line || !PURE_CHUNK.test(line)) break;
        // Stop before a new TS-/SQ- code on its own line.
        if (/^(?:TS|SQ)-/.test(line)) break;
        acc += line;
        allJoined.push(acc);
        // Short all-lowercase trailing words like "thanks" are likely prose, not wrapped base64url.
        if (!stoppedLikely && (line.length >= 8 || /[A-Z0-9_-]/.test(line))) {
          best = acc;
        } else {
          stoppedLikely = true;
        }
      }
      if (best !== single) likelyWrapped = best;
      for (const joined of allJoined) {
        if (joined !== likelyWrapped) extraContinuations.push(joined);
      }
    }

    const pushWithUnderscoreVariant = (raw: string) => {
      const stripped = raw.replace(/_+$/, "");
      if (wrappedUnderscore && stripped !== raw) {
        push(stripped);
        push(raw);
      } else {
        push(raw);
        if (stripped !== raw) push(stripped);
      }
    };

    // Try likely multi-line continuation first when present, then single-line token, then deeper joins.
    if (likelyWrapped) {
      pushWithUnderscoreVariant(likelyWrapped);
    }
    pushWithUnderscoreVariant(single);
    for (const joined of extraContinuations) {
      pushWithUnderscoreVariant(joined);
    }
  }

  return candidates;
}

/** Whether pasted text appears to contain a full friend or squad code (prefix + at least 8 payload chars). */
export function hasCode(text: string): boolean {
  return extractCodes(text).some((code) => /^(?:TS|SQ)-[A-Za-z0-9_-]{8,}$/.test(code));
}
