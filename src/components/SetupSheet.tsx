import { useState } from "react";
import { explain } from "../lib/api";
import type { SetupTools } from "../lib/useSetup";
import type { LocalProvider } from "../types";
import { AgentPrompt, Problem, Sheet } from "./ui";

/** Finds, installs and tests everything sharing needs, in one go. */
export function SetupSheet({
  tools,
  setup: s,
  onShare,
  onClose,
}: {
  tools: LocalProvider[];
  setup: SetupTools;
  onShare: () => void;
  onClose: () => void;
}) {
  const [skipped, setSkipped] = useState<string[]>([]);
  const [keepRunning, setKeepRunning] = useState(true);
  const [startWithComputer, setStartWithComputer] = useState(true);
  const [finished, setFinished] = useState(false);
  const [problem, setProblem] = useState("");
  const [working, setWorking] = useState(false);

  const found = tools.filter((t) => s.found(t.id));
  const chosen = found.filter((t) => !skipped.includes(t.id));
  const waiting = chosen.filter((t) => !s.state(t).ready);
  const ready = found.filter((t) => s.state(t).ready);
  const downloads = waiting.some((t) => s.needsDownload(t.id));
  const canStart = s.setup?.startWithComputer != null;

  async function start() {
    setWorking(true);
    setProblem("");
    try {
      await s.setBackground(keepRunning, canStart && startWithComputer);
      // Side by side, so a slow download doesn't hold up a tool that is already here.
      await Promise.all(waiting.map((t) => s.prepare(t.id)));
      setFinished(true);
    } catch (error) {
      setProblem(explain(error));
    }
    setWorking(false);
  }

  const stuck = finished && !working ? waiting.filter((t) => s.state(t).fix) : [];
  const done = finished && !working && waiting.length === 0;
  const heading = !done ? "Set up TokenShare" : ready.length ? "You're ready to share" : "Setup is done";

  return (
    <Sheet title="Set up TokenShare" onClose={onClose}>
      <h2 aria-live="polite">{heading}</h2>
      <p>
        When you share, your friend's prompts run on this computer, signed in as you. They can have the tool read and change files here, so only share
        with people you trust.
      </p>

      <h3>Tools to share</h3>
      <div className="rows">
        {tools.map((tool) => {
          const here = s.found(tool.id);
          const state = s.state(tool);
          return (
            <label key={tool.id} className={here ? "" : "muted"}>
              <input
                type="checkbox"
                checked={here && !skipped.includes(tool.id)}
                disabled={!here || working}
                onChange={(event) => setSkipped(event.target.checked ? skipped.filter((id) => id !== tool.id) : [...skipped, tool.id])}
              />
              <span className="grow">
                <span className="block" style={{ fontWeight: 550 }}>{tool.displayName}</span>
                {state.fix && <span className="block text-[13px] whitespace-normal!">{state.fix}</span>}
                {s.needsDownload(tool.id) && !state.fix && (
                  <span className="muted block text-[13px] whitespace-normal!">The add-on comes from npm and stays in TokenShare's own folder.</span>
                )}
              </span>
              <span className="muted text-[13px]" role="status">
                {state.text}
              </span>
            </label>
          );
        })}
      </div>
      {s.setup && !found.length && <p className="mt-2">Install Claude Code or OpenCode to share a plan. You can still use a friend's without them.</p>}

      <h3>Borrowing</h3>
      <p>Your project goes to your friend's computer through its git remote, including changes you haven't committed.</p>
      <div className="rows">
        <div>
          <span className="grow">
            <span className="block" style={{ fontWeight: 550 }}>T3 Code</span>
            {s.setup && !s.setup.t3Installed && (
              <span className="block text-[13px] whitespace-normal!">Install it and open it once. It's where you use a friend's plan.</span>
            )}
          </span>
          <span className="muted text-[13px]">{!s.setup ? "Checking" : s.setup.t3Installed ? "Ready" : "Not on this computer"}</span>
        </div>
      </div>

      <h3>So friends aren't cut off</h3>
      <label className="check mt-1!">
        <input type="checkbox" checked={keepRunning} disabled={working} onChange={(event) => setKeepRunning(event.target.checked)} />
        <span>Keep running when I close the window</span>
      </label>
      {canStart && (
        <label className="check mt-2!">
          <input type="checkbox" checked={startWithComputer} disabled={working} onChange={(event) => setStartWithComputer(event.target.checked)} />
          <span>Start with my computer</span>
        </label>
      )}

      <Problem>{problem}</Problem>
      {(stuck.length > 0 || problem) && (
        <div className="help">
          <p className="muted">Your own agent can look into it.</p>
          <AgentPrompt goal="share" problem={problem || stuck.map((t) => `${t.displayName}: ${s.state(t).text}. ${s.state(t).fix}`).join("\n")} onError={setProblem} />
        </div>
      )}
      <div className="actions">
        <button type="button" className="btn" onClick={onClose}>
          {working ? "Hide" : done ? "Done" : "Not now"}
        </button>
        {done && ready.length ? (
          <button type="button" className="btn solid" onClick={onShare}>
            Share with a friend
          </button>
        ) : (
          !done && (
            <button type="button" className="btn solid" disabled={working || !s.setup} onClick={() => void start()}>
              {working ? "Setting up" : finished ? "Try again" : downloads ? "Download and set up" : "Set up"}
            </button>
          )
        )}
      </div>
    </Sheet>
  );
}
