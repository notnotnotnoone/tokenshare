import type { ActivityFilter } from "../lib/history";
import type { DashboardSnapshot } from "../types";

/** The latest turns on the board, and what was wasted this week. */
export function ActivityTile({ onOpen }: { data: DashboardSnapshot; now: number; onOpen: (filter: ActivityFilter) => void }) {
  return (
    <section className="tile" style={{ gridArea: "activity" }}>
      <div className="head">
        <h2>Activity</h2>
        <button type="button" className="btn" onClick={() => onOpen({})}>
          Open
        </button>
      </div>
    </section>
  );
}
