import { blockedText, namesOf, whoColor } from "../lib/history";
import { plural } from "../lib/model";
import { Avatar } from "../components/ui";
import type { BlockedTry } from "../types";
import { clockText, dayLabel } from "./dates";

/** Tries to leave the shared project. They never worked, and what they were after was not kept. */
export function BlockedList({ tries, now }: { tries: BlockedTry[]; now: number }) {
  if (!tries.length) return <p className="back-empty">Nothing has tried to leave the shared project.</p>;
  const names = namesOf(tries);
  return (
    <>
      <p className="muted">These were blocked and nothing was opened. TokenShare doesn't note what they were after.</p>
      <ul className="turn-rows">
        {tries.map((one, i) => {
          const color = whoColor(one);
          const name = names.get(one.who) ?? one.name;
          return (
            <li key={`${one.at} ${one.who} ${one.kind} ${i}`} style={color}>
              <Avatar name={name} color={color} />
              <div className="turn-main">
                <p className="turn-title">
                  <b title={name}>{name}</b>
                  {one.project && <span title={one.project}>{one.project}</span>}
                </p>
                <p>{blockedText(one.kind)}</p>
                <p className="turn-meta">
                  {dayLabel(one.at, now)}, {clockText(one.at)} · {one.tool}
                </p>
              </div>
              <p className="fig">{plural(one.count, "time")}</p>
            </li>
          );
        })}
      </ul>
    </>
  );
}
