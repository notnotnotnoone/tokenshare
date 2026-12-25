import { useEffect, useRef, useState, type CSSProperties } from "react";
import { gel } from "../lib/glass";
import { floorRange, quotaTools, readBy, remainingOn } from "../lib/model";
import type { DashboardSnapshot } from "../types";
import { Options } from "./ui";
import { Glass } from "./Glass";

const BARS = 50;

export function QuotaStrip({
  value,
  low,
  high,
  onChange,
}: {
  value: number;
  low: number;
  high: number;
  /** Left out when the value is measured, which makes the strip a plain meter. */
  onChange?: (value: number) => void;
}) {
  const handle = useRef<HTMLDivElement>(null);
  const before = useRef(value);
  useEffect(() => {
    if (handle.current && value !== before.current) gel(handle.current).push((value - before.current) / 2);
    before.current = value;
  }, [value]);

  const tone = (i: number) => {
    const at = (i * 100) / BARS;
    if (at >= value) return "";
    if (at < low) return "kept";
    return at < high ? "some" : "open";
  };
  return (
    <>
      <div className="strip" style={{ "--p": value / 100 } as CSSProperties}>
        {Array.from({ length: BARS }, (_, i) => (
          <i key={i} className={tone(i)} style={{ "--i": i } as CSSProperties} />
        ))}
        {onChange && (
          <input
            type="range"
            min={0}
            max={100}
            value={value}
            aria-label="How much of your own plan is left"
            aria-valuetext={`${value}% left`}
            onChange={(event) => onChange(Number(event.target.value))}
          />
        )}
        <div ref={handle} className="handle">
          <Glass kind="handle" />
        </div>
      </div>
      <div className="axis" aria-hidden="true">
        {low >= 18 && <span>Kept for you</span>}
        <span style={low > 72 ? { right: 0 } : { left: `${low >= 18 ? low : 0}%` }}>Open to friends</span>
        {low <= 62 && <span style={{ right: 0 }}>100%</span>}
      </div>
    </>
  );
}

export function QuotaTile({
  data,
  now,
  onSave,
}: {
  data: DashboardSnapshot;
  now: number;
  /** Resolves once the value is stored and shown in `data`, or once a failure has been reported. */
  onSave: (value: number) => Promise<void>;
}) {
  const [picked, setPicked] = useState<string | null>(null);
  const [draft, setDraft] = useState<number | null>(null);
  const timer = useRef<number>(undefined);
  const pending = useRef<(() => void) | null>(null);

  // Moving on quickly must not lose the last value.
  useEffect(() => {
    const flush = () => pending.current?.();
    window.addEventListener("beforeunload", flush);
    return () => {
      window.removeEventListener("beforeunload", flush);
      flush();
    };
  }, []);

  function change(value: number) {
    setDraft(value);
    clearTimeout(timer.current);
    pending.current = () => {
      clearTimeout(timer.current);
      pending.current = null;
      void onSave(value).then(() => setDraft((current) => (current === value ? null : current)));
    };
    timer.current = window.setTimeout(() => pending.current?.(), 350);
  }

  const tools = quotaTools(data);
  const tool = tools.find((t) => t.id === picked) ?? tools[0];
  if (!tool) return null;
  const quota = data.providerQuotas[tool.id];
  const known = quota ? quota.remainingPct : (draft ?? remainingOn(data, tool.id));
  const value = Math.round(known ?? 100);
  const source = quota ? readBy(quota, tool.displayName, now) : "Set by you, not measured";
  const { low, high, codes, guarded } = floorRange(data, tool.id);
  const open = Math.max(0, value - low);

  let title = `${open}% open to friends`;
  if (known === null) title = "Drag to set what's left";
  else if (!data.lendingEnabled) title = "Lending is paused";
  else if (guarded && value <= low) title = "Friends are stopped";
  else if (guarded && value <= high) title = "Some friends are stopped";

  let note = `Friends stop at ${high}%`;
  if (!codes) note = `New codes stop at ${high}%`;
  else if (!guarded) note = "Your codes don't stop on this";
  else if (guarded < codes) note = `${guarded} of ${codes} codes stop on this`;
  else if (low !== high) note = `Friends stop at ${low}% to ${high}%`;

  return (
    <section className="tile quota" style={{ gridArea: "quota" }}>
      <Glass kind="tile" />
      <div className="head">
        <h2 title={source}>
          Your own quota
          <span className="muted ml-2 font-normal">{source}</span>
        </h2>
        {tools.length > 1 && (
          <Options
            className="seg -my-1 -mr-1"
            label="Which plan to show"
            value={tool.id}
            onChange={setPicked}
            options={tools.slice(0, 3).map((t) => ({ value: t.id, label: t.displayName }))}
          />
        )}
      </div>
      <div className="mt-2 flex items-end justify-between gap-3">
        <div className="num">
          {known === null ? "?" : value}
          <small>%</small>
        </div>
        {quota && (
          <dl className="limits">
            {quota.windows.slice(0, 3).map((w) => (
              <div key={w.id}>
                <dt>{w.label.replace(/^.*· /, "")}</dt>
                <dd className="fig">{Math.round(100 - w.usedPercent)}%</dd>
              </div>
            ))}
          </dl>
        )}
        <div className="text-right">
          <p style={{ fontWeight: 500 }}>{title}</p>
          <p className="muted">{note}</p>
        </div>
      </div>
      <QuotaStrip value={value} low={low} high={high} onChange={quota ? undefined : change} />
    </section>
  );
}
