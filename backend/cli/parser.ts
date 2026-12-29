// Parses the `tokenshare` command line and prints its help.
import { VERSION } from "../doctor/version";
import type { Goal } from "../doctor/types";

export type Switch = "on" | "off";

export type Command =
  | { kind: "guide" }
  | { kind: "doctor"; goal: Goal; json: boolean; grant: string | null; test: boolean }
  | {
      kind: "setup";
      goal: Goal;
      json: boolean;
      installClaudeAddon: boolean;
      keepRunning: Switch | null;
      startWithComputer: Switch | null;
    }
  | { kind: "repair-t3"; grant: string | null; json: boolean }
  | { kind: "help"; text: string }
  | { kind: "version"; text: string };

export interface Parsed {
  command: Command;
  dataDir: string | null;
  port: number | null;
}

export const HELP = `Check, set up and repair TokenShare on this computer

Usage: tokenshare [--data-dir <DIR>] [--port <PORT>] <COMMAND>

Commands:
  doctor      Check everything and say what is wrong. Exits with 1 when something is.
  setup       Test your tools and correct T3 Code. Downloads and background changes only happen when asked for.
  repair-t3   Add or correct TokenShare's own entries in T3 Code's settings, after a backup.
  guide       Print how TokenShare works and how to set it up, written for agents.
  help        Print this help.

Options:
  --data-dir <DIR>      Use this TokenShare data folder instead of ~/.tokenshare.
  --port <PORT>         Use this local daemon port instead of the saved one.
  --daemon-url <URL>    Same as --port, written as http://127.0.0.1:<port>.
  -h, --help            Print help
  -V, --version         Print version

Run "tokenshare <COMMAND> --help" for a command's options.
`;

const COMMAND_HELP: Record<string, string> = {
  doctor: `Check everything and say what is wrong. Exits with 1 when something is.

Usage: tokenshare doctor [OPTIONS]

Options:
      --goal <GOAL>   borrow, share or both [default: both]
      --grant <ID>    One borrowed tool, by the id in its error message.
      --test          Also open a real session: on your own tools, or on the borrowed tool given with --grant.
                      Sends no prompt, so it uses none of anyone's plan.
      --json          Print the report as JSON.
  -h, --help          Print help
`,
  setup: `Test your tools and correct T3 Code. Downloads and background changes only happen when asked for.

Usage: tokenshare setup [OPTIONS]

Options:
      --goal <GOAL>              borrow, share or both [default: both]
      --install-claude-addon     Download the Claude Code add-on (380 MB) into TokenShare's own folder.
      --keep-running <on|off>    Keep running in the tray when the window closes.
      --start-with-computer <on|off>  Start TokenShare with the computer.
      --json                     Print the report as JSON.
  -h, --help                     Print help
`,
  "repair-t3": `Add or correct TokenShare's own entries in T3 Code's settings, after a backup.

Usage: tokenshare repair-t3 [OPTIONS]

Options:
      --grant <ID>   Only this borrowed tool.
      --json         Print what changed as JSON.
  -h, --help         Print help
`,
  guide: `Print how TokenShare works and how to set it up, written for agents.

Usage: tokenshare guide
`,
};

class UsageError extends Error {}

function valueAfter(argv: readonly string[], index: number, flag: string): [string, number] {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) throw new UsageError(`error: a value is required for '${flag}'`);
  return [value, index + 1];
}

function parseGoal(value: string): Goal {
  if (value === "borrow" || value === "share" || value === "both") return value;
  throw new UsageError(`error: invalid value '${value}' for '--goal <GOAL>' (expected borrow, share or both)`);
}

function parseSwitch(value: string, flag: string): Switch {
  if (value === "on" || value === "off") return value;
  throw new UsageError(`error: invalid value '${value}' for '${flag}' (expected on or off)`);
}

function parsePort(value: string, flag: string): number {
  if (!/^\d{1,5}$/.test(value)) throw new UsageError(`error: invalid value '${value}' for '${flag}'`);
  const port = Number(value);
  if (port < 1 || port > 65535) throw new UsageError(`error: invalid value '${value}' for '${flag}'`);
  return port;
}

function portFromUrl(value: string): number {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new UsageError(`error: invalid value '${value}' for '--daemon-url <URL>'`);
  }
  if (url.protocol !== "http:" || (url.hostname !== "127.0.0.1" && url.hostname !== "localhost")) {
    throw new UsageError(`error: --daemon-url must be an http://127.0.0.1:<port> address`);
  }
  if (!url.port) {
    if (/:80(\/|$)/.test(value)) return 80;
    throw new UsageError(`error: --daemon-url needs a port`);
  }
  return parsePort(url.port, "--daemon-url <URL>");
}

