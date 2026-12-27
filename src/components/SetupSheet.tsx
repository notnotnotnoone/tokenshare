import { useEffect, useState } from "react";
import { explain } from "../lib/api";
import { joinNames } from "../lib/model";
import type { SetupTools } from "../lib/useSetup";
import type { LocalProvider } from "../types";
import { AgentPrompt, Problem, Sheet } from "./ui";

/** Finds, installs and tests everything sharing needs, in one go. */
export function SetupSheet({
  tools,
  setup: s,
  onInvite,
  onDone,
  onClose,
}: {
  tools: LocalProvider[];
  setup: SetupTools;
  onInvite: () => void;
  onDone: () => void;
  onClose: () => void;
}) {
  const [skipped, setSkipped] = useState<string[]>([]);
  const [keepRunning, setKeepRunning] = useState(() => s.setup?.keepRunning ?? true);
  const [startWithComputer, setStartWithComputer] = useState(() => s.setup?.startWithComputer ?? true);
  const [bgTouched, setBgTouched] = useState(false);
  const [finished, setFinished] = useState(false);
  const [problem, setProblem] = useState("");
  const [working, setWorking] = useState(false);

  useEffect(() => {
    if (s.setup && !bgTouched) {
      setKeepRunning(s.setup.keepRunning);
      if (s.setup.startWithComputer != null) setStartWithComputer(s.setup.startWithComputer);
    }
  }, [s.setup, bgTouched]);

  const found = tools.filter((t) => s.found(t.id));
  const chosen = found.filter((t) => !skipped.includes(t.id));
  const waiting = chosen.filter((t) => !s.state(t).ready);
  const ready = chosen.filter((t) => s.state(t).ready);
  const downloads = waiting.some((t) => s.needsDownload(t.id));
  const canStart = s.setup?.startWithComputer != null;
  const bgChanged = !!s.setup && (keepRunning !== s.setup.keepRunning || (canStart && startWithComputer !== !!s.setup.startWithComputer));
  const nothingPending = waiting.length === 0 && !bgChanged;

  async function start() {
    if (working || nothingPending) return;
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

  const stuck =
    finished && !working
      ? waiting.filter((t) => {
          const checkStatus = s.setup?.tools.find((x) => x.id === t.id)?.check?.status;
          return !!(s.state(t).fix || checkStatus === "missing" || !s.state(t).ready);
        })
      : [];
  const done = finished && !working && waiting.length === 0;
  const heading = !done ? "Set up TokenShare" : ready.length ? "You're ready to share" : "Setup is done";

  return (
    <Sheet title="Set up TokenShare" locked={working} onClose={done ? onDone : onClose}>
      <h2 aria-live="polite">{heading}</h2>
      <p>
        When you share, your friend's prompts run on this computer, on your plan. They're kept to a copy of their project, but not sandboxed, so only share
        with people you trust.
      </p>

      {s.setupError && (
        <div className="mt-2">
          <Problem agentGoal="share" onError={setProblem}>
            {`Couldn't check setup status: ${s.setupError}`}
          </Problem>
          <button type="button" className="btn mt-2" onClick={() => void s.load().catch(() => {})}>
            Try again
          </button>
        </div>
      )}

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
      <p>Your project goes straight to your friend's computer, with its git history and changes you haven't committed. Files git ignores stay here.</p>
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
        <input
          type="checkbox"
          checked={keepRunning}
          disabled={working || !s.setup}
          onChange={(event) => {
            setBgTouched(true);
            setKeepRunning(event.target.checked);
          }}
        />
        <span>Keep running when I close the window</span>
      </label>
      {canStart && (
        <label className="check mt-2!">
          <input
            type="checkbox"
            checked={startWithComputer}
            disabled={working || !s.setup}
            onChange={(event) => {
              setBgTouched(true);
              setStartWithComputer(event.target.checked);
            }}
          />
          <span>Start with my computer</span>
        </label>
      )}

      <Problem agentGoal="share" onError={setProblem}>
        {problem}
      </Problem>
      {(stuck.length > 0 || problem) && (
        <div className="help">
          <p className="muted">Your own agent can look into it.</p>
          <AgentPrompt
            goal="share"
            problem={problem || stuck.map((t) => `${t.displayName}: ${s.state(t).text}.${s.state(t).fix ? ` ${s.state(t).fix}` : ""}`).join("\n")}
            onError={setProblem}
          />
        </div>
      )}
      <div className="actions">
        <button type="button" className="btn" onClick={done ? onDone : onClose}>
          {working ? "Hide" : done ? "Done" : "Not now"}
        </button>
        {done && ready.length ? (
          <button type="button" className="btn solid" data-first onClick={onInvite}>
            Invite a friend
          </button>
        ) : finished && !working && ready.length > 0 && waiting.length > 0 ? (
          <>
            <button type="button" className="btn" disabled={working || !s.setup} onClick={() => void start()}>
              Try again
            </button>
            <button type="button" className="btn solid" data-first onClick={onInvite}>
              Continue with {ready.length === 1 ? ready[0].displayName : joinNames(ready.map((t) => t.displayName))}
            </button>
          </>
        ) : (
          !done && (
            <button type="button" className="btn solid" data-first disabled={working || !s.setup || nothingPending} onClick={() => void start()}>
              {working ? "Setting up" : finished ? "Try again" : downloads ? "Download and set up" : "Set up"}
            </button>
          )
        )}
      </div>
    </Sheet>
  );
}
