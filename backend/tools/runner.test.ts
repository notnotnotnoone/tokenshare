import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { defaultRunner } from "./runner";

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// npm and most tools are batch files there, which start the real program themselves.
it.skipIf(process.platform !== "win32")("also stops what a batch file started when it takes too long", async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), "ts-runner-"));
  const pidFile = join(dir, "pid");
  let pid = 0;
  try {
    await fs.writeFile(join(dir, "slow.cjs"), 'require("fs").writeFileSync(process.argv[2], String(process.pid)); setTimeout(() => {}, 120000);');
    await fs.writeFile(join(dir, "slow.cmd"), `@"${process.execPath}" "%~dp0slow.cjs" %1\r\n`);
    const result = await defaultRunner(join(dir, "slow.cmd"), [pidFile], { timeoutMs: 8000, env: process.env });
    expect(result.timedOut).toBe(true);
    pid = Number(await fs.readFile(pidFile, "utf8"));
    await expect.poll(() => isAlive(pid), { timeout: 20_000 }).toBe(false);
  } finally {
    if (pid && isAlive(pid)) process.kill(pid);
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}, 60_000);
