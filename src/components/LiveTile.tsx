import { useEffect, useState, type CSSProperties } from "react";
import { compactTokens, elapsed, headline, resetText, usd, type Friend } from "../lib/model";
import type { TurnHistory } from "../lib/useDashboard";
import type { RunningTurn } from "../types";
import { Line } from "./ui";
import { StopTurn } from "./StopTurn";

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
  turns,
  onWatch,
  history,
  lending,
  lendingBusy,
  now,
  onLending,
}: {
  friends: Friend[];
  turns: RunningTurn[];
  onWatch: (turnId: string) => void;
  history: TurnHistory;
  lending: boolean;
  lendingBusy?: boolean;
  now: number;
  onLending: (enabled: boolean) => void;
}) {
  const [focus, setFocus] = useState<string | null>(null);
  const [problem, setProblem] = useState("");
  const live = friends.filter((f) => f.session);
  const friend = live.find((f) => f.id === focus) ?? live[0];

  if (!friend?.session) {
    const usable = friends.filter((f) => !f.revoked);
    const atFloor = usable.length > 0 && usable.every((f) => f.stopped === "floor");
    let title = "Nobody is using your plans";
    let note = "This lights up when a friend starts a prompt.";
    if (!lending) {
      title = "Sharing is paused";
      note = "Friends keep what you gave them. They can start again when you resume.";
    } else if (atFloor) {
      title = "Friends are stopped to save your plan";
      note = "You're down to the amount you kept back. They can start again when your limit resets.";
    }
    return (
      <section className="tile live">
        <div className="head">
          <h2>Live now</h2>
        </div>
        <div className="num muted" style={{ "--len": 5 } as CSSProperties}>
          None
        </div>
        <p style={{ fontWeight: 550 }}>{title}</p>
        <p className="muted mt-1">{note}</p>
        <div className="ghost flex min-h-0 flex-1 flex-col" aria-hidden="true">
          <div className="turns mt-6!">
            {[0.3, 0.6, 0.45, 0.8, 0.35, 0.55, 1, 0.5, 0.4, 0.7, 0.6, 0.9].map((size, i) => (
              <i key={i} style={{ "--v": size } as CSSProperties} />
            ))}
          </div>
        </div>
        {!lending && (
          <button type="button" className="go" disabled={lendingBusy} onClick={() => onLending(true)}>
            {lendingBusy ? "Resuming..." : "Resume sharing"}
          </button>
        )}
      </section>
    );
  }

  const { value, unit, caption } = headline(friend);
  const title = `${friend.name} is using your ${friend.session.providerLabel}`;
  const { grantId, borrowerPeerId } = friend.session;
  const turn = turns.find((one) => one.grantId === grantId && (!borrowerPeerId || one.who === borrowerPeerId));
  const sizes = history[grantId] ?? [];
  const biggest = Math.max(...sizes, 0);
  const windowMs = (friend.windowSecs ?? 0) * 1000;
  const gone = friend.resetsAt && windowMs ? Math.max(0, Math.min(1, 1 - (friend.resetsAt - now) / windowMs)) : 0;

  return (
    <section key={friend.id} className="tile live on" style={friend.color}>
      <div className="head">
        <h2 title={title}>{title}</h2>
        <Ticker since={Date.parse(friend.session.startedAt)} />
      </div>
      {live.length > 1 && (
        <div className="who" role="group" aria-label="Who to show">
          {live.length <= 3 ? (
            live.map((f) => (
              <button key={f.id} type="button" aria-pressed={f === friend} title={f.name} onClick={() => setFocus(f.id)}>
                {f.name}
              </button>
            ))
          ) : (
            <select
              className="who-select"
              aria-label={`Choose from ${live.length} active friends`}
              value={friend.id}
              onChange={(event) => setFocus(event.target.value)}
            >
              {live.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.name} · {f.session?.providerLabel} ({live.length} live)
                </option>
              ))}
            </select>
          )}
        </div>
      )}
      <div className="num" style={{ "--len": Math.max(5, value.length) } as CSSProperties}>
        {value}
      </div>
      <p style={{ fontWeight: 500 }}>
        {unit} {caption}
        {friend.everyone && `, shared with everyone`}
      </p>
      {turn && (
        <div className="doing">
          <div>
            <b className="truncate">{turn.now ?? "Working"}</b>
            <span>
              {turn.project && `In ${turn.project}, `}
              {usd(turn.usd)} this turn
            </span>
          </div>
          <StopTurn turnId={turn.id} stopping={turn.stopping} className="btn danger" onError={setProblem} />
        </div>
      )}
      {problem && <p role="alert">{problem}</p>}
      {sizes.length ? (
        <div className="turns" role="img" aria-label={`Size of the last ${sizes.length} turns since you opened TokenShare`}>
          {Array.from({ length: 12 }, (_, i) => {
            const size = sizes[i - (12 - sizes.length)];
            const style = { "--v": biggest ? (size ?? 0) / biggest : 0, "--o": i / 11 } as CSSProperties;
            return <i key={i} style={size === undefined ? { ...style, visibility: "hidden" } : style} />;
          })}
        </div>
      ) : (
        <div className="turns" />
      )}
      <div className="reset">
        <Line label="Resets in">{resetText(friend.resetsAt, friend.windowSecs, now)}</Line>
        <div className="progress">
          <i style={{ width: `${gone * 100}%` }} />
        </div>
      </div>
      {friend.everyone && <p className="mt-1.5 text-[12px]">Everyone together, this window</p>}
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
        <p className="mt-1.5 text-[12.5px]" style={{ fontWeight: 550 }}>
          {friend.status}. This turn can finish.
        </p>
      )}
      <div className="live-actions">
        {turn && (
          <button type="button" className="go" aria-label={`Watch ${friend.name}'s turn`} onClick={() => onWatch(turn.id)}>
            Watch
          </button>
        )}
        <button
          type="button"
          className={`go ${turn ? "quiet" : ""}`}
          disabled={lendingBusy}
          aria-label={lending ? "Pause sharing with everyone" : "Resume sharing"}
          onClick={() => onLending(!lending)}
        >
          {lendingBusy ? (
            lending ? "Pausing..." : "Resuming..."
          ) : lending ? (
            <>
              <span className="go-full">{turn ? "Pause sharing" : "Pause sharing with everyone"}</span>
              <span className="go-short">{turn ? "Pause" : "Pause all sharing"}</span>
            </>
          ) : (
            "Resume sharing"
          )}
        </button>
      </div>
    </section>
  );
}
