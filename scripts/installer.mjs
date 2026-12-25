// Builds the installer: `npm run installer`. The result needs neither Rust nor this repository.
import { execSync } from "node:child_process";
import { copyFileSync, mkdirSync } from "node:fs";

const run = (command) => execSync(command, { stdio: "inherit" });
const windows = process.platform === "win32";
const target = /^host: (\S+)$/m.exec(execSync("rustc -vV").toString())[1];
const exe = windows ? ".exe" : "";

// Tauri puts the connector and the command next to the app, where the app looks for them.
run("cargo build --release -p tokenshare-shim -p tokenshare-cli");
mkdirSync("src-tauri/binaries", { recursive: true });
for (const name of ["tokenshare-shim", "tokenshare"]) {
  copyFileSync(`target/release/${name}${exe}`, `src-tauri/binaries/${name}-${target}${exe}`);
}

run(`npm run tauri -- build --config src-tauri/tauri.installer.conf.json${windows ? " --bundles nsis" : ""}`);
