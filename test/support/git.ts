// A real local git remote and a borrower's clone, used by the e2e tests.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { GitHttpServer } from "./gitserver";

const execute = promisify(execFile);

export interface GitCapture {
  head: string;
  headOid: string;
  branches: string;
  indexHash: string;
  status: string;
}

export class E2eProject {
  readonly root: string;
  readonly remote: string;
  readonly dir: string;
  readonly gitHome: string;
  readonly env: NodeJS.ProcessEnv;
  #server: GitHttpServer | null = null;

  constructor(root: string) {
    this.root = resolve(root);
    this.remote = join(this.root, "remote.git");
    this.dir = join(this.root, "project");
    this.gitHome = join(this.root, "githome");
    this.env = {
      ...process.env,
      HOME: this.gitHome,
      USERPROFILE: this.gitHome,
      XDG_CONFIG_HOME: this.gitHome,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(this.gitHome, ".gitconfig"),
      GIT_TERMINAL_PROMPT: "0",
      NO_PROXY: "*",
      no_proxy: "*",
      LC_ALL: "C",
    };
  }

  static async create(root: string): Promise<E2eProject> {
    const project = new E2eProject(resolve(root));
    await fs.mkdir(project.gitHome, { recursive: true });
    await fs.writeFile(join(project.gitHome, ".gitconfig"), "");
    await project.run(project.root, ["init", "--bare", "--quiet", "--initial-branch=main", "--", project.remote]);
    await project.bare(["config", "http.receivepack", "true"]);
    await project.bare(["config", "http.uploadpack", "true"]);
    const server = await GitHttpServer.start(project.root);
    project.#server = server;
    await project.run(project.root, ["clone", "--quiet", "--", project.remote, project.dir]);
    await project.repo(["remote", "set-url", "origin", server.urlFor("remote.git")]);
    await project.repo(["checkout", "-q", "-B", "main"]);
    await project.repo(["config", "core.autocrlf", "false"]);
    await project.repo(["config", "user.name", "Test Borrower"]);
    await project.repo(["config", "user.email", "borrower@test.local"]);
    await project.repo(["config", "commit.gpgSign", "false"]);
    await project.repo(["config", "push.gpgSign", "false"]);
    await project.write("app.txt", "line one\nline two\n");
    await project.write("staged.txt", "staged base\n");
    await project.commit({
      "app.txt": "line one\nline two\n",
      "staged.txt": "staged base\n",
      ".gitignore": "*.log\n",
    }, "initial");
    await project.repo(["push", "--quiet", "-u", "origin", "main"]);
    return project;
  }

  async close(): Promise<void> {
    await this.#server?.close();
    this.#server = null;
  }

  async run(cwd: string, args: string[]): Promise<string> {
    const result = await execute("git", args, { cwd, env: this.env, maxBuffer: 32 * 1024 * 1024 });
    return result.stdout.replace(/\r?\n$/, "");
  }

  repo(args: string[]): Promise<string> {
    return this.run(this.dir, args);
  }

  bare(args: string[]): Promise<string> {
    return this.run(this.root, ["--git-dir", this.remote, ...args]);
  }

  async gitState(): Promise<GitCapture> {
    const [head, headOid, branches, status, index] = await Promise.all([
      this.repo(["symbolic-ref", "HEAD"]),
      this.repo(["rev-parse", "HEAD"]),
      this.repo(["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads"]),
      this.repo(["status", "--porcelain"]),
      fs.readFile(join(this.dir, ".git", "index")),
    ]);
    return {
      head,
      headOid,
      branches,
      status,
      indexHash: createHash("sha256").update(index).digest("hex"),
    };
  }

  async remoteShadowRefs(): Promise<string[]> {
    const out = await this.bare(["for-each-ref", "--format=%(refname) %(objectname)", "refs/tokenshare"]);
    return out.split(/\r?\n/).filter(Boolean);
  }

  async localShadowRefs(): Promise<string[]> {
    const out = await this.repo(["for-each-ref", "--format=%(refname)", "refs/tokenshare", "refs/tokenshare-incoming"]);
    return out
      .split(/\r?\n/)
      .filter((ref) => ref.startsWith("refs/tokenshare/") || ref.startsWith("refs/tokenshare-incoming/"));
  }

  async write(name: string, text: string | Uint8Array): Promise<void> {
    const path = join(this.dir, name);
    await fs.mkdir(dirname(path), { recursive: true });
    await fs.writeFile(path, text);
  }

  async read(name: string): Promise<string> {
    return fs.readFile(join(this.dir, name), "utf8");
  }

  async exists(name: string): Promise<boolean> {
    return fs.access(join(this.dir, name)).then(
      () => true,
      () => false,
    );
  }

  async remove(name: string): Promise<void> {
    await fs.rm(join(this.dir, name), { force: true });
  }

  async commit(files: Record<string, string>, message: string): Promise<string> {
    for (const [name, text] of Object.entries(files)) await this.write(name, text);
    await this.repo(["add", "-A"]);
    await this.repo(["-c", "user.name=Test Borrower", "-c", "user.email=borrower@test.local", "commit", "--quiet", "-m", message]);
    return this.repo(["rev-parse", "HEAD"]);
  }

  async push(): Promise<void> {
    await this.repo(["push", "--quiet", "origin", "main"]);
  }
}
