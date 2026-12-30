import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { safePath } from "./apply";
import { PackInbox } from "./pack";
import { alternateUrl, checkRemoteUrl, isOid, isSessionId, shadowRefName, withoutCredentials } from "./remote";
import { insideCopy } from "./lender";

describe("remote addresses", () => {
  it("never carry a password or token to a friend, however they are written", () => {
    const cases: [string, string][] = [
      ["https://me:ghp_x@github.com/a/b.git", "https://github.com/a/b.git"],
      ["HTTPS://me:ghp_x@github.com/a/b.git", "https://github.com/a/b.git"],
      ["https://ghp_x@github.com/a/b.git", "https://github.com/a/b.git"],
      ["http://me:p@ss@host.example/a.git", "http://host.example/a.git"],
      ["https://host.example/a.git?access_token=abc#x", "https://host.example/a.git"],
      ["ssh://me:pass@host.example:22/a.git", "ssh://me@host.example:22/a.git"],
      ["SSH://git@host.example/a.git", "ssh://git@host.example/a.git"],
      ["ssh://me:pass@host.example/a.git?access_token=abc#frag", "ssh://me@host.example/a.git"],
      ["https://github.com/a/b@c.git", "https://github.com/a/b@c.git"],
      ["git@github.com:a/b.git", "git@github.com:a/b.git"],
    ];
    for (const [from, to] of cases) expect(withoutCredentials(from), from).toBe(to);
  });

  it("are https or ssh addresses of another computer and nothing else", () => {
    for (const good of [
      "https://github.com/a/b.git",
      "http://git.lan:3000/a/b",
      "ssh://git@host.example:2222/a/b.git",
      "git@github.com:a/b.git",
      "github-work:org/repo.git",
      "https://[2001:db8::1]/a.git",
      "https://192.168.1.20/a.git",
      "HTTPS://github.com/a/b.git",
    ]) {
      expect(checkRemoteUrl(good), good).toBe(good);
    }
    for (const bad of [
      "",
      "--upload-pack=calc",
      "-oProxyCommand=calc",
      "ext::sh -c calc",
      "fd::7",
      "file:///C:/Users/lee/private",
      "git://host.example/a.git",
      "C:\\Users\\lee\\private",
      "C:/Users/lee/private",
      "\\\\attacker\\share\\repo",
      "//attacker/share/repo",
      "/home/lee/private",
      "../private",
      "ssh://-oProxyCommand=calc/a",
      "-x@host.example:a",
      "host.example:-oProxyCommand",
      "me:secret@host.example:a/b",
      "http://127.0.0.1:4242/a.git",
      "http://2130706433/a.git",
      "http://localhost/a.git",
      "http://169.254.169.254/latest",
      "http://[::1]/a.git",
      "http://[::ffff:127.0.0.1]/a.git",
      "https://host.example/a\nb",
      " https://host.example/a",
      "https://host.example\\@evil/a",
      `https://host.example/${"a".repeat(2100)}`,
    ]) {
      expect(() => checkRemoteUrl(bad), bad).toThrow("invalid git remote");
    }
  });

  it("can be tried over the other protocol on the big hosts only", () => {
    expect(alternateUrl("https://github.com/a/b.git")).toBe("git@github.com:a/b.git");
    expect(alternateUrl("git@gitlab.com:a/b.git")).toBe("https://gitlab.com/a/b.git");
    expect(alternateUrl("ssh://git@github.com:22/a/b.git")).toBe("https://github.com/a/b.git");
    expect(alternateUrl("HTTPS://gitlab.com/a/b.git")).toBe("git@gitlab.com:a/b.git");
    expect(alternateUrl("https://git.lan/a/b")).toBeNull();
    expect(alternateUrl("git@evil.example:a/b")).toBeNull();
  });
});

describe("names from the other computer", () => {
  it("cannot be paths, options or Windows device names", () => {
    expect(isSessionId("sess-ab_12")).toBe(true);
    for (const bad of ["", "../../home", "a/b", "HEAD:refs/heads/main", "NUL", "com1", "x".repeat(65)]) {
      expect(isSessionId(bad), bad).toBe(false);
      expect(() => shadowRefName(bad)).toThrow("invalid session id");
    }
    expect(isOid("a".repeat(40))).toBe(true);
    for (const bad of ["--exec=calc", "HEAD", "A".repeat(40), "a".repeat(41)]) expect(isOid(bad), bad).toBe(false);
  });

  it("keep a session inside the project copy", () => {
    expect(insideCopy("copy", null)).toBe("copy");
    expect(insideCopy("copy", "")).toBe("copy");
    expect(insideCopy("copy", "apps/web")).toMatch(/copy[\\/]apps[\\/]web$/);
    for (const bad of ["../other", "/etc", "a/../../b", "C:\\Users", "a\\b", ".git/hooks"]) {
      expect(insideCopy("copy", bad), bad).toBeNull();
    }
  });

  it("cannot write into a git folder by any of its spellings", () => {
    for (const bad of [".git/config", "a/.GIT/x", ".git./x", "a/git~1/x", ".g\u200cit/x", "a//b", "a/../b", "/a"]) {
      expect(safePath(bad), JSON.stringify(bad)).toBe(false);
    }
    for (const good of [".gitignore", "a/.github/workflows/x.yml", "café file (1).txt"]) {
      expect(safePath(good), good).toBe(true);
    }
    expect(safePath("nul.txt")).toBe(process.platform !== "win32");
    expect(safePath("a:stream")).toBe(process.platform !== "win32");
  });
});

describe("PackInbox", () => {
  it("rejects non-positive or non-integer total sizes before allocating a folder", async () => {
    let allocated = 0;
    const inbox = new PackInbox(async () => {
      allocated++;
      return await fs.mkdtemp(join(tmpdir(), "ts-pack-test-"));
    });
    for (const bad of [0, -1, Number.NaN, 1.5, Number.POSITIVE_INFINITY]) {
      await expect(inbox.add(bad, Buffer.from("abc"))).rejects.toThrow();
    }
    expect(allocated).toBe(0);
  });

  it("drops the partial pack folder if writing a chunk fails", async () => {
    const dir = await fs.mkdtemp(join(tmpdir(), "ts-pack-err-"));
    try {
      const inbox = new PackInbox(async () => dir);
      await inbox.add(10, Buffer.from("1234"));
      const spy = vi.spyOn(fs, "appendFile").mockRejectedValueOnce(Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }));
      try {
        await expect(inbox.add(10, Buffer.from("5678"))).rejects.toThrow("ENOSPC");
      } finally {
        spy.mockRestore();
      }
      await expect(fs.access(dir)).rejects.toThrow();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
