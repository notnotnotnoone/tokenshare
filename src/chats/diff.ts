// What changed between two versions of a file, line by line.

export interface DiffLine {
  kind: "same" | "added" | "removed" | "gap";
  text: string;
}

/** Past this many comparisons a change is shown as all of the old and then all of the new. */
const MAX_WORK = 4_000_000;
const CONTEXT = 3;

const linesOf = (text: string) => {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
};

function between(before: string[], after: string[]): DiffLine[] {
  const removed = before.map((text): DiffLine => ({ kind: "removed", text }));
  const added = after.map((text): DiffLine => ({ kind: "added", text }));
  if (!before.length || !after.length || before.length * after.length > MAX_WORK) return [...removed, ...added];
  // The longest run of lines both have, from each place on.
  const width = after.length + 1;
  const longest = new Uint32Array((before.length + 1) * width);
  for (let i = before.length - 1; i >= 0; i--) {
    for (let j = after.length - 1; j >= 0; j--) {
      longest[i * width + j] = before[i] === after[j] ? longest[(i + 1) * width + j + 1] + 1 : Math.max(longest[(i + 1) * width + j], longest[i * width + j + 1]);
    }
  }
  const lines: DiffLine[] = [];
  let [i, j] = [0, 0];
  while (i < before.length && j < after.length) {
    if (before[i] === after[j]) {
      lines.push({ kind: "same", text: before[i++] });
      j++;
    } else if (longest[(i + 1) * width + j] >= longest[i * width + j + 1]) lines.push(removed[i++]);
    else lines.push(added[j++]);
  }
  return [...lines, ...removed.slice(i), ...added.slice(j)];
}

export interface FileDiff {
  lines: DiffLine[];
  added: number;
  removed: number;
}

/** Unchanged lines are only kept near a change. */
export function diffLines(before: string | null, after: string): FileDiff {
  const [old, now] = [linesOf(before ?? ""), linesOf(after)];
  let start = 0;
  while (start < old.length && start < now.length && old[start] === now[start]) start++;
  let end = 0;
  while (end < old.length - start && end < now.length - start && old[old.length - 1 - end] === now[now.length - 1 - end]) end++;
  const same = (lines: string[]) => lines.map((text): DiffLine => ({ kind: "same", text }));
  const all = [...same(old.slice(0, start)), ...between(old.slice(start, old.length - end), now.slice(start, now.length - end)), ...same(old.slice(old.length - end))];

  const near = new Uint8Array(all.length);
  all.forEach(({ kind }, at) => {
    if (kind !== "same") near.fill(1, Math.max(0, at - CONTEXT), at + CONTEXT + 1);
  });
  const lines: DiffLine[] = [];
  for (let at = 0; at < all.length; at++) {
    if (near[at]) lines.push(all[at]);
    else {
      let to = at;
      while (to < all.length && !near[to]) to++;
      lines.push({ kind: "gap", text: `${to - at} unchanged ${to - at === 1 ? "line" : "lines"}` });
      at = to - 1;
    }
  }
  const count = (kind: DiffLine["kind"]) => all.filter((line) => line.kind === kind).length;
  return { lines, added: count("added"), removed: count("removed") };
}
