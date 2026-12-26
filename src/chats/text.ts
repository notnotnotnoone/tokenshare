// Reads the little bit of Markdown agents write, into plain pieces. Everything in it comes from another
// computer, so nothing here ever becomes HTML and links stay text.

export interface Span {
  kind: "text" | "code" | "bold";
  text: string;
}

export type Block =
  | { kind: "code"; text: string }
  | { kind: "heading" | "text"; spans: Span[] }
  | { kind: "list"; items: { mark: string; depth: number; spans: Span[] }[] };

export function spansOf(text: string): Span[] {
  const spans: Span[] = [];
  let at = 0;
  // A link shows where it really goes, whatever it says.
  const plain = text.replace(/!?\[([^\]\n]{0,300})\]\(([^()\s]{1,2000})\)/g, (_all, label: string, to: string) => (label === to || !label ? to : `${label} (${to})`));
  for (const found of plain.matchAll(/`([^`\n]+)`|\*\*([^*\n]+)\*\*/g)) {
    if (found.index > at) spans.push({ kind: "text", text: plain.slice(at, found.index) });
    spans.push(found[1] !== undefined ? { kind: "code", text: found[1] } : { kind: "bold", text: found[2] });
    at = found.index + found[0].length;
  }
  if (at < plain.length) spans.push({ kind: "text", text: plain.slice(at) });
  return spans;
}

export function blocksOf(text: string): Block[] {
  const blocks: Block[] = [];
  let lines: string[] = [];
  const flush = () => {
    if (lines.length) blocks.push({ kind: "text", spans: spansOf(lines.join("\n")) });
    lines = [];
  };
  const all = text.split("\n");
  for (let i = 0; i < all.length; i++) {
    const line = all[i];
    const fence = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    const item = /^(\s*)([-*+]|\d{1,3}[.)])\s+(.*)$/.exec(line);
    const heading = /^#{1,6}\s+(.*)$/.exec(line)?.[1];
    if (fence) {
      flush();
      const code: string[] = [];
      // One that is still being written has no end yet.
      while (++i < all.length && !all[i].trim().startsWith(fence)) code.push(all[i]);
      blocks.push({ kind: "code", text: code.join("\n") });
    } else if (heading !== undefined) {
      flush();
      blocks.push({ kind: "heading", spans: spansOf(heading) });
    } else if (item) {
      flush();
      const entry = { mark: /\d/.test(item[2]) ? item[2] : "•", depth: Math.min(3, Math.floor(item[1].length / 2)), spans: spansOf(item[3]) };
      const last = blocks.at(-1);
      if (last?.kind === "list") last.items.push(entry);
      else blocks.push({ kind: "list", items: [entry] });
    } else if (line.trim()) lines.push(line);
    else flush();
  }
  flush();
  return blocks;
}
