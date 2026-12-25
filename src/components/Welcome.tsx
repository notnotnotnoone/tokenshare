import { useState, type CSSProperties } from "react";
import { explain } from "../lib/api";
import { DEFAULT_FLOOR, quotaTools } from "../lib/model";
import type { DashboardSnapshot } from "../types";
import { Gauge } from "./BorrowedTiles";
import { QuotaStrip } from "./QuotaTile";
import { Problem } from "./ui";
import { Glass } from "./Glass";

export type WelcomeNext = "setup" | "share" | "redeem" | "home";

const tint = (name: string) => ({ "--a": `var(--${name})`, "--b": `var(--${name}-2)` }) as CSSProperties;

export function Welcome({
  data,
  onDone,
}: {
  data: DashboardSnapshot;
  onDone: (name: string, remaining: number | null, next: WelcomeNext) => Promise<void>;
}) {
  const [name, setName] = useState(data.displayName);
  const [typed, setTyped] = useState(Math.round(data.lenderRemainingPct ?? 100));
  const measured = quotaTools(data).find((t) => data.providerQuotas[t.id]);
  const remaining = measured ? Math.round(data.providerQuotas[measured.id].remainingPct) : typed;
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);

  async function done(next: WelcomeNext) {
    if (!name.trim()) return setProblem("Add your name first. Friends see it on your codes.");
    setBusy(true);
    try {
      await onDone(name.trim(), measured ? (data.lenderRemainingPct ?? null) : typed, next);
    } catch (error) {
      setProblem(explain(error));
      setBusy(false);
    }
  }

  return (
    <main className="scroll">
      <div className="welcome">
        <section className="tile wide">
          <Glass kind="tile" />
          <div className="flex items-start justify-between gap-4">
            <h2>Before you start</h2>
            <div className="flex gap-2">
              <button type="button" className="btn" disabled={busy} onClick={() => void done("home")}>
                Look around first
              </button>
              <button type="button" className="btn solid" disabled={busy} onClick={() => void done("setup")}>
                Set up for me
              </button>
            </div>
          </div>
          <div className="setup">
            <div>
              <label className="label" htmlFor="welcome-name">
                What friends call you
              </label>
              <input
                id="welcome-name"
                className="field"
                maxLength={40}
                autoComplete="off"
                spellCheck={false}
                value={name}
                onChange={(event) => {
                  setName(event.target.value);
                  setProblem("");
                }}
              />
              <Problem>{problem}</Problem>
            </div>
            <div className="quota">
              <div className="flex items-end justify-between gap-4">
                <div>
                  <p className="label">Left on your own {measured ? `${measured.displayName} ` : ""}plan</p>
                  <p className="muted max-w-[34ch]">
                    {measured
                      ? "TokenShare keeps this up to date for you."
                      : "TokenShare can't read this yet, so check your plan's usage page."}{" "}
                    Friends stop at {DEFAULT_FLOOR}% unless you change it.
                  </p>
                </div>
                <div className="num">
                  {remaining}
                  <small>%</small>
                </div>
              </div>
              <QuotaStrip value={remaining} low={DEFAULT_FLOOR} high={DEFAULT_FLOOR} onChange={measured ? undefined : setTyped} />
            </div>
          </div>
        </section>
        <section className="tile flood" style={tint("lime")}>
          <Glass kind="tile" />
          <div className="art" aria-hidden="true">
            {["coral", "lilac", "yellow"].map((name, i) => (
              <span key={name} className="card" style={{ ...tint(name), inset: `${i * 34}px ${(2 - i) * 7}px 0` }} />
            ))}
          </div>
          <h2>Share yours</h2>
          <p>Make a code, set how much a friend can use, and send it to them.</p>
          <button type="button" className="btn" disabled={busy} onClick={() => void done("share")}>
            Share with a friend
          </button>
        </section>
        <section className="tile flood" style={tint("sky")}>
          <Glass kind="tile" />
          <div className="art dial" style={{ "--a": "var(--ink)" } as CSSProperties} aria-hidden="true">
            <Gauge left={70} faded={false} off="color-mix(in oklch, var(--ink) 22%, transparent)" />
          </div>
          <h2>Use a friend's</h2>
          <p>Paste the code they sent you. Their tool shows up in your T3 Code.</p>
          <button type="button" className="btn" disabled={busy} onClick={() => void done("redeem")}>
            Redeem a code
          </button>
        </section>
      </div>
    </main>
  );
}
