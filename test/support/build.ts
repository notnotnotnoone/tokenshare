// Bundles the test driver with esbuild so each copy runs in its own Node process.
import { build } from "esbuild";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

let bundle: Promise<{ file: string; dir: string }> | null = null;

export function driverBundle(): Promise<{ file: string; dir: string }> {
  bundle ??= (async () => {
    const dir = await fs.mkdtemp(join(tmpdir(), "tokenshare-e2e-driver-"));
    const file = join(dir, "driver.cjs");
    await build({
      entryPoints: [join(repoRoot, "test", "support", "driver.ts")],
      outfile: file,
      bundle: true,
      platform: "node",
      format: "cjs",
      target: "node22",
      // Prefer the ESM builds of packages whose UMD wrapper hides a parameterized require from esbuild.
      mainFields: ["module", "main"],
      // The N-API module resolves its native binary from node_modules at runtime.
      external: ["@number0/iroh"],
      logLevel: "silent",
    });
    return { file, dir };
  })();
  return bundle;
}

export async function removeDriverBundle(): Promise<void> {
  const current = bundle;
  bundle = null;
  if (!current) return;
  const { dir } = await current.catch(() => ({ dir: "" }));
  if (dir) await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
