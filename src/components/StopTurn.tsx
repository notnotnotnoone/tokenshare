import { useState } from "react";
import { api, explain } from "../lib/api";

/** Stops a friend's turn. It can take a few seconds for the tool to give in. */
export function StopTurn({ turnId, stopping, className = "btn danger", onError }: { turnId: string; stopping: boolean; className?: string; onError: (message: string) => void }) {
  const [pressed, setPressed] = useState<string | null>(null);
  const busy = stopping || pressed === turnId;
  return (
    <button
      type="button"
      className={className}
      disabled={busy}
      onClick={() => {
        setPressed(turnId);
        // If it had just ended there is nothing to stop, and it goes away by itself.
        api.stopTurn(turnId).catch((error: unknown) => {
          setPressed(null);
          onError(explain(error));
        });
      }}
    >
      {busy ? "Stopping..." : "Stop this turn"}
    </button>
  );
}
