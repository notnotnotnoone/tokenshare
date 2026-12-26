// The words and buttons around the chart. The picture itself belongs to `chart.ts`.
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import type { ActivityFilter } from "../lib/history";
import { createChart, RANGES, type Chart, type ChartState } from "./chart";
import { OTHERS } from "./people";
import type { Usage } from "./store";

const tone = (key: string) => (key === "closed" ? "closed" : key === OTHERS ? "others" : "");

export function UsageChart({
  usage,
  version,
  onWant,
  onOpen,
}: {
  usage: Usage;
  version: number;
  onWant: (span: [number, number] | null) => void;
  onOpen: (filter: Omit<ActivityFilter, "providerId">) => void;
}) {
  const stage = useRef<HTMLDivElement>(null);
  const head = useRef<HTMLDivElement>(null);
  const foot = useRef<HTMLDivElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const chart = useRef<Chart | null>(null);
  const [state, setState] = useState<ChartState | null>(null);
  const callbacks = useRef({ onWant, onOpen });
  callbacks.current = { onWant, onOpen };

  useEffect(() => {
    const made = createChart({
      host: stage.current!,
      card: () => card.current,
      insets: () => ({ top: head.current!.offsetTop + head.current!.offsetHeight, bottom: stage.current!.clientHeight - foot.current!.offsetTop }),
      watch: [head.current!, foot.current!],
      onState: setState,
      onWant: (span) => callbacks.current.onWant(span),
      onOpen: (filter) => callbacks.current.onOpen(filter),
    });
    chart.current = made;
    return () => {
      made.dispose();
      chart.current = null;
    };
  }, []);

  useEffect(() => chart.current?.setData(usage, version), [usage, version]);
  useLayoutEffect(() => chart.current?.placeCard(), [state?.card]);

  const act = chart.current;
  const shown = state?.card;
  return (
    <div className={`usage-chart ${state?.status.stale ? "old" : ""}`}>
      <div ref={stage} className="usage-stage" />
      <div ref={head} className="usage-headline">
        <span className="usage-big">{state?.headline.num}</span>
        <p>
          {state?.headline.first}
          <br />
          {state?.headline.second}
        </p>
      </div>
      <div className="usage-status">
        <b>{state?.status.title}</b>
        <span>{state?.status.line}</span>
        <span>{state?.range}</span>
      </div>
      <div ref={card} className={`usage-card ${shown ? "on" : ""}`} aria-live="polite">
        {shown && (
          <>
            <h3>{shown.title}</h3>
            {shown.people.map((person) => (
              <p key={person.key} className={person.picked ? "picked" : ""}>
                <i style={{ background: person.color }} />
                <span>{person.name}</span>
                <b>{person.value}</b>
              </p>
            ))}
            {shown.sum && (
              <p className="sum">
                <span>{shown.sum.label}</span>
                <b>{shown.sum.value}</b>
              </p>
            )}
            {shown.note && <p className="note">{shown.note}</p>}
            {shown.sum?.label !== "No data" && <p className="hint">Click or press Enter to see friends' turns</p>}
          </>
        )}
      </div>
      <div ref={foot} className="usage-foot">
        <div className="usage-row">
          <div className="usage-ranges" role="group" aria-label="Time range">
            {RANGES.map(([name, span], i) => (
              <button key={name} type="button" aria-pressed={state?.active === i} onClick={() => act?.range(span)}>
                {name}
              </button>
            ))}
          </div>
          <button type="button" className={`usage-btn ${state?.follow ? "gone" : ""}`} onClick={() => act?.now()}>
            Now
          </button>
          <button type="button" className="usage-btn usage-push" aria-pressed={state?.fold === false} onClick={() => act?.fold(!state?.fold)}>
            {state?.fold === false ? "Hide empty" : "Show empty"}
          </button>
          {state?.canDraw3d && (
            <button type="button" className="usage-btn" onClick={() => act?.flat(!state.flat)}>
              {state.flat ? "3D view" : "Flat view"}
            </button>
          )}
          <button type="button" className="usage-btn square" aria-label="Zoom out" title="Zoom out" onClick={() => act?.zoom(2.2)}>
            −
          </button>
          <button type="button" className="usage-btn square" aria-label="Zoom in" title="Zoom in" onClick={() => act?.zoom(0.45)}>
            +
          </button>
        </div>
        <div className="usage-people" style={{ "--count": state?.people.length ?? 1 } as CSSProperties}>
          {state?.people.map((person) => (
            <button
              key={person.key}
              type="button"
              className={`usage-person ${tone(person.key)} ${person.off ? "off" : ""}`}
              style={{ "--c": person.color, "--v": `${person.share}%` } as CSSProperties}
              aria-pressed={!person.off}
              title={person.off ? `Show only ${person.name}` : `Show only ${person.name}. Press again to show everyone.`}
              onClick={() => act?.only(person.key)}
            >
              <span>{person.name}</span>
              <b>{person.share}%</b>
              <i aria-hidden="true">
                <span>{person.name}</span>
                <b>{person.share}%</b>
              </i>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
