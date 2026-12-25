// Works out how to start a lender's tool, and whether it is on this computer at all.
import type { LocalProvider } from "../types";
import { findProgram, runnableLaunch } from "./find";
import { installedHelper } from "./helper";
import { CLAUDE_HELPER_COMMAND, type Launch, type ToolOptions } from "./types";

export function usesClaudeHelper(provider: Pick<LocalProvider, "kind" | "commandPath">): boolean {
  return provider.kind === "claudeCode" && provider.commandPath === CLAUDE_HELPER_COMMAND;
}

/** Works out how to start a tool, or null if it isn't on this computer. */
export function findTool(provider: LocalProvider, options: ToolOptions): Launch | null {
  const ownArgs = [...provider.commandArgs];
  if (usesClaudeHelper(provider)) {
    const script = installedHelper(options.dataDir);
    const node = findProgram("node", options);
    if (script && node) return { program: node, args: [script, ...ownArgs] };
  }
  const found = findProgram(provider.commandPath, options);
  if (!found) return null;
  return runnableLaunch(found, ownArgs, options);
}

/** Whether the Claude helper still has to be downloaded. */
export function needsHelper(provider: LocalProvider, options: ToolOptions): boolean {
  return usesClaudeHelper(provider) && findTool(provider, options) === null;
}

/** Whether the app behind a tool is here, even if TokenShare can't start it yet. */
export function isOnThisComputer(provider: LocalProvider, options: ToolOptions): boolean {
  return (
    findTool(provider, options) !== null ||
    (usesClaudeHelper(provider) && findProgram("claude", options) !== null)
  );
}
