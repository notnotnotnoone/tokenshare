import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { copiesDir, lenderCopies } from "./lender";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
});

describe.runIf(process.platform === "win32")("closing a session on Windows", () => {
  it("stops what was left running in its copy, and nothing in a neighbouring one", { timeout: 60_000 }, async () => {
    const data = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "ts-close-")));
    cleanups.push(() => fs.rm(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

    // Like a dev server the tool started in the background: no longer its child, still in the copy.
    async function serverIn(folder: string) {
      await fs.mkdir(folder, { recursive: true });
      const script = join(folder, "server.js");
      await fs.writeFile(script, "process.stdout.write('up'); setInterval(() => {}, 1000);");
      const child = spawn(process.execPath, [script], { cwd: folder, stdio: ["ignore", "pipe", "ignore"] });
      const exited = new Promise((resolve) => child.once("exit", resolve));
      cleanups.push(() => (child.kill(), exited));
      await new Promise((resolve) => child.stdout.once("data", resolve));
      return child;
    }

    const copies = lenderCopies(data, "sess-1", { retryRemoveMs: [] });
    const folder = (await copies.open("sess-1", null))!;
    const ours = await serverIn(folder);
    const neighbours = await serverIn(join(copiesDir(data), "sess-1-2"));
    const lookalike = await serverIn(join(copiesDir(data), "sess-12"));

    await copies.close();

    await expect(fs.access(folder)).rejects.toThrow();
    expect(ours.exitCode ?? ours.signalCode).not.toBeNull();
    expect(neighbours.exitCode ?? neighbours.signalCode).toBeNull();
    expect(lookalike.exitCode ?? lookalike.signalCode).toBeNull();
  });
});
