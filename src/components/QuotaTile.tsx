import { useEffect, useRef, useState, type CSSProperties } from "react";
import { countdown, floorRange, percentText, planWindow, quotaTools, readBy, remainingOn, windowName } from "../lib/model";
import type { DashboardSnapshot, PlanWindow, ProviderQuota, QuotaWindow } from "../types";
import { Options } from "./ui";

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
        <div className="handle" />
      </div>
      <div className="axis" aria-hidden="true">
        {low >= 18 && <span>Kept for you</span>}
        <span style={low > 72 ? { right: 0 } : { left: `${low >= 18 ? low : 0}%` }}>Open to friends</span>
        {low <= 62 && <span style={{ right: 0 }}>100%</span>}
      </div>
    </>
  );
}

/** Percent of a plan window you've told others they can use and they haven't used yet. */
function promisedIn(data: DashboardSnapshot, providerId: string, window: PlanWindow, now: number): number {
  return data.issuedGrants.reduce((sum, g) => {
    const share = g.policy.planShare;
    if (g.revoked || g.localProviderId !== providerId || share?.window !== window) return sum;
    if (g.policy.expiresAt && Date.parse(g.policy.expiresAt) <= now) return sum;
    const current = !g.usage.planResetsAt || Date.parse(g.usage.planResetsAt) > now;
    return sum + Math.max(0, share.percent - (current ? (g.usage.planUsedPct ?? 0) : 0));
  }, 0);
}

function WindowRow({ window: w, name, promised, now, first }: { window: QuotaWindow; name: string; promised: number; now: number; first?: boolean }) {
  const resetsAt = w.resetsAt ? Date.parse(w.resetsAt) : null;
  // A window whose reset has passed is full again, whatever the last reading said.
  const fresh = resetsAt !== null && resetsAt <= now;
  const left = fresh ? 100 : Math.max(0, Math.round(100 - w.usedPercent));
  const shared = Math.min(left, promised);
  const reset = resetsAt === null ? "" : fresh ? "Just reset" : `Resets in ${countdown(resetsAt - now)}`;
  return (
    <div className={`window-row ${first ? "first" : ""}`}>
      <span className="num">
        {left}
        <small>%</small>
      </span>
      <h3>{name} left</h3>
      <span className="muted">{reset}</span>
      <div className="meter" aria-hidden="true">
        {Array.from({ length: BARS }, (_, i) => {
          const at = (i * 100) / BARS;
          return <i key={i} className={at >= left ? (at < promised ? "short" : "") : at >= left - shared ? "promised" : "yours"} />;
        })}
      </div>
      {promised > 0 && <span className="sr-only">{Math.round(shared)}% of it is promised to others.</span>}
    </div>
  );
}

/** Says so when your own use has eaten into what you told others they can have. */
function drainedText(data: DashboardSnapshot, providerId: string, quota: ProviderQuota, promised: Record<PlanWindow, number>, now: number): string | null {
  const kinds: PlanWindow[] = ["session", "weekly"];
  const limits = kinds.flatMap((kind) => {
    const w = planWindow(quota, kind);
    if (!w) return [];
    const resetsAt = w.resetsAt ? Date.parse(w.resetsAt) : null;
    const left = resetsAt !== null && resetsAt <= now ? 100 : Math.max(0, 100 - w.usedPercent);
    return [{ left, resetsAt, given: promised[kind], name: windowName(kind) }];
  });
  const sharing = data.issuedGrants.some((g) => !g.revoked && g.localProviderId === providerId && !(g.policy.expiresAt && Date.parse(g.policy.expiresAt) <= now));
  // With two limits empty, it's the later reset that brings everything back.
  const empty = limits.filter((l) => l.left <= 0).sort((a, b) => (b.resetsAt ?? 0) - (a.resetsAt ?? 0))[0];
  if (empty && sharing) return `Your ${empty.name} is used up, so nothing you shared works ${empty.resetsAt ? `for another ${countdown(empty.resetsAt - now)}` : "until it resets"}.`;
  const short = limits.find((l) => l.given - l.left >= 1);
  return short ? `You're draining what you shared. You promised ${percentText(short.given)} of your ${short.name}, and only ${percentText(short.left)} is left.` : null;
}

function Windows({ data, providerId, quota, now }: { data: DashboardSnapshot; providerId: string; quota: ProviderQuota; now: number }) {
  const session = planWindow(quota, "session");
  const weekly = planWindow(quota, "weekly");
  const others = quota.windows.filter((w) => w !== session && w !== weekly);
  const promised = { session: promisedIn(data, providerId, "session", now), weekly: promisedIn(data, providerId, "weekly", now) };
  const { high, guarded } = floorRange(data, providerId);
  const amounts = [
    promised.session > 0 && `${Math.round(promised.session)}% of 5-hour`,
    promised.weekly > 0 && `${Math.round(promised.weekly)}% of weekly`,
  ].filter(Boolean);
  const drained = drainedText(data, providerId, quota, promised, now);
  return (
    <div className="windows">
      {session && <WindowRow first window={session} name="5-hour limit" promised={promised.session} now={now} />}
      {weekly && <WindowRow first={!session} window={weekly} name="Weekly limit" promised={promised.weekly} now={now} />}
      {drained && (
        <p className="drained" role="status">
          {drained}
        </p>
      )}
      <p className="legend">
        <span>
          <i className="key yours" />
          Yours
        </span>
        <span>
          <i className="key promised" />
          {amounts.length ? `Shared: ${amounts.join(", ")}` : "Shared: none"}
        </span>
        {others.map((w) => (
          <span key={w.id}>
            {w.label.replace(/^.*· /, "")} {Math.max(0, Math.round(100 - w.usedPercent))}% left
          </span>
        ))}
        {guarded > 0 && <span>Some friends stop at {high}%</span>}
      </p>
    </div>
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
  else if (!data.lendingEnabled) title = "Sharing is paused";
  else if (guarded && value <= low) title = "Friends are stopped";
  else if (guarded && value <= high) title = "Some friends are stopped";

  let note = `Friends stop at ${high}%`;
  if (!codes) note = `New codes stop at ${high}%`;
  else if (!guarded) note = "Your codes don't stop on this";
  else if (guarded < codes) note = `${guarded} of ${codes} codes stop on this`;
  else if (low !== high) note = `Friends stop at ${low}% to ${high}%`;

  return (
    <section className="tile quota" style={{ gridArea: "quota" }}>
      <div className="head">
        <h2 title={source}>
          Your plan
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
      {quota ? (
        <>
          {!data.lendingEnabled && <p className="muted mt-1">Sharing is paused, so nobody else can use this right now.</p>}
          <Windows data={data} providerId={tool.id} quota={quota} now={now} />
        </>
      ) : (
        <>
          <div className="mt-2 flex items-end justify-between gap-3">
            <div className="num">
              {known === null ? "?" : value}
              <small>%</small>
            </div>
            <div className="text-right">
              <p style={{ fontWeight: 500 }}>{title}</p>
              <p className="muted">{note}</p>
            </div>
          </div>
          <QuotaStrip value={value} low={low} high={high} onChange={change} />
        </>
      )}
    </section>
  );
}
