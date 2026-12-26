import type { ActivityFilter } from "../lib/history";
import type { DashboardSnapshot } from "../types";
import { Sheet } from "./ui";

/** Who used a plan over time, from a year down to two minutes. */
export function UsageSheet({ onClose }: {
  data: DashboardSnapshot;
  /** The plan to start on, or null for the first one. */
  providerId: string | null;
  /** Shows the turns behind a bar. */
  onTurns: (filter: ActivityFilter) => void;
  onClose: () => void;
}) {
  return <Sheet title="Usage" onClose={onClose}>Usage</Sheet>;
}
