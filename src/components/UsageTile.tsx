import { useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import { clientLog } from "../lib/log";
import type { DashboardSnapshot, UsageRows } from "../types";
import { DAY } from "../usage/levels";
import { plansOf } from "../usage/plans";
import { summarize, type Summary } from "../usage/tile";
import { TilePicture } from "../usage/TilePicture";
import { Options } from "./ui";

const log = clientLog("usage-tile");
const EVERY = 30_000;
const VIEW_KEY = "tokenshare.usage-tile";

function savedFlat(): boolean {
  try {
    return localStorage.getItem(VIEW_KEY) !== "3d";
  } catch {
    return true;
  }
}

interface Shown extends Summary {
  id: string;
  name: string;
  since: number | null;
}

/** The last day of use on the board, in 3D or flat. Opens the full chart. */
export function UsageTile({ data, onOpen }: { data: DashboardSnapshot; now: number; onOpen: (providerId: string | null) => void }) {
  const plans = plansOf(data);
  const key = plans.map((plan) => plan.id).join();
  const [shown, setShown] = useState<Shown | null>(null);
  const [failed, setFailed] = useState(false);
  const [flat, setFlat] = useState(savedFlat);
  const [canDraw3d, setCanDraw3d] = useState(true);
  const lastLog = useRef("");

  useEffect(() => {
    const ids = key ? key.split(",") : [];
    setShown((prev) => (prev && ids.includes(prev.id) ? prev : null));
    let busy = false;
    let loaded = 0;
    let gone = false;
    const load = async () => {
      if (busy || document.hidden || !ids.length || Date.now() - loaded < EVERY - 1000) return;
      busy = true;
      try {
        const now = Date.now();
        const settled = await Promise.allSettled(ids.map((providerId) => api.usage({ providerId, from: now - DAY, to: now, detail: "fine", limit: "session" })));
        const replies: UsageRows[] = [];
        for (const outcome of settled) {
          if (outcome.status === "fulfilled") replies.push(outcome.value);
          else log.warn("Usage tile plan load failed", { plans: key }, outcome.reason);
        }
        if (!replies.length) throw new Error("All usage loads failed");
        loaded = now;
        // Prefer plans with meaningful usage in the window; only compare raw `used` when units match.
        const summaries = replies.map((reply) => ({
          ...summarize(reply, now),
          id: reply.providerId,
          name: "",
          since: reply.since,
          unit: reply.unit,
          limit: reply.limit,
          rowCount: reply.rows.length,
          readAt: reply.readAt,
        }));
        const [best] = summaries.sort((a, b) => {
          const aHas = a.used >= (a.unit === "usd" ? 0.005 : 0.05) ? 1 : 0;
          const bHas = b.used >= (b.unit === "usd" ? 0.005 : 0.05) ? 1 : 0;
          if (aHas !== bHas) return bHas - aHas;
          const aFresh = a.readAt !== null && now - a.readAt <= 15 * 60_000 ? 1 : 0;
          const bFresh = b.readAt !== null && now - b.readAt <= 15 * 60_000 ? 1 : 0;
          if (aFresh !== bFresh) return bFresh - aFresh;
          if (a.unit !== b.unit) return a.unit === "percent" ? -1 : 1;
          return b.used - a.used;
        });
        const sig = summaries.map((s) => `${s.id}:${s.unit}:${s.limit}:${s.used.toFixed(2)}:${s.rowCount}:${s.readAt ?? "null"}`).join("|");
        if (!gone) {
          if (sig !== lastLog.current) {
            lastLog.current = sig;
            log.info("Usage tile updated", { picked: best?.id, unit: best?.unit, limit: best?.limit, used: best?.used.toFixed(2), most: best?.most.toFixed(2), summary: sig });
          }
          setShown(best);
          setFailed(false);
        }
      } catch (error) {
        log.warn("Usage tile load failed", { plans: key }, error);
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
  // With nothing to show, the flat outline stands in for either.
  const glass = !flat && canDraw3d && shown !== null && !nothing;

  function pickView(view: "3d" | "2d") {
    log.info("Usage tile view changed", { view });
    setFlat(view === "2d");
    try {
      localStorage.setItem(VIEW_KEY, view);
    } catch {
      // It lasts until the window closes.
    }
  }

  return (
    <section className="tile usage-tile" style={{ gridArea: "usage" }}>
      <div className="head">
        <button type="button" className="usage-tile-title" onClick={() => onOpen(shown?.id ?? null)}>
          {name ? `Usage, ${name}` : "Usage"}
        </button>
        <span className="muted">Last 24 hours</span>
        {canDraw3d && !nothing && (
          <Options
            className="seg"
            label="How to draw it"
            value={flat ? "2d" : "3d"}
            onChange={pickView}
            options={[
              { value: "3d", label: "3D" },
              { value: "2d", label: "2D" },
            ]}
          />
        )}
      </div>
      {glass ? (
        <TilePicture
          shown={shown}
          onFail={() => {
            log.warn("Usage tile 3D renderer failed, falling back to 2D");
            setCanDraw3d(false);
          }}
        />
      ) : (
        <svg className="usage-tile-bars" viewBox="0 0 480 100" preserveAspectRatio="none" aria-hidden="true">
          {(shown?.bars ?? Array.from({ length: 48 }, () => null)).map((bar, i) => {
            if (!bar || nothing) return <rect key={i} className="ghost-bar" x={i * width + 1.5} y={88} width={7} height={12} rx={1.5} />;
            if (bar.noData) return <rect key={i} className="no-data" x={i * width + 1.5} y={94} width={7} height={6} rx={1.5} />;
            let top = 100;
            return (
              <g key={i}>
                <rect className="floor-bar" x={i * width + 1.5} y={98} width={7} height={2} />
                {shown!.slots.map((slot, k) => {
                  const rawHeight = bar.amounts[k] > 0 && shown!.most > 0 ? Math.max(3, (bar.amounts[k] / shown!.most) * 96) : 0;
                  const height = Math.min(top, rawHeight);
                  if (height <= 0) return null;
                  top -= height;
                  return <rect key={slot.key} x={i * width + 1.5} y={top} width={7} height={height} style={{ fill: slot.color }} />;
                })}
              </g>
            );
          })}
        </svg>
      )}
      <span className="usage-tile-line">{line}</span>
    </section>
  );
}
