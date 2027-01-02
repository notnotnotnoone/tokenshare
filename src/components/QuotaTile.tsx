import { useEffect, useRef, useState, type CSSProperties } from "react";
import { clientLog } from "../lib/log";
import { countdown, floorRange, isQuotaStale, isRefused, percentText, planWindow, quotaTools, readBy, readByShort, remainingOn, windowName } from "../lib/model";
import { lastsText, limitBars, limitsNow, linkedPromises, promiseWarning, totalOf, type Bar, type LimitNow } from "../lib/promised";
import type { DashboardSnapshot, ProviderQuota } from "../types";
import { Options } from "./ui";
import { limitsFor, pct, toolOf } from "../lib/share";

const log = clientLog("quota-tile");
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

function WindowRow({ limit, stale, now, first }: { limit: LimitNow; stale: boolean; now: number; first?: boolean }) {
  const { kind, left, fresh, pastReset, resetsAt, promises, pace } = limit;
  let reset = "";
  if (stale && pastReset) reset = "Stale — refresh in T3 Code";
  else if (resetsAt !== null) reset = fresh ? "Just reset" : `Resets in ${countdown(resetsAt - now)}`;
  const bars: Bar[] = left === null ? Array.from({ length: BARS }, () => ({ kind: "used" })) : limitBars(left, promises, BARS);

  return (
    <div className={`window-row ${first ? "first" : ""}`}>
      <span className={`num ${left === null ? "muted" : ""}`}>
        {left === null ? "?" : left > 0 && left < 1 ? "<1" : left}
        {left !== null && <small>%</small>}
      </span>
      <h3>{kind === "session" ? "5-hour limit" : "Weekly limit"} left</h3>
      <span className="muted">{reset}</span>
      <div className="meter" aria-hidden="true">
        {bars.map((bar, i) => (
          <i key={i} className={bar.kind} style={left === null ? { opacity: 0.35 } : "color" in bar ? bar.color : undefined} />
        ))}
      </div>
      {left !== null && !stale && !fresh && <p className={`lasts ${pace?.status === "runsOut" ? "soon" : ""}`}>{lastsText(pace, resetsAt, now)}</p>}
      {promises.length > 0 && <span className="sr-only">Promised: {promises.map((one) => `${one.name} ${percentText(one.points)}`).join(", ")}.</span>}
    </div>
  );
}

/** Nothing you share works while a limit is empty. With two empty, it's the later reset that brings it back. */
function emptyText(data: DashboardSnapshot, providerId: string, limits: LimitNow[], now: number): string | null {
  const sharing = data.issuedGrants.some((g) => !g.revoked && !isRefused(g) && g.localProviderId === providerId && !(g.policy.expiresAt && Date.parse(g.policy.expiresAt) <= now));
  const empty = limits.filter((l) => l.left !== null && l.left <= 0).sort((a, b) => (b.resetsAt ?? 0) - (a.resetsAt ?? 0))[0];
  if (!empty || !sharing) return null;
  return `Your ${windowName(empty.kind)} is used up, so nothing you shared works ${empty.resetsAt ? `for another ${countdown(empty.resetsAt - now)}` : "until it resets"}.`;
}

