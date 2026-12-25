import type { CSSProperties } from "react";
import { countdown, quotaTools, usd, usdShort, YOUR_COLOR, type Borrowed, type Friend } from "../lib/model";
import type { DashboardSnapshot } from "../types";
import { Glass } from "./Glass";

interface Share {
  name: string;
  spent: number;
  color?: CSSProperties;
}

export function LentTile({ friends }: { friends: Friend[] }) {
  const byName = new Map<string, Share>();
  for (const f of friends) {
    if (f.spent <= 0) continue;
    const key = f.name.trim().toLowerCase();
    const share = byName.get(key) ?? { name: f.name, spent: 0, color: f.color };
    byName.set(key, { ...share, spent: share.spent + f.spent });
  }
  const sorted = [...byName.values()].sort((a, b) => b.spent - a.spent);
  const total = sorted.reduce((sum, s) => sum + s.spent, 0);

  const [first, ...others] = sorted;
  const column: Share[] = others.length <= 3 ? others : others.slice(0, 2);
  if (others.length > 3) {
    const rest = others.slice(2);
    column.push({ name: `+${rest.length}`, spent: rest.reduce((sum, s) => sum + s.spent, 0) });
  }
  const columnTotal = total - (first?.spent ?? 0);

  // Only comparable when every code counted here has a dollar limit.
  const counted = friends.filter((f) => !f.revoked || f.spent > 0);
  const caps = counted.map((f) => (f.limit.kind === "usd" && !f.revoked ? f.limit.cap : null));
  const cap = caps.length && caps.every((c) => c !== null) ? caps.reduce<number>((sum, c) => sum + (c ?? 0), 0) : null;

  return (
    <section className="tile" style={{ gridArea: "lent" }}>
      <Glass kind="tile" />
      <div className="head">
        <h2>Lent this window</h2>
      </div>
      <div className="mt-1 flex items-baseline justify-between gap-2">
        <span className="num total">{usd(total)}</span>
        {cap !== null && <span className="muted">of {usdShort(cap)}</span>}
      </div>
      {first ? (
        <div className="treemap">
          <div style={{ flex: first.spent }}>
            <Block share={first} />
          </div>
          {column.length > 0 && (
            <div style={{ flex: columnTotal }}>
              {column.map((s) => (
                <Block key={s.name} share={s} small={column.length > 2 || s.spent / columnTotal < 0.35} />
              ))}
            </div>
          )}
        </div>
      ) : (
        <p className="muted mt-2">{friends.length ? "Nobody has spent anything yet." : "What friends spend shows up here."}</p>
      )}
    </section>
  );
}

function Block({ share, small }: { share: Share; small?: boolean }) {
  return (
    <div className={`slab ${small ? "small" : ""} ${share.color ? "" : "rest"}`} style={{ ...share.color, flexGrow: share.spent }}>
      <span className="truncate">{share.name}</span>
      <span>{usd(share.spent)}</span>
    </div>
  );
}

const HOUR = 3_600_000;

export function ResetsTile({
  data,
  friends,
  borrowed,
  now,
}: {
  data: DashboardSnapshot;
  friends: Friend[];
  borrowed: Borrowed[];
  now: number;
}) {
  // Your own short limit on the plan friends lean on most. Weekly ones would flatten the timeline.
  const [tool] = quotaTools(data).filter((t) => data.providerQuotas[t.id]);
  const own = tool ? data.providerQuotas[tool.id].windows.find((w) => w.resetsAt && Date.parse(w.resetsAt) - now < 24 * HOUR) : undefined;

  const upcoming = [
    ...(own?.resetsAt ? [{ id: "you", name: "You", color: YOUR_COLOR, at: Date.parse(own.resetsAt) }] : []),
    ...friends.filter((f) => !f.revoked).map((f) => ({ id: f.id, name: f.name, color: f.color, at: f.resetsAt })),
    ...borrowed.map((b) => ({ id: b.id, name: `From ${b.name}`, color: b.color, at: b.resetsAt })),
  ]
    .filter((r): r is typeof r & { at: number } => r.at !== null && r.at > now)
    .sort((a, b) => a.at - b.at)
    .slice(0, 4);

  const furthest = Math.max(0, ...upcoming.map((r) => r.at - now));
  const [scale, end] = furthest <= 5 * HOUR ? [5 * HOUR, "In 5h"] : furthest <= 24 * HOUR ? [24 * HOUR, "In 24h"] : furthest <= 168 * HOUR ? [168 * HOUR, "In 7d"] : [furthest, `In ${Math.ceil(furthest / 24 / HOUR)}d`];

  return (
    <section className="tile" style={{ gridArea: "resets" }}>
      <Glass kind="tile" />
      <div className="head">
        <h2>Next resets</h2>
      </div>
      {!upcoming.length && <p className="muted mt-1">No limits are counting down.</p>}
        <div className="timeline">
          {upcoming.map((r) => {
            const part = (r.at - now) / scale;
            const label = (
              <>
                <span className="truncate">{r.name}</span>
                <span className="fig">{countdown(r.at - now)}</span>
              </>
            );
            // Labels sit inside long bars and beside short ones.
            return part >= 0.55 ? (
              <div key={r.id} style={{ ...r.color, width: `${part * 100}%` }}>
                {label}
              </div>
            ) : (
              <div key={r.id} className="out" style={{ ...r.color, width: `${part * 100}%` }}>
                <span style={{ maxWidth: `calc(${(1 - part) / part} * 100% - 8px)` }}>{label}</span>
              </div>
            );
          })}
          <p>
            <span>Now</span>
            <span>{end}</span>
          </p>
        </div>
    </section>
  );
}
