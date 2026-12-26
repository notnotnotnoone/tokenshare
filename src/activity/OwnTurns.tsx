import { useState } from "react";
import { ChevronRight } from "lucide-react";
import { Avatar } from "../components/ui";
import { api } from "../lib/api";
import { linkSteps, linkText, ownResult } from "../lib/chats";
import { tookText } from "../lib/history";
import { friendColor, plural, usd } from "../lib/model";
import type { OwnTurn } from "../types";
import { clockText, dayLabel } from "./dates";
import { Failed, Loading } from "./Frame";
import { usePolled } from "./poll";

const REFRESH_MS = 4000;
const PAGE = 50;
const MOST = 200;

/** Your own turns on friends' tools, with what happened between the two computers. */
export function OwnTurns({ grantId, now }: { grantId: string | null; now: number }) {
  const [wasted, setWasted] = useState(false);
  const [limit, setLimit] = useState(PAGE);
  const page = usePolled(`${grantId} ${wasted} ${limit}`, () => api.ownTurns({ grantId, wasted, skip: 0, limit }), REFRESH_MS);
  if (!page.value) return page.error ? <Failed error={page.error} onRetry={page.retry} /> : <Loading rows={5} />;
  const { turns, all, failed, usd: cost } = page.value;
  if (!all) return <p className="back-empty">No turns yet. When you use a friend's tool, each turn shows here.</p>;
  const total = wasted ? failed : all;
  const groups = new Map<string, OwnTurn[]>();
  for (const turn of turns) {
    const label = dayLabel(turn.at, now);
    groups.set(label, [...(groups.get(label) ?? []), turn]);
  }
  return (
    <div className={page.stale ? "back-stale" : ""}>
      {page.error && <Failed error={`${page.error} Showing what was loaded before.`} onRetry={page.retry} />}
      <div className="own-sum">
        <p>
          <b>{usd(cost)}</b> <span className="muted">of friends' plans, {plural(all, "turn")}</span>
        </p>
        {failed > 0 && (
          <button type="button" className="filter-toggle" aria-pressed={wasted} onClick={() => setWasted(!wasted)}>
            Failed or stopped ({failed})
          </button>
        )}
      </div>
      {[...groups].map(([label, list]) => (
        <section key={label}>
          <h3>{label}</h3>
          <ul className="turn-rows">
            {list.map((turn) => (
              <Row key={turn.id} turn={turn} now={now} />
            ))}
          </ul>
        </section>
      ))}
      {turns.length < total && limit < MOST && (
        <div className="back-more">
          <span className="muted">
            Showing {turns.length} of {total}
          </span>
          <button type="button" className="btn" onClick={() => setLimit(MOST)}>
            Show more
          </button>
        </div>
      )}
    </div>
  );
}

function Row({ turn, now }: { turn: OwnTurn; now: number }) {
  const [open, setOpen] = useState(false);
  const color = friendColor(turn.lenderName);
  const running = turn.end === "running";
  const bad = turn.end === "failed" || turn.end === "stopped";
  const took = running ? tookText(now - turn.at) : turn.ms !== null ? tookText(turn.ms) : "";
  return (
    <li className={running ? "on" : ""} style={color}>
      <Avatar name={turn.lenderName} color={color} />
      <div className="turn-main">
        <p className="turn-title">
          <b title={turn.tool}>{turn.tool}</b>
          {turn.project && <span title={turn.project}>{turn.project}</span>}
        </p>
        <p className="turn-meta">{[clockText(turn.at), took, turn.model, bad ? "" : ownResult(turn)].filter(Boolean).join(" · ")}</p>
        {bad && (
          <p>
            <b>{ownResult(turn)}</b> {turn.error}
          </p>
        )}
        {turn.steps.length > 0 && (
          <button type="button" className="more own-more" aria-expanded={open} onClick={() => setOpen(!open)}>
            <ChevronRight size={14} aria-hidden="true" />
            Connection
          </button>
        )}
        {open && (
          <ol className="own-steps">
            {linkSteps(turn.steps).map((step, i) => (
              <li key={i}>
                <span>{linkText(step, turn.lenderName)}</span>
                <span className="fig">{step.ms < 1000 ? "Under 1s" : tookText(step.ms)}</span>
              </li>
            ))}
          </ol>
        )}
      </div>
      {turn.kind === "turn" && (
        <p className="fig">{turn.usd === null ? <span title={running ? "Known once it's done" : `${turn.lenderName}'s TokenShare didn't say what it cost`}>?</span> : usd(turn.usd)}</p>
      )}
    </li>
  );
}
