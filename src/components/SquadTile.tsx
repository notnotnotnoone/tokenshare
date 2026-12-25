import { useEffect, useRef, useState, type FormEvent } from "react";
import { explain, type ContributeInput } from "../lib/api";
import { planWindow, plural, windowName } from "../lib/model";
import { memberColor, ownShares, poolAmount, poolHeadline, poolRows, type PoolRow } from "../lib/pool";
import type { DashboardSnapshot, PlanWindow, Squad } from "../types";
import { DAY, endsOf, fitLasts, HOUR, lastsFor, type Lasts } from "./Lasts";
import { Avatar, Problem } from "./ui";

/** Puts something in the pool. Resolves to a way back, or null when it can't be undone cleanly. */
export type Contribute = (input: ContributeInput) => Promise<(() => Promise<void>) | null>;

const QUICK = [2, 5, 10, 20, 40];
const TICKS = 12;

export function StartSquad({ onCreate, onDone }: { onCreate: (name: string) => Promise<void>; onDone?: () => void }) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (!name.trim()) return setProblem("Give your squad a name.");
    setBusy(true);
    try {
      await onCreate(name.trim());
      onDone?.();
    } catch (error) {
      setProblem(explain(error));
    }
    setBusy(false);
  }

  return (
    <form onSubmit={(event) => void submit(event)} noValidate>
      <div className="start-squad">
        <input
          className="field"
          aria-label="Squad name"
          placeholder="Squad name"
          maxLength={30}
          autoComplete="off"
          spellCheck={false}
          value={name}
          onChange={(event) => {
            setName(event.target.value);
            setProblem("");
          }}
        />
        <button type="submit" className="btn solid" disabled={busy}>
          {busy ? "Starting" : "Start a squad"}
        </button>
      </div>
      <Problem>{problem}</Problem>
    </form>
  );
}

interface PoolProps {
  data: DashboardSnapshot;
  squad: Squad;
  now: number;
  onPick: (id: string) => void;
  onContribute: Contribute;
  onOpen: () => void;
  onError: (message: string) => void;
}

export function SquadTile({
  squad,
  onCreate,
  onJoin,
  ...rest
}: Omit<PoolProps, "squad"> & {
  squad: Squad | undefined;
  onCreate: (name: string) => Promise<void>;
  onJoin: () => void;
}) {
  if (squad) return <Pool key={squad.id} squad={squad} {...rest} />;
  return (
    <section className="tile squad" style={{ gridArea: "squad" }}>
      <div className="head">
        <h2>Squad</h2>
      </div>
      <p className="squad-pitch">Pool your spare limits with friends, and everyone uses whoever has the most left.</p>
      <div className="squad-start">
        <StartSquad onCreate={onCreate} />
        <button type="button" className="btn" onClick={onJoin}>
          Join with a code
        </button>
      </div>
    </section>
  );
}

/** One subscription: whose it is, who is on it, and what is left. */
export function PoolLine({ row, nodeId }: { row: PoolRow; nodeId: string }) {
  return (
    <>
      <Avatar name={row.owner.name} color={memberColor(row.owner, nodeId)} />
      <span className="two">
        <span className="truncate" style={{ fontWeight: 600 }}>
          {row.name}
        </span>
        <span className={`truncate text-xs ${row.users.length ? "" : "muted"}`} title={row.status}>
          {row.status}
        </span>
      </span>
      <span className="ticks" aria-hidden="true">
        {Array.from({ length: TICKS }, (_, i) => (
          <i key={i} className={row.left !== null && (i / TICKS) * 100 < row.left ? "lit" : ""} />
        ))}
      </span>
      <span className="pool-left">
        <span className="fig">{row.leftText}</span>
        <span className="muted text-xs">of {poolAmount(row.share).replace(" of ", " ")}</span>
      </span>
    </>
  );
}

