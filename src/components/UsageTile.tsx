import { useEffect, useState } from "react";
import { api } from "../lib/api";
import type { DashboardSnapshot, UsageRows } from "../types";
import { DAY } from "../usage/levels";
import { plansOf } from "../usage/plans";
import { summarize, type Summary } from "../usage/tile";

const EVERY = 30_000;

interface Shown extends Summary {
  id: string;
  name: string;
  since: number | null;
}

/** The last day of use on the board, in flat bars. Opens the full chart. */
export function UsageTile({ data, onOpen }: { data: DashboardSnapshot; now: number; onOpen: (providerId: string | null) => void }) {
  const plans = plansOf(data);
  const key = plans.map((plan) => plan.id).join();
  const [shown, setShown] = useState<Shown | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const ids = key ? key.split(",") : [];
    let busy = false;
    let loaded = 0;
    let gone = false;
    const load = async () => {
      if (busy || document.hidden || !ids.length || Date.now() - loaded < EVERY - 1000) return;
      busy = true;
      try {
        const now = Date.now();
        const replies: UsageRows[] = await Promise.all(ids.map((providerId) => api.usage({ providerId, from: now - DAY, to: now, detail: "fine" })));
        loaded = now;
        // The plan that was used most.
        const [best] = replies.map((reply) => ({ ...summarize(reply, now), id: reply.providerId, name: "", since: reply.since })).sort((a, b) => b.used - a.used);
        if (!gone) {
          setShown(best);
          setFailed(false);
        }
      } catch {
        if (!gone) setFailed(true);
      }
      busy = false;
    };
    void load();
    const timer = window.setInterval(() => void load(), EVERY);
    const look = () => void load();
    document.addEventListener("visibilitychange", look);
    return () => {
      gone = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", look);
    };
  }, [key]);

  const name = plans.length > 1 ? plans.find((plan) => plan.id === shown?.id)?.name : undefined;
  const nothing = !plans.length || (shown !== null && shown.since === null);
  const line = nothing
    ? "Nothing recorded yet. It shows up once a friend runs something."
    : shown
      ? shown.line
      : failed
        ? "Couldn't load your usage."
        : "Loading usage";
  const width = 10;

  return (
    <button type="button" className="tile usage-tile" style={{ gridArea: "usage" }} onClick={() => onOpen(shown?.id ?? null)}>
      <span className="head">
        <span className="usage-tile-title">{name ? `Usage, ${name}` : "Usage"}</span>
        <span className="muted">Last 24 hours</span>
      </span>
      <svg className="usage-tile-bars" viewBox="0 0 480 100" preserveAspectRatio="none" aria-hidden="true">
        {(shown?.bars ?? Array.from({ length: 48 }, () => null)).map((bar, i) => {
          if (!bar || nothing) return <rect key={i} className="ghost-bar" x={i * width + 1.5} y={88} width={7} height={12} rx={1.5} />;
          if (bar.noData) return <rect key={i} className="no-data" x={i * width + 1.5} y={94} width={7} height={6} rx={1.5} />;
          let top = 100;
          return (
            <g key={i}>
              <rect className="floor-bar" x={i * width + 1.5} y={98} width={7} height={2} />
              {shown!.slots.map((slot, k) => {
                const height = bar.amounts[k] > 0 ? Math.max(3, (bar.amounts[k] / shown!.most) * 96) : 0;
                if (!height) return null;
                top -= height;
                return <rect key={slot.key} x={i * width + 1.5} y={Math.max(0, top)} width={7} height={height} style={{ fill: slot.color }} />;
              })}
            </g>
          );
        })}
      </svg>
      <span className="usage-tile-line">{line}</span>
    </button>
  );
}
