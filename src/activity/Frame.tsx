// The parts every look-back sheet has: a title with a way out, a failure with a way back, and a loading shape.
import type { ReactNode } from "react";
import { Problem } from "../components/ui";

export function Head({ title, note, onClose, children }: { title: string; note?: string; onClose: () => void; children?: ReactNode }) {
  return (
    <header className="back-head">
      <div className="grow">
        <h2>{title}</h2>
        {note && <p className="muted">{note}</p>}
      </div>
      {children}
      <button type="button" className="btn" data-first onClick={onClose}>
        Close
      </button>
    </header>
  );
}

export function Failed({ error, onRetry }: { error: string; onRetry: () => void }) {
  return (
    <div className="back-failed">
      <Problem>{error}</Problem>
      <button type="button" className="btn" onClick={onRetry}>
        Try again
      </button>
    </div>
  );
}

export function Loading({ rows }: { rows: number }) {
  return (
    <div role="status">
      <span className="sr-only">Loading</span>
      <div className="back-ghost" aria-hidden="true">
        {Array.from({ length: rows }, (_, i) => (
          <i key={i} />
        ))}
      </div>
    </div>
  );
}

/** Countable bars, the first `lit` of them filled. */
export function Bars({ count, lit, className = "" }: { count: number; lit: number; className?: string }) {
  return (
    <span className={`back-bars ${className}`} aria-hidden="true">
      {Array.from({ length: count }, (_, i) => (
        <i key={i} className={i < lit ? "lit" : ""} />
      ))}
    </span>
  );
}
