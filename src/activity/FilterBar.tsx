import { X } from "lucide-react";
import { Options } from "../components/ui";
import type { Who } from "../types";
import { dayFromValue, dayValue, rangeText } from "./dates";
import type { Filters } from "./turns";

const WHEN = [
  { value: "all", label: "All" },
  { value: "today", label: "Today" },
  { value: "week", label: "Last 7 days" },
] as const;

export function FilterBar({
  filters,
  names,
  planName,
  now,
  onChange,
}: {
  filters: Filters;
  /** Everyone who ever ran a turn here. */
  names: Map<Who, string>;
  planName: string;
  now: number;
  onChange: (filters: Filters) => void;
}) {
  const { who, providerId, when, wasted } = filters;
  const set = (change: Partial<Filters>) => onChange({ ...filters, ...change });
  return (
    <div className="filters" role="group" aria-label="Filters">
      <select className="filter-who" aria-label="Friend" value={who ?? ""} onChange={(event) => set({ who: event.target.value || null })}>
        <option value="">All friends</option>
        {who !== null && !names.has(who) && <option value={who}>One friend</option>}
        {[...names].map(([id, name]) => (
          <option key={id} value={id}>
            {name}
          </option>
        ))}
      </select>
      <Options<string>
        className="seg"
        label="Days"
        value={when.kind}
        onChange={(kind) => set({ when: { kind: kind as "all" | "today" | "week" } })}
        options={[...WHEN]}
      />
      <input
        type="date"
        className={`filter-day ${when.kind === "day" ? "on" : ""}`}
        aria-label="One day"
        max={dayValue(now)}
        value={when.kind === "day" ? dayValue(when.day) : ""}
        onChange={(event) => {
          const day = dayFromValue(event.target.value);
          if (day !== null) set({ when: { kind: "day", day } });
          else if (!event.target.value) set({ when: { kind: "all" } });
        }}
      />
      <button type="button" className="filter-toggle" aria-pressed={wasted} onClick={() => set({ wasted: !wasted })}>
        Failed or stopped
      </button>
      {providerId !== null && <Label text={planName} onRemove={() => set({ providerId: null })} />}
      {when.kind === "range" && <Label text={rangeText(when.from, when.to, now)} onRemove={() => set({ when: { kind: "all" } })} />}
    </div>
  );
}

function Label({ text, onRemove }: { text: string; onRemove: () => void }) {
  return (
    <button type="button" className="filter-label" aria-label={`Remove the filter ${text}`} onClick={onRemove}>
      {text}
      <X size={13} aria-hidden="true" />
    </button>
  );
}
