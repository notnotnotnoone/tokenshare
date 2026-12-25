import { useCallback, useEffect, useState } from "react";
import type { LocalProvider, Setup, ToolCheck } from "../types";
import { api, explain } from "./api";

/** Size of the Claude Code add-on, as installed. */
export const DOWNLOAD = "380 MB";

export type ToolStage = "downloading" | "testing";

export interface ToolState {
  text: string;
  /** What to do about it, when something is in the way. */
  fix?: string;
  ready: boolean;
  busy: boolean;
}

/** What is ready to share, and the work of getting it ready. Lives above the sheets so closing one doesn't stop a download. */
export function useSetup() {
  const [setup, setSetup] = useState<Setup | null>(null);
  const [stages, setStages] = useState<Record<string, ToolStage>>({});
  const [failures, setFailures] = useState<Record<string, string>>({});

  const load = useCallback(async () => {
    setSetup(await api.setup());
  }, []);

  useEffect(() => {
    load().catch(() => {
      /* The board already says so when the backend doesn't answer. */
    });
  }, [load]);

  /** Downloads what a tool is missing, then starts it once. Resolves to whether friends can use it. */
  async function prepare(id: string): Promise<boolean> {
    const stage = (next: ToolStage) => setStages((all) => ({ ...all, [id]: next }));
    setFailures(({ [id]: _, ...rest }) => rest);
    try {
      if (setup?.tools.find((t) => t.id === id)?.needsDownload) {
        stage("downloading");
        await api.installClaudeHelper();
      }
      stage("testing");
      const check = await api.testTool(id);
      return check.status === "ready";
    } catch (error) {
      setFailures((all) => ({ ...all, [id]: explain(error) }));
      return false;
    } finally {
      await load().catch(() => {});
      setStages(({ [id]: _, ...rest }) => rest);
    }
  }

  function state(tool: LocalProvider): ToolState {
    const known = setup?.tools.find((t) => t.id === tool.id);
    const at = (text: string, over: Partial<ToolState> = {}): ToolState => ({ text, ready: false, busy: false, ...over });
    if (stages[tool.id] === "downloading") return at("Downloading. This takes a few minutes", { busy: true });
    if (stages[tool.id] === "testing") return at("Starting it to check", { busy: true });
    if (failures[tool.id]) return at("Didn't work", { fix: failures[tool.id] });
    if (!known) return at("Checking");
    if (!known.found) return at("Not on this computer");
    if (known.needsDownload) return at(`Needs a ${DOWNLOAD} add-on`);
    return known.check ? afterCheck(tool, known.check, at) : at("Not tested yet");
  }

  const found = (id: string) => !!setup?.tools.find((t) => t.id === id)?.found;
  const needsDownload = (id: string) => !!setup?.tools.find((t) => t.id === id)?.needsDownload;
  const busy = Object.keys(stages).length > 0;

  async function setBackground(keepRunning: boolean, startWithComputer: boolean) {
    try {
      await api.setBackground(keepRunning, startWithComputer);
    } finally {
      await load().catch(() => {});
    }
  }

  return { setup, load, prepare, state, found, needsDownload, busy, setBackground };
}

export type SetupTools = ReturnType<typeof useSetup>;

function afterCheck(tool: LocalProvider, check: ToolCheck, at: (text: string, over?: Partial<ToolState>) => ToolState): ToolState {
  switch (check.status) {
    case "ready":
      return at("Ready", { ready: true });
    case "signedOut":
      return at("Signed out", { fix: signIn(tool) });
    case "missing":
      return at("Not on this computer");
    case "failed":
      return at("Didn't work", { fix: check.detail ?? "It started but didn't open a session." });
  }
}

function signIn(tool: LocalProvider) {
  if (tool.kind === "claudeCode") return "Open a terminal, run claude, and sign in.";
  if (tool.kind === "openCode") return "Open a terminal and run opencode auth login.";
  return `Sign in to ${tool.displayName}.`;
}
