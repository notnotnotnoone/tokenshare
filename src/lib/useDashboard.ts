import { useCallback, useEffect, useRef, useState } from "react";
import type { DashboardSnapshot } from "../types";
import { api, explain } from "./api";

const POLL_MS = 4000;
const KEEP_TURNS = 12;

interface Seen {
  turns: number;
  cost: number;
  tokens: number;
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

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [refresh]);

  return { data, now, history, offline, refresh };
}

function recordTurns(snapshot: DashboardSnapshot, seen: Map<string, Seen>): boolean {
  let changed = false;
  for (const { id, usage } of snapshot.issuedGrants) {
    const before = seen.get(id);
    const next: Seen = { turns: usage.turns, cost: usage.usedCostUsd, tokens: usage.usedTokens, sizes: before?.sizes ?? [] };
    if (before) {
      const reset = usage.turns < before.turns;
      const turns = usage.turns - (reset ? 0 : before.turns);
      const cost = usage.usedCostUsd - (reset ? 0 : before.cost);
      const tokens = usage.usedTokens - (reset ? 0 : before.tokens);
      if (turns > 0) {
        const size = (cost > 0 ? cost : tokens / 1_000_000) / turns;
        next.sizes = [...next.sizes, ...Array<number>(Math.min(turns, KEEP_TURNS)).fill(size)].slice(-KEEP_TURNS);
        changed = true;
      }
    }
    seen.set(id, next);
  }
  return changed;
}
