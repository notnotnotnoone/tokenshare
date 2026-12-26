import { ChevronRight } from "lucide-react";
import { Bars } from "../activity/Frame";
import { clockText, dayLabel } from "../activity/dates";
import { usePolled, useTicking } from "../activity/poll";
import { litBars, toQuery, weekStart } from "../activity/turns";
import { api } from "../lib/api";
import { ownResult } from "../lib/chats";
import { namesOf, reasonText, tookText, whoColor, type ActivityFilter } from "../lib/history";
import { friendColor, plural, usd } from "../lib/model";
import type { DashboardSnapshot, OwnTurnPage, PastTurn, TurnPage } from "../types";
import { Avatar } from "./ui";

const REFRESH_MS = 10_000;

async function load(): Promise<{ latest: TurnPage; week: TurnPage; own: OwnTurnPage | null }> {
  const now = Date.now();
  const all = toQuery({ who: null, providerId: null, when: { kind: "all" }, wasted: false }, now);
  const [latest, week] = await Promise.all([api.turns({ ...all, limit: 3 }), api.turns({ ...all, from: weekStart(now), limit: 1 })]);
  // For someone who only uses friends' tools, their own turns are what there is to see.
  const own = latest.turns.length ? null : await api.ownTurns({ grantId: null, wasted: false, skip: 0, limit: 3 });
  return { latest, week, own };
}

/** The latest turns on the board, and what was wasted this week. */
export function ActivityTile({
  data,
  now,
  onOpen,
  onYours,
  onChats,
}: {
  data: DashboardSnapshot;
  now: number;
  onOpen: (filter: ActivityFilter) => void;
  onYours: () => void;
  onChats: () => void;
}) {
  const { value, error } = usePolled("tile", load, REFRESH_MS);
  const turns = value?.latest.turns ?? [];
  const own = value?.own?.turns ?? [];
  const clock = useTicking([...turns, ...own].some((turn) => turn.end === "running"), now);
  const names = namesOf(value?.latest.people ?? []);

  return (
    <section className="tile activity-tile" style={{ gridArea: "activity" }}>
      <div className="head">
        <h2>
          <button type="button" className="cover" aria-label="Open activity" onClick={() => (own.length ? onYours() : onOpen({}))}>
            Activity
          </button>
        </h2>
        {(turns.length > 0 || data.runningTurns.length > 0) && (
          <button type="button" className="btn tile-chats" onClick={onChats}>
            Friends' chats
          </button>
        )}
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
      ) : own.length ? (
        <>
          <ul className="tile-turns">
            {own.map((turn) => {
              const color = friendColor(turn.lenderName);
              const running = turn.end === "running";
              return (
                <li key={turn.id} className={running ? "on" : ""} style={color}>
                  <Avatar name={turn.lenderName} color={color} />
                  <span className="tile-who">
                    <b>{turn.tool}</b>
                    {turn.project && <span>{turn.project}</span>}
                  </span>
                  <span className="tile-state">{running ? `Running ${tookText(clock - turn.at)}` : ownResult(turn)}</span>
                  <span className="fig">{turn.kind === "open" ? "" : turn.usd === null ? "?" : usd(turn.usd)}</span>
                </li>
              );
            })}
          </ul>
          <p className="muted tile-week">Your turns on friends' tools.</p>
        </>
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
