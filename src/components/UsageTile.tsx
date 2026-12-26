import type { DashboardSnapshot } from "../types";

/** The last day of use on the board, in flat bars. Opens the full chart. */
export function UsageTile({ onOpen }: { data: DashboardSnapshot; now: number; onOpen: (providerId: string | null) => void }) {
  return (
    <section className="tile" style={{ gridArea: "usage" }}>
      <div className="head">
        <h2>Usage</h2>
        <button type="button" className="btn" onClick={() => onOpen(null)}>
          Open
        </button>
      </div>
    </section>
  );
}
