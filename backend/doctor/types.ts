// Shapes for the checks every surface shares: the window, the `tokenshare` command and agent prompts.
import type { PersistedState } from "../types";
import type { CommandRunner, ToolTimeouts } from "../tools/types";

export type Goal = "borrow" | "share" | "both";

/** What one check found. `friend` means nothing on this computer can fix it. */
export type Status = "ok" | "warn" | "fail" | "friend" | "unknown";

/** A suggestion. Whoever reads it may find a better way. */
export interface Fix {
  what: string;
  command: string | null;
  /** Installs, downloads and changes to how the computer starts need the user's yes. */
  askFirst: boolean;
}

export interface Check {
  id: string;
  title: string;
  status: Status;
  neededTo: Goal;
  detail: string;
  /** Raw facts behind the status. */
  evidence: unknown;
  fix: Fix | null;
  messageForFriend: string | null;
}

export interface Ready {
  borrow: boolean;
  share: boolean;
}

export interface Paths {
  /** The `tokenshare` command itself. */
  cli: string;
  app: string;
  /** What T3 Code starts for a borrowed tool. */
  connector: string;
  data: string;
  log: string;
  t3Settings: string | null;
}

export interface Report {
  /** Nothing that `goal` needs is failing. */
  ok: boolean;
  goal: Goal;
  ready: Ready;
  version: string;
  os: string;
  checkedAt: string;
  paths: Paths;
  checks: Check[];
}

/** Saved state read from disk, without changing anything. */
export type StateResult = { ok: true; state: PersistedState } | { ok: false; error: string };

export interface ToolRunOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  platform?: NodeJS.Platform;
  runner?: CommandRunner;
  timeouts?: Partial<ToolTimeouts>;
  now?: () => number;
}

/** What to look at. */
export interface Exam {
  dataDir: string;
  /** The folder with the app, the connector and the command in it. */
  programs: string;
  /** The app's live state, or what is saved. */
  state: StateResult;
  goal: Goal;
  /** Look at one borrowed tool only. */
  grant?: string | null;
  /** Contact friends and ask programs for their versions, which is too slow to repeat. */
  deep: boolean;
  startWithComputer?: boolean | null;
  /** Overrides the saved port, for `--port` and `--daemon-url`. */
  port?: number | null;
  /** This computer's own peer id, when the caller already knows it. */
  me?: string | null;
  /** Why the app couldn't use its port, when it knows. */
  portProblem?: string | null;
  /** Milliseconds, for exact timestamps. */
  now?: number;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  home?: string;
  runner?: CommandRunner;
  timeouts?: Partial<ToolTimeouts>;
  appPath?: string;
  connectorPath?: string;
  cliPath?: string;
}
