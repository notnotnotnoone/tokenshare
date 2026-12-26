import { endText, reasonLong, reasonText, whoColor } from "../lib/history";
import { usd } from "../lib/model";
import { Avatar } from "../components/ui";
import type { PastTurn, Who } from "../types";
import { clockText } from "./dates";
import { detailText, groupTurns } from "./turns";

export function TurnList({ turns, names, showTool, now }: { turns: PastTurn[]; names: Map<Who, string>; showTool: boolean; now: number }) {
  return (
    <>
      {groupTurns(turns, now).map((group) => (
        <section key={group.label}>
          <h3>{group.label}</h3>
          <ul className="turn-rows">
            {group.turns.map((turn) => (
              <Turn key={turn.id} turn={turn} name={names.get(turn.who) ?? turn.name} showTool={showTool} now={now} />
            ))}
          </ul>
        </section>
      ))}
    </>
  );
}

function Turn({ turn, name, showTool, now }: { turn: PastTurn; name: string; showTool: boolean; now: number }) {
  // Friends keep their color by name, so one "Sam (2)" still looks like the rest of the app does.
  const color = whoColor(turn);
  const running = turn.end === "running";
  const wasted = turn.end === "failed" || turn.end === "stopped";
  return (
    <li className={running ? "on" : ""} style={color}>
      <Avatar name={name} color={color} />
      <div className="turn-main">
        <p className="turn-title">
          <b title={name}>{name}</b>
          {turn.project && <span title={turn.project}>{turn.project}</span>}
          {showTool && <span className="turn-tool">{turn.tool}</span>}
        </p>
        <p className="turn-meta">{[running ? `Running since ${clockText(turn.at)}` : clockText(turn.at), ...detailText(turn, now)].join(" · ")}</p>
        {wasted && (
          <p>
            <b>{reasonText(turn.why)}.</b> {reasonLong(turn.why)}
          </p>
        )}
        {turn.end === "unknown" && <p className="turn-meta">{endText(turn)}</p>}
      </div>
      <p className="fig">
        {running && <span className="sr-only">So far </span>}
        {usd(turn.usd)}
      </p>
    </li>
  );
}
