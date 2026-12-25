import { useEffect, useState, type CSSProperties } from "react";
import { compactTokens, elapsed, headline, resetText, usd, type Friend } from "../lib/model";
import type { TurnHistory } from "../lib/useDashboard";
import { Line } from "./ui";
import { Glass, Pick } from "./Glass";

function Ticker({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return <span className="fig">{elapsed(now - since)}</span>;
}

export function LiveTile({
  friends,
  history,
  lending,
  now,
  onLending,
}: {
  friends: Friend[];
  history: TurnHistory;
  lending: boolean;
  now: number;
  onLending: (enabled: boolean) => void;
}) {
  const [focus, setFocus] = useState<string | null>(null);
  const live = friends.filter((f) => f.session);
  const friend = live.find((f) => f.id === focus) ?? live[0];

  if (!friend?.session) {
    const usable = friends.filter((f) => !f.revoked);
    const atFloor = usable.length > 0 && usable.every((f) => f.stopped === "floor");
    let title = "Nobody is running anything";
    let note = "This tile lights up when a friend starts.";
    if (!lending) {
      title = "Lending is paused";
      note = "Friends keep their codes. They can start again when you resume.";
    } else if (atFloor) {
      title = "Friends are stopped at your floor";
      note = "They can start again when your plan's limit resets.";
    }
    return (
      <section className="tile live">
        <Glass kind="tile" />
        <div className="head">
          <h2>Live now</h2>
        </div>
        <div className="num muted" style={{ "--len": 5 } as CSSProperties}>
          None
        </div>
        <p style={{ fontWeight: 500 }}>{title}</p>
        <p className="muted mt-1">{note}</p>
        <div className="ghost flex min-h-0 flex-1 flex-col" aria-hidden="true">
          <div className="turns mt-6!">
            {[0.3, 0.6, 0.45, 0.8, 0.35, 0.55, 1, 0.5, 0.4, 0.7, 0.6, 0.9].map((size, i) => (
              <i key={i} style={{ "--v": size } as CSSProperties} />
            ))}
          </div>
        </div>
        {!lending && (
          <button type="button" className="go" onClick={() => onLending(true)}>
            Resume lending
          </button>
        )}
      </section>
    );
  }

  const { value, caption } = headline(friend);
  const sizes = history[friend.id] ?? [];
  const biggest = Math.max(...sizes, 0);
  const windowMs = (friend.windowSecs ?? 0) * 1000;
  const gone = friend.resetsAt && windowMs ? Math.min(1, 1 - (friend.resetsAt - now) / windowMs) : 0;

  return (
    <section key={friend.id} className="tile live on" style={friend.color}>
      <Glass kind="tile" />
      <div className="head">
        <h2>{friend.name} is live</h2>
        <Ticker since={Date.parse(friend.session.startedAt)} />
      </div>
      {live.length > 1 && (
        <div className="who" role="group" aria-label="Who to show">
          <Pick picked={friend.id} />
          {live.slice(0, 3).map((f) => (
            <button key={f.id} type="button" aria-pressed={f === friend} onClick={() => setFocus(f.id)}>
              {f.name}
            </button>
          ))}
        </div>
      )}
      <div className="num" style={{ "--len": Math.max(5, value.length) } as CSSProperties}>
        {value}
      </div>
      <p style={{ fontWeight: 500 }}>
        {caption} on {friend.tool}
      </p>
      {sizes.length ? (
        <div className="turns" role="img" aria-label={`Size of the last ${sizes.length} turns since you opened TokenShare`}>
          {Array.from({ length: 12 }, (_, i) => {
            const size = sizes[i - (12 - sizes.length)];
            const style = { "--v": biggest ? (size ?? 0) / biggest : 0, "--o": i / 11 } as CSSProperties;
            return <i key={i} style={size === undefined ? { ...style, visibility: "hidden" } : style} />;
          })}
        </div>
      ) : (
        <p className="turns empty">Turns show up here.</p>
      )}
      <div className="reset">
        <Glass kind="panel" />
        <Line label="Resets in">{resetText(friend.resetsAt, friend.windowSecs, now)}</Line>
        <div className="progress">
          <i style={{ width: `${gone * 100}%` }} />
        </div>
      </div>
      <div className="stats">
        <span>
          Turns<b>{friend.turns.toLocaleString("en-US")}</b>
        </span>
        <span>
          Tokens<b>{compactTokens(friend.tokens)}</b>
        </span>
        <span>
          Spent<b>{usd(friend.spent)}</b>
        </span>
      </div>
      {friend.stopped && (
        <p className="mt-2" style={{ fontWeight: 500 }}>
          {friend.status}. This turn can finish.
        </p>
      )}
      <button type="button" className="go" onClick={() => onLending(!lending)}>
        {lending ? "Pause all lending" : "Resume lending"}
      </button>
    </section>
  );
}
