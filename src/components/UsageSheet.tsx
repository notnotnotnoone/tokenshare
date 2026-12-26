import { useState } from "react";
import type { ActivityFilter } from "../lib/history";
import type { DashboardSnapshot } from "../types";
import { plansOf } from "../usage/plans";
import { UsageChart } from "../usage/UsageChart";
import { useUsage } from "../usage/useUsage";
import { Options, Sheet } from "./ui";

/** Who used a plan over time, from a year down to two minutes. */
export function UsageSheet({ data, providerId, onTurns, onClose }: {
  data: DashboardSnapshot;
  /** The plan to start on, or null for the first one. */
  providerId: string | null;
  /** Shows the turns behind a bar. */
  onTurns: (filter: ActivityFilter) => void;
  onClose: () => void;
}) {
  const plans = plansOf(data);
  const [picked, setPicked] = useState(providerId);
  const plan = plans.find((one) => one.id === picked)?.id ?? plans[0]?.id ?? null;
  const { usage, version, failed, want, retry } = useUsage(plan);
  const empty = plan === null || (!!usage && usage.since === null && !usage.running.length);

  return (
    <Sheet title="Usage" onClose={onClose}>
      <div className="usage">
        {usage && !empty ? (
          <UsageChart key={plan} usage={usage} version={version} onWant={want} onOpen={(filter) => onTurns({ ...filter, providerId: plan })} />
        ) : (
          <div className="usage-blank" role="status">
            {failed ? (
              <>
                <p>Couldn't load your usage.</p>
                <button type="button" className="btn solid" onClick={retry}>
                  Try again
                </button>
              </>
            ) : empty ? (
              <>
                <p>Nothing recorded yet.</p>
                <p className="muted">Usage shows up here once a friend runs something on your plan.</p>
              </>
            ) : (
              <p className="muted">Loading usage</p>
            )}
          </div>
        )}
        <div className="usage-corner">
          {plans.length > 1 && <Options label="Plan" className="usage-plans" value={plan ?? ""} options={plans.map((one) => ({ value: one.id, label: one.name }))} onChange={setPicked} />}
          <button type="button" className="usage-btn" data-first onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </Sheet>
  );
}
