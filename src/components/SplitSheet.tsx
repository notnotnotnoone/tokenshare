import type { ActivityFilter } from "../lib/history";
import type { DashboardSnapshot } from "../types";
import { Sheet } from "./ui";

/** Where the 5-hour and weekly limits of one plan went, by person. */
export function SplitSheet({ onClose }: {
  data: DashboardSnapshot;
  now: number;
  providerId: string;
  /** Shows the turns behind one person's part. */
  onTurns: (filter: ActivityFilter) => void;
  onClose: () => void;
}) {
  return <Sheet title="Where did my limit go?" onClose={onClose}>Split</Sheet>;
}
