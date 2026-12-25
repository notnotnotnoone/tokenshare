// Entry point bundled to dist-app/cli.cjs. Runs with Node semantics.
import { runCli } from "./cli";

void runCli(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  },
);
