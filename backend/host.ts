// What the backend needs from whatever runs it: the desktop app, the command line or a test.
// Nothing in backend/ may import Electron.
import type { NoticeAbout, UpdateOffer } from "../src/types";

/** How to run one of the bundled scripts without a separate Node install. */
export interface Launcher {
  /** The program that runs a script: Node, or the app's own binary running as Node. */
  nodeExec: string;
  env: Record<string, string>;
  /** The connector T3 Code starts for a borrowed tool. */
  shimScript: string;
  /** The check run before each tool call of a friend's Claude. Without it, Claude isn't lent. */
  guardScript?: string;
  /** The `tokenshare` command. */
  cliScript: string;
}

export interface Updates {
  check(): Promise<UpdateOffer | null>;
  /** Installs and reopens TokenShare, or opens the download page where it can't. */
  install(): Promise<void>;
}

/** A desktop notification. Never has anything from a chat in it: others may see the screen. */
export interface Notice {
  title: string;
  body: string;
  /** What to open when it is clicked. */
  about: NoticeAbout;
}

export interface Host {
  launcher: Launcher;
  /** Null or absent where there is no desktop to show one on. */
  notify?: ((notice: Notice) => void) | null;
  /** Null or absent where the app can't start itself with the computer. */
  autostart?: { get(): boolean; set(on: boolean): void } | null;
  /** Null or absent in development and tests, which have nothing to replace. */
  updates?: Updates | null;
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
