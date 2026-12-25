// What the backend needs from whatever runs it: the desktop app, the command line or a test.
// Nothing in backend/ may import Electron.

/** How to run one of the bundled scripts without a separate Node install. */
export interface Launcher {
  /** The program that runs a script: Node, or the app's own binary running as Node. */
  nodeExec: string;
  env: Record<string, string>;
  /** The connector T3 Code starts for a borrowed tool. */
  shimScript: string;
  /** The `tokenshare` command. */
  cliScript: string;
}

export interface Host {
  launcher: Launcher;
  /** Null or absent where the app can't start itself with the computer. */
  autostart?: { get(): boolean; set(on: boolean): void } | null;
}

export interface Backend {
  /** Runs one of the UI's commands. Failures are Errors with a message a person can act on. */
  invoke(command: string, args?: Record<string, unknown>): Promise<unknown>;
  /** Whether closing the window should leave TokenShare running. */
  keepRunning(): boolean;
  shutdown(): Promise<void>;
}

export interface BackendOptions {
  host: Host;
  dataDir?: string;
  env?: NodeJS.ProcessEnv;
}
