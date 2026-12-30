import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { outsidePath, refusal, withoutOutsideMentions } from "./check";

const looked = vi.hoisted(() => [] as string[]);
vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  const native = (path: string) => (looked.push(path), real.realpathSync.native(path));
  return { ...real, realpathSync: Object.assign((path: string) => real.realpathSync(path), { native }) };
});

const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ts-guard-")));
const root = join(base, "copy");
const temp = join(base, "box");
const home = join(base, "home");
mkdirSync(join(root, "src", "deep"), { recursive: true });
mkdirSync(temp);
mkdirSync(home);
writeFileSync(join(home, "secret.txt"), "secret");
symlinkSync(home, join(root, "link"), "junction");
afterAll(() => rmSync(base, { recursive: true, force: true }));

const windows = process.platform === "win32";
const bash = (command: string, cwd = root) => outsidePath(command, { cwd, roots: [root, temp], home });
const use = (tool: string, input: Record<string, unknown>) => refusal({ tool, input, cwd: root, roots: [root, temp], home });
const gitBash = (path: string) => path.replace(/\\/g, "/").replace(/^([A-Za-z]):/, (_, drive: string) => `/${drive.toLowerCase()}`);

describe("file tools", () => {
  it("may use the copy and the session's own temporary folder", () => {
    expect(use("Read", { file_path: join(root, "src", "a.ts") })).toBeNull();
    expect(use("Write", { file_path: "new/folder/a.ts" })).toBeNull();
    expect(use("Edit", { file_path: gitBash(join(root, "a.ts")) })).toBeNull();
    expect(use("Read", { file_path: join(temp, "out.txt") })).toBeNull();
    expect(use("Glob", { pattern: "**/*.{ts,tsx}" })).toBeNull();
    expect(use("Grep", { pattern: "C:\\\\|~/", path: "src" })).toBeNull();
  });

  it("can't use anything else, however it is spelled", () => {
    expect(use("Read", { file_path: join(home, "secret.txt") })).toContain("open that project in T3 Code");
    for (const path of ["../home/secret.txt", "~/secret.txt", `${root}-other/a`, "src/../../home/secret.txt", "link/secret.txt", "link/new.txt"]) {
      expect(use("Read", { file_path: path }), path).not.toBeNull();
      expect(use("Write", { file_path: path }), path).not.toBeNull();
    }
    expect(use("NotebookEdit", { notebook_path: "../a.ipynb" })).not.toBeNull();
    expect(use("Grep", { pattern: "x", path: home })).not.toBeNull();
    for (const pattern of ["../**", "src/*/../../../home/*", `${home}/*`, "link/*", "{..,src}/*", "*\n/../home/*"]) expect(use("Glob", { pattern }), pattern).not.toBeNull();
    expect(use("Glob", { path: "src", pattern: "../../home/*" })).not.toBeNull();
  });

  it.runIf(windows)("never looks for a network folder, which would already sign in there", () => {
    const call = { cwd: root, roots: [root, temp], home, windows: true };
    looked.length = 0;
    for (const path of ["\\\\host\\share\\x", "//host/share/x", "\\\\?\\UNC\\host\\share"]) {
      for (const [tool, input] of [["Read", { file_path: path }], ["Glob", { pattern: `${path}/*` }], ["Grep", { pattern: "x", path }], ["Bash", { command: `cd "${path}"` }]] as const)
        expect(refusal({ ...call, tool, input }), `${tool} ${path}`).not.toBeNull();
    }
    expect(looked.filter((path) => /host/.test(path))).toEqual([]);
  });

  it("refuses tools and values it doesn't know", () => {
    expect(use("PowerShell", { command: "ls" })).toContain("isn't available");
    expect(use("mcp__gmail__send_message", {})).toContain("isn't available");
    expect(use("Read", { file_path: 4 })).not.toBeNull();
    expect(use("Bash", {})).not.toBeNull();
    expect(use("Agent", { prompt: "look in ~/x" })).toBeNull();
    expect(use("Agent", { prompt: "look at @../home/secret.txt" })).not.toBeNull();
  });
});

