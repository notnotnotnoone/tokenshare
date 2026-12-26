import { reasonText } from "../lib/history";
import { plural, usd } from "../lib/model";
import type { TurnPage } from "../types";
import { Bars } from "./Frame";
import { litBars, wastedText } from "./turns";

/** Failed and stopped turns totalled apart from the rest, and why. */
export function Wasted({ all, wasted, only, onOnly }: { all: TurnPage["all"]; wasted: TurnPage["wasted"]; only: boolean; onOnly: (only: boolean) => void }) {
  if (!all.turns) return null;
  if (!wasted.turns) return <p className="wasted-none">{wastedText(all, wasted)}</p>;
  // With no cost to go by, the bars count turns instead.
  const byCost = wasted.usd > 0;
  const share = byCost ? litBars(wasted.usd, all.usd, 40) : litBars(wasted.turns, all.turns, 40);
  return (
    <section className="wasted" aria-label="Wasted usage">
      <button type="button" className="wasted-head" aria-pressed={only} onClick={() => onOnly(!only)}>
        <span className="wasted-line">{wastedText(all, wasted)}</span>
        <Bars count={40} lit={share} />
        <span className="muted">{only ? "Showing only failed and stopped turns. Press to show all." : "Failed and stopped turns. Press to show only those."}</span>
      </button>
      <ul className="reasons">
        {wasted.reasons.map((reason) => (
          <li key={reason.why}>
            <span className="reason-name" title={reasonText(reason.why)}>
              {reasonText(reason.why)}
            </span>
            <Bars count={10} lit={byCost ? litBars(reason.usd, wasted.usd, 10) : litBars(reason.turns, wasted.turns, 10)} />
            <span className="muted">{plural(reason.turns, "turn")}</span>
            <span className="fig">{usd(reason.usd)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
