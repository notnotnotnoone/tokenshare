import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { Check as Tick } from "lucide-react";
import { api, explain } from "../lib/api";
import type { SetupTools } from "../lib/useSetup";
import type { Check, DashboardSnapshot, Goal, Report } from "../types";
import { Gauge } from "./BorrowedSheet";
import { AgentPrompt, CopyButton, Problem } from "./ui";

export type WelcomeNext = "setup" | "invite" | "redeem" | "home";

/** Often enough to follow an agent at work in another window. */
const POLL_MS = 2500;

const tint = (name: string) => ({ "--a": `var(--${name})`, "--b": `var(--${name}-2)` }) as CSSProperties;

/** What this goal needs, kept up to date while someone or their agent fixes it. */
function useChecks(goal: Goal | null) {
  const [report, setReport] = useState<Report | null>(null);
  const [problem, setProblem] = useState("");

  useEffect(() => {
    if (!goal) return setReport(null);
    let stopped = false;
    let timer: number;
    const look = async () => {
      try {
        const next = await api.checks(goal);
        if (stopped) return;
        setReport(next);
        setProblem("");
      } catch (error) {
        if (!stopped) setProblem(explain(error));
      }
      if (!stopped) timer = window.setTimeout(look, POLL_MS);
    };
    void look();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [goal]);

  // Rows for the last goal would be wrong for this one.
  return { report: report?.goal === goal ? report : null, problem };
}

export function Welcome({
  data,
  setup,
  onNext,
}: {
  data: DashboardSnapshot;
  setup: SetupTools;
  /** Saves the name first. "setup" opens over this screen; the rest leave it. */
  onNext: (name: string, next: WelcomeNext) => Promise<void>;
}) {
  const [borrow, setBorrow] = useState(false);
  const [share, setShare] = useState(false);
  const goal: Goal | null = borrow && share ? "both" : borrow ? "borrow" : share ? "share" : null;
  const { report, problem: checkProblem } = useChecks(goal);
  const [name, setName] = useState(data.displayName);
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  const nameRef = useRef<HTMLInputElement>(null);

  // Keep setup state fresh whenever polled checks report a change (e.g. agent installed a CLI).
  const { load } = setup;
  useEffect(() => {
    if (report) void load().catch(() => {});
  }, [report, load]);

  const go = useCallback(
    async (next: WelcomeNext) => {
      if (next !== "home" && !name.trim()) {
        setProblem("Add your name first. Friends see it when you share.");
        nameRef.current?.focus();
        return;
      }
      setBusy(true);
      setProblem("");
      try {
        await onNext(name.trim(), next);
      } catch (error) {
        setProblem(explain(error));
      }
      setBusy(false);
    },
    [name, onNext],
  );

  const ready = !!report?.ok;
  // The app can download and test tools itself. Installing programs is for the user or their agent.
  const canSetUp = share && data.localProviders.some((p) => setup.found(p.id) && !setup.state(p).ready);

  return (
    <main className="scroll">
      <div className="welcome">
        <div className="intro">
          <div>
            <h2>What do you want to do?</h2>
            <p className="muted">Pick one or both.</p>
          </div>
          <button type="button" className="btn" disabled={busy} onClick={() => void go("home")}>
            Look around first
          </button>
        </div>

        <button type="button" className="tile goal" style={tint("sky")} aria-pressed={borrow} onClick={() => setBorrow(!borrow)}>
          <span className="art dial" style={{ "--a": "currentColor" } as CSSProperties} aria-hidden="true">
            <Gauge left={70} faded={false} off="color-mix(in oklch, currentColor 22%, transparent)" />
          </span>
          <Picked on={borrow} />
          <strong>Use a friend's plan</strong>
          <span>Their Claude Code or OpenCode shows up in your T3 Code.</span>
        </button>
        <button type="button" className="tile goal" style={tint("lime")} aria-pressed={share} onClick={() => setShare(!share)}>
          <span className="art" aria-hidden="true">
            {["coral", "lilac", "yellow"].map((color, i) => (
              <span key={color} className="card" style={{ ...tint(color), inset: `${i * 34}px ${(2 - i) * 7}px 0` }} />
            ))}
          </span>
          <Picked on={share} />
          <strong>Share mine</strong>
          <span>Invite a friend, then share a slice of your plan with a limit you set.</span>
        </button>

        <section className="tile wide" aria-label="Setup">
          <div className="grow">
            <h3 aria-live="polite">{!goal ? "What it needs shows up here" : !report ? "Checking this computer" : ready ? "This computer is ready" : "What's left to do"}</h3>
            {report ? (
              <div className="rows checks">
                {report.checks.map((check) => (
                  <CheckRow key={check.id} check={check} cli={report.paths.cli} onError={setProblem} />
                ))}
              </div>
            ) : (
              <div className="ghost-rows" aria-hidden="true">
                {["34%", "22%", "46%"].map((width) => (
                  <div key={width} style={{ "--w": width } as CSSProperties}>
                    <i />
                    <i />
                  </div>
                ))}
              </div>
            )}
            <Problem>{checkProblem}</Problem>
          </div>

          <div className="side">
            <label className="label" htmlFor="welcome-name">
              What friends call you
            </label>
            <input
              ref={nameRef}
              id="welcome-name"
              className="field"
              maxLength={40}
              autoComplete="off"
              spellCheck={false}
              aria-invalid={!!problem && !name.trim()}
              value={name}
              onChange={(event) => {
                setName(event.target.value);
                setProblem("");
              }}
            />
            <Problem agentGoal={goal ?? "both"} onError={setProblem}>
              {problem}
            </Problem>
            {borrow && <p className="muted">Projects you work on go straight to your friend's computer, with their git history and uncommitted changes.</p>}
            {share && <p className="muted">Friends' prompts run on this computer, on your plan. They're kept to their project, but not sandboxed. Only share with people you trust.</p>}
            {goal && report && (
              <div className="next">
                {ready ? (
                  <>
                    {borrow && (
                      <button type="button" className="btn solid" disabled={busy} onClick={() => void go("redeem")}>
                        Enter a friend's invite
                      </button>
                    )}
                    {share && (
                      <button type="button" className={borrow ? "btn" : "btn solid"} disabled={busy} onClick={() => void go("invite")}>
                        Invite a friend
                      </button>
                    )}
                  </>
                ) : (
                  <>
                    {canSetUp && (
                      <button type="button" className="btn solid" disabled={busy} onClick={() => void go("setup")}>
                        Set up for me
                      </button>
                    )}
                    <AgentPrompt goal={goal} className="btn solid" onError={setProblem} />
                    <p className="muted">
                      Paste the prompt into Claude Code, Codex or any agent that can use a terminal. This list updates as it works.
                    </p>
                  </>
                )}
              </div>
            )}
          </div>
        </section>
      </div>
    </main>
  );
}

function Picked({ on }: { on: boolean }) {
  return (
    <span className="picked" aria-hidden="true">
      {on && <Tick size={14} strokeWidth={3} />}
    </span>
  );
}

const WORDS = { ok: "Ready", warn: "Could be better", fail: "To do", friend: "On their side", unknown: "Not checked" } as const;

function CheckRow({ check, cli, onError }: { check: Check; cli: string; onError: (message: string) => void }) {
  const { fix } = check;
  // TokenShare's own commands are for agents. Here, a button does the same.
  const command = fix?.command && !fix.command.includes(cli) ? fix.command : null;
  const fine = check.status === "ok";
  return (
    <div>
      <div className="grow">
        <p style={{ fontWeight: 550 }}>{check.title}</p>
        {!fine && <p className="muted">{check.detail}</p>}
        {!fine && fix && <p className="muted">{fix.what}</p>}
        {!fine && fix && command && (
          <div className="command">
            <code className="path">{command}</code>
            <CopyButton text={command} onError={onError}>
              Copy
            </CopyButton>
          </div>
        )}
      </div>
      <span className={fine ? "muted" : ""} role="status">
        {WORDS[check.status]}
      </span>
    </div>
  );
}
