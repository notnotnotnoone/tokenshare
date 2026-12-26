import { ChevronRight } from "lucide-react";
import { Bars } from "../activity/Frame";
import { clockText, dayLabel } from "../activity/dates";
import { usePolled, useTicking } from "../activity/poll";
import { litBars, toQuery, weekStart } from "../activity/turns";
import { api } from "../lib/api";
import { namesOf, reasonText, tookText, whoColor, type ActivityFilter } from "../lib/history";
import { plural, usd } from "../lib/model";
import type { DashboardSnapshot, PastTurn, TurnPage } from "../types";
import { Avatar } from "./ui";

const REFRESH_MS = 10_000;

async function load(): Promise<{ latest: TurnPage; week: TurnPage }> {
  const now = Date.now();
  const all = toQuery({ who: null, providerId: null, when: { kind: "all" }, wasted: false }, now);
  const [latest, week] = await Promise.all([api.turns({ ...all, limit: 3 }), api.turns({ ...all, from: weekStart(now), limit: 1 })]);
  return { latest, week };
}

/** The latest turns on the board, and what was wasted this week. */
export function ActivityTile({ now, onOpen }: { data: DashboardSnapshot; now: number; onOpen: (filter: ActivityFilter) => void }) {
  const { value, error } = usePolled("tile", load, REFRESH_MS);
  const turns = value?.latest.turns ?? [];
  const clock = useTicking(turns.some((turn) => turn.end === "running"), now);
  const names = namesOf(value?.latest.people ?? []);

  return (
    <section className="tile activity-tile" style={{ gridArea: "activity" }}>
      <div className="head">
        <h2>
          <button type="button" className="cover" aria-label="Open activity" onClick={() => onOpen({})}>
            Activity
          </button>
        </h2>
        <ChevronRight size={16} className="muted flex-none" aria-hidden="true" />
      </div>
      {!value ? (
        error ? (
          <p className="muted mt-2">Couldn't load activity. Open it to try again.</p>
        ) : (
          <div className="back-ghost" aria-hidden="true">
            <i />
            <i />
            <i />
          </div>
        )
      ) : !turns.length ? (
        <div className="mt-2">
          <p style={{ fontWeight: 550 }}>No turns yet</p>
          <p className="muted mt-1">When a friend uses your plan, each turn shows here.</p>
        </div>
      ) : (
        <>
          <ul className="tile-turns">
            {turns.map((turn) => {
              const name = names.get(turn.who) ?? turn.name;
              const color = whoColor(turn);
              return (
                <li key={turn.id} className={turn.end === "running" ? "on" : ""} style={color}>
                  <Avatar name={name} color={color} />
                  <span className="tile-who">
                    <b>{name}</b>
                    {turn.project && <span>{turn.project}</span>}
                  </span>
                  <span className="tile-state">{stateText(turn, clock)}</span>
                  <span className="fig">{usd(turn.usd)}</span>
                </li>
              );
            })}
          </ul>
          <WeekLine week={value.week} />
        </>
      )}
    </section>
  );
}

function stateText({ end, why, at }: PastTurn, now: number): string {
  if (end === "running") return `Running ${tookText(now - at)}`;
  const day = dayLabel(at, now);
  const when = day === "Today" ? clockText(at) : day;
  return end === "failed" || end === "stopped" ? `${reasonText(why)}, ${when}` : when;
}

function WeekLine({ week: { all, wasted } }: { week: TurnPage }) {
  let text = "No turns in the last 7 days.";
  if (all.turns) {
    text = wasted.turns
      ? `${usd(wasted.usd)} of ${usd(all.usd)} wasted in the last 7 days, ${wasted.turns} of ${plural(all.turns, "turn")}`
      : "Nothing wasted in the last 7 days.";
  }
  return (
    <div className="tile-week">
      <p title={text}>{text}</p>
      <Bars count={40} lit={wasted.usd > 0 ? litBars(wasted.usd, all.usd, 40) : litBars(wasted.turns, all.turns, 40)} />
    </div>
  );
}
