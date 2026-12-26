import { describe, expect, it } from "vitest";
import { diffLines } from "./diff";

const shown = (before: string | null, after: string) => diffLines(before, after).lines.map(({ kind, text }) => `${{ same: " ", added: "+", removed: "-", gap: "~" }[kind]}${text}`);
const many = (n: number) => Array.from({ length: n }, (_, i) => `line ${i}`).join("\n");

describe("what changed in a file", () => {
  it("shows the changed lines with a few around them", () => {
    expect(shown(many(20), many(20).replace("line 10\n", "line ten\nand a half\n"))).toEqual([
      "~7 unchanged lines", " line 7", " line 8", " line 9", "-line 10", "+line ten", "+and a half", " line 11", " line 12", " line 13", "~6 unchanged lines",
    ]);
  });
  it("shows a new file as all added, and an emptied one as all removed", () => {
    expect(shown(null, "a\nb\n")).toEqual(["+a", "+b"]);
    expect(shown("a\nb\n", "")).toEqual(["-a", "-b"]);
  });
  it("doesn't get stuck on something huge", () => {
    const { added, removed } = diffLines(many(5000), many(5000).replaceAll("line", "row"));
    expect([added, removed]).toEqual([5000, 5000]);
  });
});
