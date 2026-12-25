import { describe, expect, it } from "vitest";
import { redact, redactJson, registerSecret } from "./redact";

const body = "x7Kq2mXr91Tb_-".repeat(20);

describe("redact", () => {
  it("hides codes and keys but not ordinary words", () => {
    expect(redact(`use TS-${body}, ok`)).toBe("use TS-[hidden], ok");
    expect(redact(`"a\\nSQ-${body}"`)).toBe('"a\\nSQ-[hidden]"');
    expect(redact(`key sk-ant-${"a1B2".repeat(8)}`)).toBe("key sk-[hidden]");
    const plain = "Codes start with TS- or SQ-. ts-sam-claude-code-1234567890 ask-the-friend-again é ok";
    expect(redact(plain)).toBe(plain);
  });

  it("hides the whole of a code that a chat wrapped onto more lines", () => {
    const out = redact(`TS-${body.slice(0, 60)}\n> ${body.slice(60, 120)}\n> ${body.slice(120)} thanks`);
    expect(out).toBe("TS-[hidden] thanks");
  });

  it("hides git credentials, tokens and login headers", () => {
    const out = redact(
      "fatal: 'https://me:ghp_abcdefgh12345678@github.com/a/b.git' HTTPS://u:p@host/r " +
        "Authorization: Bearer abc.def.ghi12345 github_pat_11ABCDEFG0123456789 ?access_token=qwertyuiop",
    );
    for (const leaked of ["ghp_abcdefgh", "u:p@", "abc.def", "11ABCDEFG", "qwertyuiop"]) expect(out).not.toContain(leaked);
    expect(out).toContain("github.com/a/b.git");
  });

  it("hides named and registered secrets", () => {
    const secret = "0123456789abcdef0123456789abcdef";
    expect(redact(`{"secret":"${secret}"}`)).toBe('{"secret":"[hidden]"}');
    registerSecret("feedfacefeedfacefeedface");
    expect(redactJson({ a: ["saw feedfacefeedfacefeedface"] })).toEqual({ a: ["saw [hidden]"] });
  });
});
