import { durationText, planWindow, windowName } from "../lib/model";
import type { DashboardSnapshot, Ends, PlanWindow } from "../types";
import { Options } from "./ui";

export const HOUR = 3600;
export const DAY = 24 * HOUR;

type Pick = "reset-session" | "reset-weekly" | "never" | "custom" | number;

/** How long something is shared for, as picked. */
export interface Lasts {
  pick: Pick;
  count: string;
  unit: number;
}

export const lastsFor = (pick: Pick): Lasts => ({ pick, count: "3", unit: DAY });

/** The resets that can be waited for: a plan share's own, or for dollars any that every tool has. */
export function resetsFor(data: DashboardSnapshot, toolIds: string[], unit: PlanWindow | "usd"): PlanWindow[] {
  const kinds: PlanWindow[] = unit === "usd" ? ["session", "weekly"] : [unit];
  return kinds.filter((kind) => toolIds.length > 0 && toolIds.every((id) => planWindow(data.providerQuotas[id], kind)));
}

/** Keeps a picked reset possible when the kind of limit or the tool changes. */
export function fitLasts(value: Lasts, resets: PlanWindow[]): Lasts {
  if (value.pick !== "reset-session" && value.pick !== "reset-weekly") return value;
  if (resets.some((w) => value.pick === `reset-${w}`)) return value;
  return { ...value, pick: resets.length ? `reset-${resets[0]}` : 7 * DAY };
}

/** Null when a typed length makes no sense. */
export function endsOf({ pick, count, unit }: Lasts): Ends | null {
  if (pick === "never") return { kind: "never" };
  if (pick === "reset-session") return { kind: "reset", window: "session" };
  if (pick === "reset-weekly") return { kind: "reset", window: "weekly" };
  const secs = pick === "custom" ? Math.round(Number(count.trim() || NaN) * unit) : pick;
  return secs >= 60 && Number.isFinite(secs) ? { kind: "after", secs } : null;
}

/** "for 7 days", "until your weekly limit resets". `shared` is the limit already named beside it. */
export function endsText(ends: Ends | null, shared: PlanWindow | "usd", whose = "your"): string {
  if (!ends) return "";
  if (ends.kind === "never") return "until you end it";
  if (ends.kind === "reset" && ends.window === shared) return "until it resets";
  return ends.kind === "reset" ? `until ${whose} ${windowName(ends.window)} resets` : `for ${durationText(ends.secs)}`;
}

export function LastsPicker({
  label,
  value,
  resets,
  invalid,
  onChange,
}: {
  label: string;
  value: Lasts;
  resets: PlanWindow[];
  invalid?: boolean;
  onChange: (value: Lasts) => void;
}) {
  const both = resets.length > 1;
  return (
    <>
      <Options<Pick>
        label={label}
        value={value.pick}
        onChange={(pick) => onChange({ ...value, pick })}
        options={[
          ...resets.map((w) => ({ value: `reset-${w}` as const, label: both ? (w === "session" ? "Until 5-hour reset" : "Until weekly reset") : "Until next reset" })),
          { value: 2 * HOUR, label: "2 hours" },
          { value: DAY, label: "1 day" },
          { value: 7 * DAY, label: "7 days" },
          { value: 20 * DAY, label: "20 days" },
          { value: "never" as const, label: "No end" },
          { value: "custom" as const, label: "Custom" },
        ]}
      />
      {value.pick === "custom" && (
        <div className="beside">
          <input
            className="field"
            inputMode="decimal"
            aria-label="How many hours or days"
            autoFocus
            aria-invalid={invalid}
            value={value.count}
            onChange={(event) => onChange({ ...value, count: event.target.value })}
          />
          <Options
            label="Hours or days"
            value={value.unit}
            onChange={(unit) => onChange({ ...value, unit })}
            options={[
              { value: HOUR, label: "Hours" },
              { value: DAY, label: "Days" },
            ]}
          />
        </div>
      )}
    </>
  );
}
