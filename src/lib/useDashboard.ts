import { useCallback, useEffect, useRef, useState } from "react";
import type { DashboardSnapshot } from "../types";
import { api, explain } from "./api";

const POLL_MS = 4000;
const CLOCK_MS = 15_000;
const KEEP_TURNS = 12;

interface Seen {
  turns: number;
  cost: number;
  tokens: number;
  windowStartedAt: string;
  unit: "usd" | "tokens";
  sizes: number[];
}

/** Relative size of the turns finished while the window has been open. The backend keeps totals only. */
export type TurnHistory = Record<string, number[]>;

export function useDashboard() {
  const [data, setData] = useState<DashboardSnapshot | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [history, setHistory] = useState<TurnHistory>({});
  const [offline, setOffline] = useState<string | null>(null);
  const seen = useRef(new Map<string, Seen>());
  const latest = useRef(0);

  /** Resolves to the new state, or null when the backend did not answer. */
  const refresh = useCallback(async (): Promise<DashboardSnapshot | null> => {
    const request = ++latest.current;
    try {
      const snapshot = await api.dashboard();
      // A slower, older answer must not overwrite a newer one.
      if (request !== latest.current) return snapshot;
      if (recordTurns(snapshot, seen.current)) {
        setHistory(Object.fromEntries([...seen.current].map(([id, s]) => [id, s.sizes])));
      }
      setData(snapshot);
      setNow(Date.now());
      setOffline(null);
      return snapshot;
    } catch (error) {
      if (request === latest.current) setOffline(explain(error));
      return null;
    }
  }, []);

  // Chained polling so slow backend replies never stack overlapping requests.
  useEffect(() => {
    let stopped = false;
    let timer: number | undefined;
    const poll = async () => {
      await refresh();
      if (!stopped) timer = window.setTimeout(() => void poll(), POLL_MS);
    };
    void poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [refresh]);

  // Keep countdown timers ticking even when the backend is offline.
  useEffect(() => {
    const clock = window.setInterval(() => setNow(Date.now()), CLOCK_MS);
    return () => clearInterval(clock);
  }, []);

  return { data, now, history, offline, refresh };
}

function recordTurns(snapshot: DashboardSnapshot, seen: Map<string, Seen>): boolean {
  let changed = false;
  const liveIds = new Set<string>();
  for (const { id, usage } of snapshot.issuedGrants) {
    liveIds.add(id);
    const before = seen.get(id);
    const unit: "usd" | "tokens" = usage.usedCostUsd > 0 ? "usd" : "tokens";
    const sameUnit = !before || before.unit === unit;
    const next: Seen = {
      turns: usage.turns,
      cost: usage.usedCostUsd,
      tokens: usage.usedTokens,
      windowStartedAt: usage.windowStartedAt,
      unit,
      sizes: sameUnit ? (before?.sizes ?? []) : [],
    };
    if (before) {
      const reset = usage.windowStartedAt !== before.windowStartedAt || usage.turns < before.turns;
      const turns = usage.turns - (reset ? 0 : before.turns);
      const cost = usage.usedCostUsd - (reset ? 0 : before.cost);
      const tokens = usage.usedTokens - (reset ? 0 : before.tokens);
      if (turns > 0) {
        const delta = unit === "usd" ? Math.max(0, cost) : Math.max(0, tokens / 1_000_000);
        const size = delta / turns;
        next.sizes = [...next.sizes, ...Array<number>(Math.min(turns, KEEP_TURNS)).fill(size)].slice(-KEEP_TURNS);
        changed = true;
      }
    }
    seen.set(id, next);
  }
  for (const id of [...seen.keys()]) {
    if (!liveIds.has(id)) {
      seen.delete(id);
      changed = true;
    }
  }
  return changed;
}