function Windows({ data, providerId, quota, stale, now, onSplit }: { data: DashboardSnapshot; providerId: string; quota: ProviderQuota; stale: boolean; now: number; onSplit: () => void }) {
  const tool = toolOf(data.localProviders.find((p) => p.id === providerId)?.kind);
  const own = limitsNow(data, providerId, quota, stale, now);
  const limits = tool ? own.map((limit) => ({ ...limit, promises: linkedPromises(data, providerId, tool, limit.kind, now) })) : own;
  const monthly = tool === "opencode" ? limitsFor(tool, quota, now).find((l) => l.id === "monthly" && l.left !== null) : undefined;
  const monthlyPromises = monthly ? linkedPromises(data, providerId, "opencode", "monthly", now) : [];
  const others = quota.windows.filter((w) => !(monthly && w.id === "go_monthly") && !limits.some(({ kind }) => planWindow(quota, kind) === w));
  const { high, guarded } = floorRange(data, providerId, now);
  // Warnings stick to what was actually shared on that limit, not to converted amounts.
  const warnings = own.flatMap(({ kind, left, ...l }) => (left === null ? [] : (promiseWarning({ window: kind, left, ...l }, now)?.text ?? [])));
  const warning = emptyText(data, providerId, limits, now) ?? warnings.join(" ");
  // One color a person, whichever limit it is on.
  const names = new Map<string, { color: CSSProperties; amounts: string[] }>();
  for (const { name, color, points } of tool ? linkedPromises(data, providerId, tool, "weekly", now) : []) {
    names.set(name, { color, amounts: [`${pct(points)} of your week`] });
  }
  const short = limits.find((l) => l.left !== null && totalOf(l.promises) > l.left)?.promises[0];
  const quotaError = data.quotaErrors?.[providerId];

  return (
    <div className="windows">
      {limits.map((limit, i) => (
        <WindowRow key={limit.kind} first={i === 0} limit={limit} stale={stale} now={now} />
      ))}
      {monthly && (
        <div className="window-row">
          <span className="num">
            {Math.round(monthly.left!)}
            <small>%</small>
          </span>
          <h3>Monthly limit left</h3>
          <span className="muted">{monthly.resetsAt ? `Resets in ${countdown(monthly.resetsAt - now)}` : ""}</span>
          <div className="meter" aria-hidden="true">
            {limitBars(monthly.left!, monthlyPromises, BARS).map((bar, i) => (
              <i key={i} className={bar.kind} style={"color" in bar ? bar.color : undefined} />
            ))}
          </div>
        </div>
      )}
      {warning && (
        <p className="drained" role="status">
          {warning}
        </p>
      )}
      {stale && (
        <p className="muted text-[12px]" role="status">
          Reading is stale — open T3 Code to refresh.
        </p>
      )}
      {quotaError && (
        <p className="muted text-[12px]" role="status">
          Couldn't refresh quota: {quotaError}
        </p>
      )}
      <div className="flex items-end justify-between gap-3">
        <p className="legend">
          <span>
            <i className="key yours" />
            Yours
          </span>
          {[...names].map(([name, { color, amounts }]) => (
            <span key={name} title={`${name} can still use this much. It isn't set aside, so your own use can run into it.`}>
              <i className="key promised" style={color} />
              {name} can use {amounts.join(", ")}
            </span>
          ))}
          {short && (
            <span>
              <i className="key short" style={short.color} />
              Promised, but used
            </span>
          )}
          {!stale &&
            others
              .filter((w) => !w.resetsAt || Date.parse(w.resetsAt) > now)
              .map((w) => (
                <span key={w.id}>
                  {w.label.replace(/^.*· /, "")} {Math.max(0, Math.round(100 - w.usedPercent))}% left
                </span>
              ))}
          {guarded > 0 && <span>Some friends stop at {high}%</span>}
        </p>
        <button type="button" className="btn flex-none" onClick={onSplit}>
          Where did it go?
        </button>
      </div>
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
  const quota = tool ? data.providerQuotas[tool.id] : undefined;
  const stale = quota ? isQuotaStale(quota, now) : false;
  const lastState = useRef("");
  useEffect(() => {
    if (!tool) return;
    const windows = quota?.windows.map((w) => `${w.id}:${w.usedPercent}%`).join(",") ?? "manual";
    const err = data.quotaErrors?.[tool.id] ?? "";
    const sig = `${tool.id}|${quota?.source ?? "manual"}|stale=${stale}|rem=${quota?.remainingPct ?? data.lenderRemainingPct ?? "null"}|${windows}|err=${err}`;
    if (sig !== lastState.current) {
      lastState.current = sig;
      log.info("Quota tile state", { tool: tool.id, source: quota?.source ?? "manual", stale, remaining: quota?.remainingPct ?? data.lenderRemainingPct, windows, error: err || undefined });
    }
  }, [tool?.id, quota, stale, data.lenderRemainingPct, data.quotaErrors]);
  if (!tool) return null;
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
          <Windows data={data} providerId={tool.id} quota={quota} stale={stale} now={now} onSplit={() => onSplit(tool.id)} />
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
          {data.quotaErrors?.[tool.id] && <p className="mt-2" style={{ color: "var(--bad)" }}>{data.quotaErrors[tool.id]}</p>}
        </>
      )}
    </section>
  );
}
