import { describe, expect, it } from "vitest";
import { blocksOf, spansOf } from "./text";

describe("text from a chat", () => {
  it("knows headings, lists, code and bold", () => {
    expect(blocksOf("# Done\nAll **good** in `a.ts`.\n\n- one\n- two\n\n```ts\nlet a = 1;\n```")).toMatchObject([
      { kind: "heading", spans: [{ text: "Done" }] },
      { kind: "text", spans: [{ text: "All " }, { kind: "bold", text: "good" }, { text: " in " }, { kind: "code", text: "a.ts" }, { text: "." }] },
      { kind: "list", items: [{ mark: "•" }, { mark: "•" }] },
      { kind: "code", text: "let a = 1;" },
    ]);
  });
  it("shows where a link goes instead of hiding it", () => {
    expect(spansOf("[your bank](https://evil.example/x)")).toEqual([{ kind: "text", text: "your bank (https://evil.example/x)" }]);
  });
  it("shows code that is still being written", () => {
    expect(blocksOf("```\nhalf")).toEqual([{ kind: "code", text: "half" }]);
  });
  it("leaves HTML as the text it is", () => {
    expect(blocksOf("<img src=x onerror=alert(1)>")).toEqual([{ kind: "text", spans: [{ kind: "text", text: "<img src=x onerror=alert(1)>" }] }]);
  });
});