export function parseCli(argv: readonly string[]): Parsed {
  let subcommand: string | null = null;
  let goal: Goal = "both";
  let json = false;
  let grant: string | null = null;
  let test = false;
  let installClaudeAddon = false;
  let keepRunning: Switch | null = null;
  let startWithComputer: Switch | null = null;
  let dataDir: string | null = null;
  let port: number | null = null;
  let daemonUrlPort: number | null = null;
  let wantsHelp = false;
  let wantsVersion = false;
  const seen = new Set<string>();

  const only = (flag: string, ...commands: string[]) => {
    if (subcommand !== null && !commands.includes(subcommand)) {
      throw new UsageError(`error: unexpected argument '${flag}' found`);
    }
    seen.add(flag);
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      wantsHelp = true;
    } else if (arg === "--version" || arg === "-V") {
      wantsVersion = true;
    } else if (arg === "--json") {
      only("--json", "doctor", "setup", "repair-t3");
      json = true;
    } else if (arg === "--test") {
      only("--test", "doctor");
      test = true;
    } else if (arg === "--install-claude-addon") {
      only("--install-claude-addon", "setup");
      installClaudeAddon = true;
    } else if (arg === "--grant") {
      only("--grant", "doctor", "repair-t3");
      let value: string;
      [value, i] = valueAfter(argv, i, "--grant");
      if (!value || value.length > 128) throw new UsageError("error: invalid value for '--grant <ID>'");
      grant = value;
    } else if (arg === "--goal") {
      only("--goal", "doctor", "setup");
      let value: string;
      [value, i] = valueAfter(argv, i, "--goal");
      goal = parseGoal(value);
    } else if (arg === "--keep-running") {
      only("--keep-running", "setup");
      let value: string;
      [value, i] = valueAfter(argv, i, "--keep-running");
      keepRunning = parseSwitch(value, "--keep-running <on|off>");
    } else if (arg === "--start-with-computer") {
      only("--start-with-computer", "setup");
      let value: string;
      [value, i] = valueAfter(argv, i, "--start-with-computer");
      startWithComputer = parseSwitch(value, "--start-with-computer <on|off>");
    } else if (arg === "--data-dir") {
      let value: string;
      [value, i] = valueAfter(argv, i, "--data-dir");
      if (!value.trim()) throw new UsageError("error: invalid value for '--data-dir <PATH>'");
      dataDir = value;
    } else if (arg === "--port") {
      let value: string;
      [value, i] = valueAfter(argv, i, "--port");
      port = parsePort(value, "--port <PORT>");
    } else if (arg === "--daemon-url") {
      let value: string;
      [value, i] = valueAfter(argv, i, "--daemon-url");
      daemonUrlPort = portFromUrl(value);
    } else if (arg.startsWith("-")) {
      throw new UsageError(`error: unexpected argument '${arg}' found`);
    } else if (arg === "help" && subcommand === null) {
      wantsHelp = true;
    } else if (subcommand === null) {
      if (!["doctor", "setup", "repair-t3", "guide"].includes(arg)) {
        throw new UsageError(`error: unrecognized subcommand '${arg}'`);
      }
      subcommand = arg;
    } else {
      throw new UsageError(`error: unexpected argument '${arg}' found`);
    }
  }

  if (wantsHelp) {
    return {
      command: { kind: "help", text: subcommand ? (COMMAND_HELP[subcommand] ?? HELP) : HELP },
      dataDir,
      port,
    };
  }
  if (wantsVersion) {
    return { command: { kind: "version", text: `tokenshare ${VERSION}\n` }, dataDir, port };
  }
  if (subcommand === null) {
    throw new UsageError(`error: a subcommand is required\n\n${HELP}`);
  }
  if (subcommand === "guide") {
    if (seen.size > 0) throw new UsageError(`error: unexpected argument '${[...seen][0]}' found`);
    return { command: { kind: "guide" }, dataDir, port };
  }
  const globalFlags = new Set(["--data-dir", "--port", "--daemon-url"]);
  for (const flag of seen) {
    if (globalFlags.has(flag)) continue;
    const accepted =
      subcommand === "doctor"
        ? ["--json", "--test", "--grant", "--goal"].includes(flag)
        : subcommand === "setup"
          ? ["--json", "--install-claude-addon", "--keep-running", "--start-with-computer", "--goal"].includes(flag)
          : ["--json", "--grant"].includes(flag);
    if (!accepted) throw new UsageError(`error: unexpected argument '${flag}' found`);
  }
  if (port !== null && daemonUrlPort !== null) {
    throw new UsageError("error: use either --port or --daemon-url, not both");
  }
  port = port ?? daemonUrlPort;
  if (subcommand === "doctor") {
    return { command: { kind: "doctor", goal, json, grant, test }, dataDir, port };
  }
  if (subcommand === "setup") {
    return {
      command: { kind: "setup", goal, json, installClaudeAddon, keepRunning, startWithComputer },
      dataDir,
      port,
    };
  }
  if (goal !== "both" || test || installClaudeAddon || keepRunning !== null || startWithComputer !== null) {
    throw new UsageError("error: unexpected argument found");
  }
  return { command: { kind: "repair-t3", grant, json }, dataDir, port };
}
