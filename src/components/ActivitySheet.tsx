import type { ActivityFilter } from "../lib/history";
import type { DashboardSnapshot } from "../types";
import { Sheet } from "./ui";

/** Every turn friends ran here, what was wasted, and what was blocked. */
export function ActivitySheet({ onClose }: { data: DashboardSnapshot; now: number; filter: ActivityFilter; onClose: () => void }) {
  return <Sheet title="Activity" onClose={onClose}>Activity</Sheet>;
}
