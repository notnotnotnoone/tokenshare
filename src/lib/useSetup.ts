import { useCallback, useEffect, useRef, useState } from "react";
import type { LocalProvider, Setup, ToolCheck } from "../types";
import { api, explain } from "./api";
import { clientLog } from "./log";

const log = clientLog("setup");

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
  const [setupError, setSetupError] = useState<string | null>(null);
  const [stages, setStages] = useState<Record<string, ToolStage>>({});
  const [failures, setFailures] = useState<Record<string, string>>({});
  const [bgBusy, setBgBusy] = useState(false);

  const setupRef = useRef<Setup | null>(null);
  const inFlight = useRef(new Map<string, Promise<boolean>>());
  const bgQueue = useRef<Promise<void>>(Promise.resolve());

  const load = useCallback(async (): Promise<Setup | null> => {
    try {
      const next = await api.setup();
      setupRef.current = next;
      setSetup(next);
      setSetupError(null);
      return next;
    } catch (error) {
      const message = explain(error);
      log.warn("Setup load failed", { message }, error);
      setSetupError(message);
      throw error;
    }
  }, []);

  useEffect(() => {
    load().catch(() => {
      /* Exposed via setupError for sheets that depend on setup state. */
    });
  }, [load]);

  /** Downloads what a tool is missing, then starts it once. Deduplicated per tool id. Resolves to whether friends can use it. */
  async function prepare(id: string): Promise<boolean> {
    const existing = inFlight.current.get(id);
    if (existing) return existing;

    const run = (async (): Promise<boolean> => {
      const stage = (next: ToolStage) => setStages((all) => ({ ...all, [id]: next }));
      setFailures(({ [id]: _, ...rest }) => rest);
      try {
        let current = setupRef.current;
        if (!current) {
          current = await load().catch(() => null);
        }
        if (current?.tools.find((t) => t.id === id)?.needsDownload) {
          log.info("Installing Claude helper", { id });
          stage("downloading");
          await api.installClaudeHelper();
        }
        log.info("Testing tool", { id });
        stage("testing");
        const check = await api.testTool(id);
        log.info("Tool test finished", { id, status: check.status, detail: check.detail ?? undefined });
        return check.status === "ready";
      } catch (error) {
        const message = explain(error);
        log.warn("Tool prepare failed", { id, message }, error);
        setFailures((all) => ({ ...all, [id]: message }));
        return false;
      } finally {
        await load().catch(() => {});
        setStages(({ [id]: _, ...rest }) => rest);
        inFlight.current.delete(id);
      }
    })();

    inFlight.current.set(id, run);
    return run;
  }

  function state(tool: LocalProvider): ToolState {
    const known = setupRef.current?.tools.find((t) => t.id === tool.id);
    const at = (text: string, over: Partial<ToolState> = {}): ToolState => ({ text, ready: false, busy: false, ...over });
    if (stages[tool.id] === "downloading") return at("Downloading. This takes a few minutes", { busy: true });
    if (stages[tool.id] === "testing") return at("Starting it to check", { busy: true });
    if (failures[tool.id]) return at("Didn't work", { fix: failures[tool.id] });
    if (!known) return at(setupError ? "Couldn't check" : "Checking");
    if (!known.found) return at("Not on this computer");
    if (known.needsDownload) return at(`Needs a ${DOWNLOAD} add-on`);
    return known.check ? afterCheck(tool, known.check, at) : at("Not tested yet");
  }

  const found = (id: string) => !!setupRef.current?.tools.find((t) => t.id === id)?.found;
  const needsDownload = (id: string) => !!setupRef.current?.tools.find((t) => t.id === id)?.needsDownload;
  const busy = Object.keys(stages).length > 0;

  async function setBackground(keepRunning: boolean, startWithComputer: boolean) {
    // Apply optimistically so rapid follow-up toggles never send stale sibling values.
    setSetup((prev) => {
      if (!prev) return prev;
      const next: Setup = {
        ...prev,
        keepRunning,
        startWithComputer: prev.startWithComputer == null ? null : startWithComputer,
      };
      setupRef.current = next;
      return next;
    });

    const task = bgQueue.current.then(async () => {
      setBgBusy(true);
      try {
        await api.setBackground(keepRunning, startWithComputer);
      } finally {
        await load().catch(() => {});
        setBgBusy(false);
      }
    });
    bgQueue.current = task.catch(() => {});
    return task;
  }

  return { setup, setupError, load, prepare, state, found, needsDownload, busy, bgBusy, setBackground };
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
