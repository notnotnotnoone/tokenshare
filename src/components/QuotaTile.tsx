import { useEffect, useRef, useState, type CSSProperties } from "react";
import { countdown, floorRange, isQuotaStale, isRefused, percentText, planWindow, quotaTools, readBy, readByShort, remainingOn, windowName } from "../lib/model";
import type { DashboardSnapshot, PlanWindow, ProviderQuota, QuotaWindow } from "../types";
import { Options } from "./ui";

const BARS = 50;

export function QuotaStrip({
  value,
  low,
  high,
  unknown,
  onChange,
}: {
  value: number;
  low: number;
  high: number;
  /** True when the user hasn't set a manual value yet. */
  unknown?: boolean;
  /** Left out when the value is measured, which makes the strip a plain meter. */
  onChange?: (value: number) => void;
}) {
  const tone = (i: number) => {
    if (unknown) return "";
    const at = (i * 100) / BARS;
    if (at >= value) return "";
    if (at < low) return "kept";
    return at < high ? "some" : "open";
  };
  return (
    <>
      <div className={`strip ${unknown ? "unknown" : ""}`} style={{ "--p": (unknown ? 50 : value) / 100 } as CSSProperties}>
        {Array.from({ length: BARS }, (_, i) => (
          <i key={i} className={tone(i)} style={{ "--i": i } as CSSProperties} />
        ))}
        {onChange && (
          <input
            type="range"
            min={0}
            max={100}
            value={unknown ? 50 : value}
            aria-label="How much of your own plan is left"
            aria-valuetext={unknown ? "Not set yet" : `${value}% left`}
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
    if (g.revoked || isRefused(g) || g.localProviderId !== providerId || share?.window !== window) return sum;
    if (g.policy.expiresAt && Date.parse(g.policy.expiresAt) <= now) return sum;
    const current = !g.usage.planResetsAt || Date.parse(g.usage.planResetsAt) > now;
    return sum + Math.max(0, share.percent - (current ? (g.usage.planUsedPct ?? 0) : 0));
  }, 0);
}

function windowLeft(w: QuotaWindow, stale: boolean, now: number): { left: number | null; fresh: boolean; pastReset: boolean; resetsAt: number | null } {
  const resetsAt = w.resetsAt ? Date.parse(w.resetsAt) : null;
  const pastReset = resetsAt !== null && resetsAt <= now;
  // Never assume 100% full from an old, unverified reading after a reset time has passed.
  const fresh = !stale && pastReset;
  const left = stale && pastReset ? null : fresh ? 100 : Math.max(0, Math.round(100 - w.usedPercent));
  return { left, fresh, pastReset, resetsAt };
}

function WindowRow({ window: w, name, promised, stale, now, first }: { window: QuotaWindow; name: string; promised: number; stale: boolean; now: number; first?: boolean }) {
  const { left, fresh, pastReset, resetsAt } = windowLeft(w, stale, now);
  const shared = left === null ? 0 : Math.min(left, promised);
  let reset = "";
  if (stale && pastReset) reset = "Stale — refresh in T3 Code";
  else if (resetsAt !== null) reset = fresh ? "Just reset" : `Resets in ${countdown(resetsAt - now)}`;

  return (
    <div className={`window-row ${first ? "first" : ""}`}>
      <span className={`num ${left === null ? "muted" : ""}`}>
        {left === null ? "?" : left}
        {left !== null && <small>%</small>}
      </span>
      <h3>{name} left</h3>
      <span className="muted">{reset}</span>
      <div className="meter" aria-hidden="true">
        {Array.from({ length: BARS }, (_, i) => {
          const at = (i * 100) / BARS;
          if (left === null) return <i key={i} />;
          return <i key={i} className={at >= left ? (at < promised ? "short" : "") : at >= left - shared ? "promised" : "yours"} />;
        })}
      </div>
      {promised > 0 && left !== null && <span className="sr-only">{Math.round(shared)}% of it is promised to others.</span>}
    </div>
  );
}

/** Says so when you've promised more than is left or your own use has eaten into what you shared. */
function drainedText(data: DashboardSnapshot, providerId: string, quota: ProviderQuota, promised: Record<PlanWindow, number>, stale: boolean, now: number): string | null {
  const kinds: PlanWindow[] = ["session", "weekly"];
  const limits = kinds.flatMap((kind) => {
    const w = planWindow(quota, kind);
    if (!w) return [];
    const { left, resetsAt } = windowLeft(w, stale, now);
    if (left === null) return [];
    return [{ left, resetsAt, given: promised[kind], name: windowName(kind) }];
  });
  const sharing = data.issuedGrants.some((g) => !g.revoked && !isRefused(g) && g.localProviderId === providerId && !(g.policy.expiresAt && Date.parse(g.policy.expiresAt) <= now));
  // With two limits empty, it's the later reset that brings everything back.
  const empty = limits.filter((l) => l.left <= 0).sort((a, b) => (b.resetsAt ?? 0) - (a.resetsAt ?? 0))[0];
  if (empty && sharing) return `Your ${empty.name} is used up, so nothing you shared works ${empty.resetsAt ? `for another ${countdown(empty.resetsAt - now)}` : "until it resets"}.`;

  const shorts = limits.filter((l) => l.given - l.left >= 1);
  if (!shorts.length) return null;
  const messages = shorts.map((s) =>
    s.given > 100
      ? `You've promised ${percentText(s.given)} of your ${s.name}, more than is left (${percentText(s.left)}).`
      : `You're draining what you shared: ${percentText(s.given)} promised of your ${s.name}, ${percentText(s.left)} left.`,
  );
  return messages.join(" ");
}

function Windows({ data, providerId, quota, stale, now }: { data: DashboardSnapshot; providerId: string; quota: ProviderQuota; stale: boolean; now: number }) {
  const session = planWindow(quota, "session");
  const weekly = planWindow(quota, "weekly");
  const others = quota.windows.filter((w) => w !== session && w !== weekly);
  const promised = { session: promisedIn(data, providerId, "session", now), weekly: promisedIn(data, providerId, "weekly", now) };
  const { high, guarded } = floorRange(data, providerId, now);
  const amounts = [
    promised.session > 0 && `${Math.round(promised.session)}% of 5-hour`,
    promised.weekly > 0 && `${Math.round(promised.weekly)}% of weekly`,
  ].filter(Boolean);
  const sessionLeft = session ? windowLeft(session, stale, now).left : null;
  const weeklyLeft = weekly ? windowLeft(weekly, stale, now).left : null;
  const hasShort = (sessionLeft !== null && promised.session > sessionLeft) || (weeklyLeft !== null && promised.weekly > weeklyLeft);
  const drained = drainedText(data, providerId, quota, promised, stale, now);
  const quotaError = data.quotaErrors?.[providerId];

  return (
    <div className="windows">
      {session && <WindowRow first window={session} name="5-hour limit" promised={promised.session} stale={stale} now={now} />}
      {weekly && <WindowRow first={!session} window={weekly} name="Weekly limit" promised={promised.weekly} stale={stale} now={now} />}
      {drained && (
        <p className="drained" role="status">
          {drained}
        </p>
      )}
      {stale && !drained && (
        <p className="muted text-[12px]" role="status">
          Reading is stale — open T3 Code to refresh.
        </p>
      )}
      {quotaError && (
        <p className="muted text-[12px]" role="status">
          Couldn't refresh quota: {quotaError}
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
        {hasShort && (
          <span>
            <i className="key short" />
            Short
          </span>
        )}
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
  onSplit,
}: {
  data: DashboardSnapshot;
  now: number;
  /** Resolves once the value is stored and shown in `data`, or once a failure has been reported. */
  onSave: (value: number) => Promise<void>;
  /** Shows who used this plan's limits. */
  onSplit: (providerId: string) => void;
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

  const tools = quotaTools(data, now);
  const tool = tools.find((t) => t.id === picked) ?? tools[0];
  if (!tool) return null;
  const quota = data.providerQuotas[tool.id];
  const stale = quota ? isQuotaStale(quota, now) : false;
  const known = quota ? quota.remainingPct : (draft ?? remainingOn(data, tool.id));
  const value = Math.round(known ?? 50);
  const fullSource = quota ? readBy(quota, tool.displayName, now) : "Set by you, not measured";
  const shortSource = quota ? `${readByShort(quota, tool.displayName, now)}${stale ? " (stale)" : ""}` : "Set by you";
  const { low, high, codes, guarded } = floorRange(data, tool.id, now);
  const open = Math.max(0, value - low);

  let title = `${open}% open to friends`;
  if (known === null) title = "Drag to set what's left";
  else if (!data.lendingEnabled) title = "Sharing is paused";
  else if (!codes) title = "Nothing shared yet";
  else if (!guarded) title = "Nothing you share stops on this yet";
  else if (value <= low) title = "Friends are stopped";
  else if (value <= high) title = "Some friends are stopped";

  let note = `Friends stop at ${high}%`;
  if (!codes) note = `New shares stop at ${high}%`;
  else if (!guarded) note = "What you share now doesn't stop on this";
  else if (guarded < codes) note = `${guarded} of ${codes} shares stop on this`;
  else if (low !== high) note = `Friends stop at ${low}% to ${high}%`;

  return (
    <section className="tile quota" style={{ gridArea: "quota" }}>
      <div className="head">
        <div className="quota-title" title={fullSource}>
          <h2>Your plan</h2>
          <span className="muted quota-source">{shortSource}</span>
        </div>
        {tools.length > 1 &&
          (tools.length <= 3 ? (
            <Options
              className="seg -my-1 -mr-1"
              label="Which plan to show"
              value={tool.id}
              onChange={setPicked}
              options={tools.map((t) => ({ value: t.id, label: t.displayName }))}
            />
          ) : (
            <select
              className="pick -my-1"
              aria-label="Which plan to show"
              value={tool.id}
              onChange={(event) => setPicked(event.target.value)}
            >
              {tools.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.displayName}
                </option>
              ))}
            </select>
          ))}
      </div>
      {quota ? (
        <>
          {!data.lendingEnabled && <p className="muted mt-1">Sharing is paused, so nobody else can use this right now.</p>}
          <Windows data={data} providerId={tool.id} quota={quota} stale={stale} now={now} />
          <button type="button" className="btn split-open" onClick={() => onSplit(tool.id)}>
            Where did it go?
          </button>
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
          <QuotaStrip value={value} low={low} high={high} unknown={known === null} onChange={change} />
        </>
      )}
    </section>
  );
}
