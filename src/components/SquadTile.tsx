import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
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

export function StartSquad({ onCreate, onDone, autoFocus }: { onCreate: (name: string) => Promise<void>; onDone?: () => void; autoFocus?: boolean }) {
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
          data-first={autoFocus ? "" : undefined}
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
      <Problem agentGoal="share" onError={setProblem}>
        {problem}
      </Problem>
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
        <span className="pool-name-row">
          <span className="truncate" style={{ fontWeight: 600 }}>
            {row.name}
          </span>
          {row.next && row.usable && (
            <span className="next-tag" title="Your next thread runs here">
              Next
            </span>
          )}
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
  const [overflows, setOverflows] = useState(false);
  const listRef = useRef<HTMLUListElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const measured = data.localProviders.filter((p) => p.enabled && data.providerQuotas[p.id]);
  const provider = measured.find((p) => p.id === picked) ?? measured[0];
  const tool = provider?.displayName ?? "";
  const quota = provider ? data.providerQuotas[provider.id] : undefined;
  const otherLimit: PlanWindow = limit === "weekly" ? "session" : "weekly";
  // Auto-fall back to whichever plan window this provider actually reports.
  const effectiveLimit: PlanWindow = quota && !planWindow(quota, limit) && planWindow(quota, otherLimit) ? otherLimit : limit;
  const readable = !!(quota && planWindow(quota, effectiveLimit));
  const lasts = fitLasts(lastsPicked, readable ? [effectiveLimit] : []);
  const mine = ownShares(squad, data.nodeId, tool, effectiveLimit, now).reduce((sum, s) => sum + (s.planShare?.percent ?? 0), 0);
  const rows = poolRows(data, squad, now);

  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return setOverflows(false);
    const check = () => setOverflows(el.scrollHeight > el.clientHeight + 2);
    check();
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  }, [rows.length]);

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
      const undo = await onContribute({ squadId: squad.id, localProviderId: provider.id, planShare: { window: effectiveLimit, percent }, usd: null, ends });
      say(`Added ${percent}% of your ${windowName(effectiveLimit)}`, undo);
    });

  const takeBack = (undo: () => Promise<void>) =>
    attempt(async () => {
      await undo();
      say("Taken back", null);
    });

  const anyCapped = mine > 0 && QUICK.some((p) => mine + p > 100);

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
        <ul
          ref={listRef}
          className={`pool ${overflows ? "has-more" : ""}`}
          tabIndex={overflows ? 0 : undefined}
          aria-label="Subscriptions in the pool"
        >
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
              <select
                className="pick"
                aria-label="Which tool"
                value={provider.id}
                onChange={(event) => {
                  const nextId = event.target.value;
                  setPicked(nextId);
                  const nextQuota = data.providerQuotas[nextId];
                  if (nextQuota && !planWindow(nextQuota, effectiveLimit)) {
                    const alt: PlanWindow = effectiveLimit === "weekly" ? "session" : "weekly";
                    if (planWindow(nextQuota, alt)) {
                      setLimit(alt);
                      setLasts((old) => fitLasts(old, [alt]));
                    }
                  }
                }}
              >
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
              value={effectiveLimit}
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
                  setLasts(lastsFor(value === "never" ? "never" : Number(value) || `reset-${effectiveLimit}`));
                }}
              >
                <option value={`reset-${effectiveLimit}`}>until it resets</option>
                <option value={2 * HOUR}>for 2 hours</option>
                <option value={DAY}>for 1 day</option>
                <option value={7 * DAY}>for 7 days</option>
                <option value="never">with no end</option>
              </select>
            )}
            {anyCapped && <span className="muted text-xs">{Math.round(mine)}% in</span>}
          </div>
        ) : null}
        {readable ? (
          <div className="chips">
            {QUICK.map((percent) => {
              const overCap = mine + percent > 100;
              return (
                <button
                  key={percent}
                  type="button"
                  className="btn"
                  disabled={busy || overCap}
                  title={overCap ? `You already have ${Math.round(mine)}% in (max 100%)` : undefined}
                  aria-label={`Add ${percent}% of your ${windowName(effectiveLimit)}`}
                  onClick={() => void give(percent)}
                >
                  Add {percent}%
                </button>
              );
            })}
          </div>
        ) : (
          <div className="chips-none">
            <span className="muted">{provider ? `We can't read a ${windowName(effectiveLimit)} for your ${tool}.` : "We can't read your limits yet."}</span>
            <button type="button" className="btn" onClick={onOpen}>
              Add dollars
            </button>
          </div>
        )}
      </div>
    </section>
  );
}
