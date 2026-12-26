import { useEffect, useRef, useState } from "react";
import { explain } from "../lib/api";

type Page = Pick<Document, "hidden" | "addEventListener" | "removeEventListener">;

/** Runs `task` now and again `ms` after it finishes: never two at once, and not while the window is hidden. */
export function startPolling(task: () => Promise<void>, ms: number, page: Page = document): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let busy = false;
  let stopped = false;
  const run = async () => {
    if (busy || stopped || page.hidden) return;
    clearTimeout(timer);
    busy = true;
    try {
      await task();
    } finally {
      busy = false;
      if (!stopped) timer = setTimeout(() => void run(), ms);
    }
  };
  const shown = () => void run();
  page.addEventListener("visibilitychange", shown);
  void run();
  return () => {
    stopped = true;
    clearTimeout(timer);
    page.removeEventListener("visibilitychange", shown);
  };
}

interface Polled<T> {
  value: T | null;
  /** The key `value` was loaded for. */
  key: string;
}

/**
 * Keeps asking for `load()`. The last answer stays while a new `key` loads, and answers for an old key are
 * dropped. `merge` takes a later answer for the same key into the one before.
 */
export function usePolled<T>(key: string, load: () => Promise<T>, ms: number, merge?: (old: T, next: T) => T) {
  const [state, setState] = useState<Polled<T>>({ value: null, key: "" });
  const [error, setError] = useState<{ text: string; key: string } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const current = useRef(key);
  current.current = key;

  useEffect(() => {
    let alive = true;
    const stop = startPolling(async () => {
      try {
        const next = await load();
        if (!alive) return;
        setState((old) => ({ key, value: old.key === key && old.value !== null && merge ? merge(old.value, next) : next }));
        setError(null);
      } catch (failure) {
        if (alive) setError({ text: explain(failure), key });
      }
    }, ms);
    return () => {
      alive = false;
      stop();
    };
    // `load` and `merge` say the same thing for as long as `key` does.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, attempt, ms]);

  return {
    value: state.value,
    /** `value` is still the answer to an earlier question. */
    stale: state.key !== key,
    error: error?.key === key ? error.text : null,
    retry: () => {
      setError(null);
      setAttempt((n) => n + 1);
    },
    /** Changes the answer in hand, unless the question has moved on since `forKey`. */
    update: (forKey: string, change: (value: T) => T) => {
      if (current.current !== forKey) return;
      setState((old) => (old.key === forKey && old.value !== null ? { key: forKey, value: change(old.value) } : old));
    },
  };
}

/** The time, ticking every second while something on screen is counting. */
export function useTicking(ticking: boolean, otherwise: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ticking]);
  return ticking ? Math.max(now, otherwise) : otherwise;
}