describe("files named with @", () => {
  const mention = (text: string) => withoutOutsideMentions(text, root, { home });
  it("stay attached inside the project, and mean nothing special elsewhere", () => {
    writeFileSync(join(root, "a.txt"), "a");
    for (const text of ["see @a.txt, @src/deep and @gone.txt", `@"${root}/a.txt"`, "mail me@example.com", "import x from '@/lib/none'", "@types/node", "@media (x)"])
      expect(mention(text), text).toBe(text);
  });

  it("are not attached from outside it", () => {
    writeFileSync(join(home, "two words.txt"), "secret");
    for (const name of ["../home/secret.txt", "~/secret.txt", "../home/secret.txt,", "../home/secret.txt#L1-4", "link/secret.txt", '"../home/two words.txt"', `${home}/secret.txt`, gitBash(`${home}/secret.txt`), "a.txt/../../home/secret.txt", "..", "\\\\server\\share"])
      expect(mention(`read @${name} now`), name).toBe(`read (at) ${name} now`);
  });
});

describe("commands", () => {
  it("lets ordinary work through", () => {
    for (const command of [
      "npm test && cat src/a.ts",
      "cd src/deep && cat ../../a.txt",
      "(cd src && npm run build) 2>&1 | tail -5",
      "git diff HEAD~3..HEAD -- src",
      "git log main..feature",
      "curl -s http://localhost:3000/api/users | head",
      "curl -H 'Accept: a/b' https://example.com/home/a?x=1",
      "sed -i 's/foo/bar/g; s|/api/old|/api/new|' src/a.ts",
      "rg -n 'app.get(\"/api/users\"' src",
      "echo $PATH; for f in $FILES; do echo \"$f\"; done",
      "node -e \"console.log(1 / 2, 'x')\" > /dev/null",
      "/usr/bin/env node x.js",
      "cat > a.ts <<'EOF'\nimport x from '../../../y';\n// comment\nEOF\nnpm test",
      "awk '{print $1}' a.txt // b",
      `cat "${root}/a.txt"`,
      `ls ${gitBash(root)}`,
      `cd "${root}" && ls`,
    ]) {
      expect(bash(command), command).toBeNull();
    }
  });

  it("understands a copy whose path has spaces", () => {
    const spaced = join(base, "Ana Lee", "copy");
    mkdirSync(spaced, { recursive: true });
    const at = (command: string) => outsidePath(command, { cwd: spaced, roots: [spaced], home });
    const path = gitBash(spaced);
    expect(at(`cat "${path}/a.txt" && ls '${path}'`)).toBeNull();
    expect(at(`cat ${path.replace(/ /g, "\\ ")}/a.txt`)).toBeNull();
    expect(at(`cd "${path}" && ls`)).toBeNull();
    expect(at(`cat "${path}/../a.txt"`)).not.toBeNull();
    expect(at(`cat "${gitBash(home)}/a b.txt"`)).not.toBeNull();
  });

  it("stops commands that name somewhere else", () => {
    for (const command of [
      "cat ~/secret.txt",
      "ls ~",
      "cd",
      "cd && ls",
      "cd ~ && ls",
      "cd .. && ls",
      "ls ..",
      "cat ../home/secret.txt",
      "cd src && cat ../../home/secret.txt",
      "cat src/../../home/secret.txt",
      "cp a.txt $HOME/a.txt",
      'cat "${HOME}/secret.txt"',
      'cat "$USERPROFILE/secret.txt"',
      "ls $APPDATA",
      "powershell -c 'ls $env:USERPROFILE'",
      "cmd //c 'dir %USERPROFILE%'",
      "git clone https://example.com/x.git ~/work",
      "git -C /home/x status",
      "find / -name '*.key'",
      "tar --directory=/etc -c .",
      "cat /etc/passwd",
      "ls -la /",
      "cat /usr/../etc/passwd",
      "cat <<EOF > ~/x\nhi\nEOF",
      `cat ${gitBash(home)}/secret.txt`,
      `cat '${home}/secret.txt'`,
    ]) {
      expect(bash(command), command).not.toBeNull();
    }
  });

  it.runIf(windows)("knows Windows drives and network folders", () => {
    for (const command of ["ls C:/", "ls C:\\\\Users", "cd /c/projects/other", "ls /c", "dir D:", "cat '\\\\server\\share\\a'", "node -e \"fs.readFileSync('C:/Users/x')\""]) {
      expect(bash(command), command).not.toBeNull();
    }
    expect(bash('"C:/Program Files/nodejs/node.exe" a.js')).toBeNull();
    expect(bash('cat "C:/Program Files/../Users/x"')).not.toBeNull();
  });
});
