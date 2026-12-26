// Bundles the Electron shell and the scripts it runs as Node into dist-app.
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import esbuild from "esbuild";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(root, "dist-app");

const entries = [
  { from: "electron/main.ts", to: "main.cjs" },
  { from: "electron/preload.ts", to: "preload.cjs" },
  { from: "backend/shim/main.ts", to: "shim.cjs" },
  { from: "backend/guard/main.ts", to: "guard.cjs" },
  { from: "backend/cli/main.ts", to: "cli.cjs" },
];

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

let built = 0;
for (const entry of entries) {
  const source = join(root, entry.from);
  if (!existsSync(source)) {
    console.log(`Skipping ${entry.from} (not written yet)`);
    continue;
  }
  await esbuild.build({
    entryPoints: [source],
    outfile: join(outDir, entry.to),
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    external: ["@number0/iroh", "electron", "electron-updater"],
    // jsonc-parser's UMD build hides its own requires from the bundler.
    mainFields: ["module", "main"],
    logLevel: "warning",
  });
  built++;
  console.log(`Built ${entry.from} -> dist-app/${entry.to}`);
}

console.log(`Built ${built} bundle${built === 1 ? "" : "s"} in dist-app/`);