function Pool({ data, squad, now, onPick, onContribute, onOpen, onError }: PoolProps) {
  const [picked, setPicked] = useState<string | null>(null);
  const [limit, setLimit] = useState<PlanWindow>("weekly");
  const [lastsPicked, setLasts] = useState<Lasts>(lastsFor("reset-weekly"));
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<{ text: string; undo: (() => Promise<void>) | null } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const measured = data.localProviders.filter((p) => p.enabled && data.providerQuotas[p.id]);
  const provider = measured.find((p) => p.id === picked) ?? measured[0];
  const tool = provider?.displayName ?? "";
  const readable = provider && planWindow(data.providerQuotas[provider.id], limit);
  const lasts = fitLasts(lastsPicked, readable ? [limit] : []);
  const mine = ownShares(squad, data.nodeId, tool, limit, now).reduce((sum, s) => sum + (s.planShare?.percent ?? 0), 0);
  const rows = poolRows(data, squad, now);

  function say(text: string, undo: (() => Promise<void>) | null) {
    setDone({ text, undo });
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setDone(null), 8000);
  }

  async function attempt(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    try {
      await action();
    } catch (error) {
      onError(explain(error));
    }
    setBusy(false);
  }

  const give = (percent: number) =>
    attempt(async () => {
      const ends = endsOf(lasts);
      if (!provider || !ends) return;
      const undo = await onContribute({ squadId: squad.id, localProviderId: provider.id, planShare: { window: limit, percent }, usd: null, ends });
      say(`Added ${percent}% of your ${windowName(limit)}`, undo);
    });

  const takeBack = (undo: () => Promise<void>) =>
    attempt(async () => {
      await undo();
      say("Taken back", null);
    });

  return (
    <section className="tile squad" style={{ gridArea: "squad" }}>
      <div className="head">
        {data.squads.length > 1 ? (
          <select className="pick squad-pick" aria-label="Squad" value={squad.id} onChange={(event) => onPick(event.target.value)}>
            {data.squads.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        ) : (
          <h2 className="truncate">
            {squad.name}
            <span className="muted ml-2 font-normal">Squad pool</span>
          </h2>
        )}
        <button type="button" className="squad-people" onClick={onOpen} aria-label={`Open ${squad.name}, ${plural(squad.members.length, "member")}`}>
          {squad.members.slice(0, 4).map((m) => (
            <Avatar key={m.peerId} name={m.name} color={memberColor(m, data.nodeId)} />
          ))}
          <span>{squad.members.length > 1 ? "Open" : "Invite"}</span>
        </button>
      </div>

      <p className="pool-now" aria-live="polite">
        {poolHeadline(rows)}
      </p>

      {rows.length ? (
        <ul className="pool" tabIndex={0} aria-label="Subscriptions in the pool">
          {rows.map((row) => (
            <li key={row.share.grantId} className={row.usable ? "" : "off"} style={memberColor(row.owner, data.nodeId)}>
              <PoolLine row={row} nodeId={data.nodeId} />
            </li>
          ))}
        </ul>
      ) : (
        <p className="pool-none muted">Each plan someone adds gets a line here, with who is using it. The squad shares them in T3 Code.</p>
      )}

      <div className="squad-give">
        {done ? (
          <div className="squad-say" role="status">
            <span className="truncate">{done.text}</span>
            {done.undo && (
              <button type="button" className="link" disabled={busy} onClick={() => void takeBack(done.undo!)}>
                Undo
              </button>
            )}
          </div>
        ) : provider ? (
          <div className="squad-say">
            <span>From your</span>
            {measured.length > 1 && (
              <select className="pick" aria-label="Which tool" value={provider.id} onChange={(event) => setPicked(event.target.value)}>
                {measured.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.displayName}
                  </option>
                ))}
              </select>
            )}
            <select
              className="pick"
              aria-label="Which limit"
              value={limit}
              onChange={(event) => {
                const next = event.target.value as PlanWindow;
                setLimit(next);
                setLasts((old) => fitLasts(old, [next]));
              }}
            >
              <option value="weekly">weekly limit</option>
              <option value="session">5-hour limit</option>
            </select>
            {readable && (
              <select
                className="pick"
                aria-label="For how long"
                value={String(lasts.pick)}
                onChange={(event) => {
                  const { value } = event.target;
                  setLasts(lastsFor(value === "never" ? "never" : Number(value) || `reset-${limit}`));
                }}
              >
                <option value={`reset-${limit}`}>until it resets</option>
                <option value={2 * HOUR}>for 2 hours</option>
                <option value={DAY}>for 1 day</option>
                <option value={7 * DAY}>for 7 days</option>
                <option value="never">with no end</option>
              </select>
            )}
          </div>
        ) : null}
        {readable ? (
          <div className="chips">
            {QUICK.map((percent) => (
              <button key={percent} type="button" className="btn" disabled={busy || mine + percent > 100} aria-label={`Add ${percent}% of your ${windowName(limit)}`} onClick={() => void give(percent)}>
                Add {percent}%
              </button>
            ))}
          </div>
        ) : (
          <div className="chips-none">
            <span className="muted">{provider ? `We can't read a ${windowName(limit)} for your ${tool}.` : "We can't read your limits yet."}</span>
            <button type="button" className="btn" onClick={onOpen}>
              Add dollars
            </button>
          </div>
        )}
      </div>
    </section>
  );
}
