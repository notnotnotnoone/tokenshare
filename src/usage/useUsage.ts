import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import { LIVE_EVERY, UsageStore, type Usage } from "./store";

/** One plan's usage, refreshed every couple of seconds while the window can be seen. */
export function useUsage(providerId: string | null) {
  const [state, setState] = useState<{ usage: Usage | null; version: number; failed: boolean; providerId: string | null }>({ usage: null, version: 0, failed: false, providerId: null });
  const store = useRef<UsageStore | null>(null);

  useEffect(() => {
    if (providerId === null) return;
    const made: UsageStore = new UsageStore(providerId, api.usage, () => setState({ usage: made.data, version: made.version, failed: made.failed, providerId }));
    store.current = made;
    const tick = () => {
      if (!document.hidden) void made.tick();
    };
    tick();
    const timer = window.setInterval(tick, LIVE_EVERY);
    document.addEventListener("visibilitychange", tick);
    return () => {
      made.close();
      store.current = null;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [providerId]);

  const want = useCallback((span: [number, number] | null) => store.current?.want(span?.[0] ?? null, span?.[1]), []);
  const retry = useCallback(() => void store.current?.retry(), []);
  // What was loaded for another plan is never shown under this one.
  const current = state.providerId === providerId;
  return { usage: current ? state.usage : null, version: state.version, failed: current && state.failed, want, retry };
}
