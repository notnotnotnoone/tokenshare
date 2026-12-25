// Shared shapes and settings for finding, testing and installing the lender's tools.
import type { Log } from "../log";

/** Lets other apps talk to Claude Code. It brings its own Claude Code, so it is kept up to date. */
export const CLAUDE_HELPER = "@agentclientprotocol/claude-agent-acp";
/** Known to work, for when the newest one doesn't. */
export const FALLBACK_HELPER_VERSION: HelperVersion = [0, 119, 2];
/** The command new Claude Code entries use, which the helper provides. */
export const CLAUDE_HELPER_COMMAND = "claude-agent-acp";
export const MIN_NODE_MAJOR = 22;
/** Marks a downloaded helper that has opened a session. Others are never used. */
export const READY_MARKER = "ready";
export const UPDATE_EVERY_MS = 24 * 60 * 60 * 1000;

export type HelperVersion = readonly [number, number, number];

/** A command ready to start. */
export interface Launch {
  program: string;
  args: string[];
}

export interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

export interface RunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** Runs one program to completion. Tests pass a fake so no npm or download ever runs. */
export type CommandRunner = (
  program: string,
  args: readonly string[],
  options: RunOptions,
) => Promise<RunResult>;

export interface ToolTimeouts {
  /** Long enough for a tool's first start after an install or a reboot. */
  checkMs: number;
  installMs: number;
  versionMs: number;
  deleteMs: number;
  exitMs: number;
  stderrMs: number;
  shellMs: number;
}

export const DEFAULT_TIMEOUTS: ToolTimeouts = {
  checkMs: 90_000,
  installMs: 900_000,
  versionMs: 10_000,
  deleteMs: 5_000,
  exitMs: 3_000,
  stderrMs: 2_000,
  shellMs: 5_000,
};

export interface ToolEnvOptions {
  /** Where the user's home folder is, for usual install places. */
  home?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  runner?: CommandRunner;
  log?: Log;
  timeouts?: Partial<ToolTimeouts>;
}

export interface ToolOptions extends ToolEnvOptions {
  /** TokenShare's data folder; the helper lives under tools/claude. */
  dataDir: string;
  /** Milliseconds, for exact tool-check timestamps. */
  now?: () => number;
}
