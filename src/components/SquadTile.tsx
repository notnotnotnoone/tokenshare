import { useEffect, useRef, useState, type CSSProperties, type FormEvent } from "react";
import { explain, type ContributeInput } from "../lib/api";
import { countdown, friendColor, planWindow, plural, usdShort, YOUR_COLOR } from "../lib/model";
import type { DashboardSnapshot, PlanWindow, PoolShare, Squad, SquadMember } from "../types";
import { Avatar, Options, Problem } from "./ui";

/** Puts something in the pool. Resolves to a way back, or null when it can't be undone cleanly. */
export type Contribute = (input: ContributeInput) => Promise<(() => Promise<void>) | null>;

export const WINDOWS: { value: PlanWindow; label: string }[] = [
  { value: "session", label: "5-hour" },
  { value: "weekly", label: "Weekly" },
];
const QUICK = [2, 5, 10, 20, 40];

export const memberColor = (member: SquadMember, nodeId: string) => (member.peerId === nodeId ? YOUR_COLOR : friendColor(member.name));
export const isLive = (share: PoolShare, now: number) => !share.expiresAt || Date.parse(share.expiresAt) > now;
export const tidy = (value: number) => (value < 10 && !Number.isInteger(value) ? value.toFixed(1) : String(Math.round(value)));

/** "40% of the weekly limit" or "$15". */
export const poolAmount = (share: PoolShare) =>
  share.planShare
    ? `${tidy(share.planShare.percent)}% of the ${share.planShare.window === "session" ? "5-hour" : "weekly"} limit`
    : usdShort(share.maxCostUsd ?? 0);

/** What you already have in the pool for one tool. A null window means dollars. */
export function ownShare(squad: Squad | undefined, nodeId: string, tool: string, window: PlanWindow | null, now: number) {
  const me = squad?.members.find((m) => m.peerId === nodeId);
  return me?.shares.find((s) => s.tool === tool && isLive(s, now) && (window ? s.planShare?.window === window : !s.planShare));
}

/** Everyone's part of one tool's pool, for one plan window. */
function poolOf(squad: Squad, tool: string, window: PlanWindow, now: number) {
  const parts = squad.members.flatMap((member) => {
    const shares = member.shares.filter((s) => s.tool === tool && isLive(s, now) && s.planShare?.window === window);
    const given = shares.reduce((sum, s) => sum + (s.planShare?.percent ?? 0), 0);
    const left = shares.reduce((sum, s) => sum + (s.planShare?.percent ?? 0) * Math.max(0, 1 - s.usedPercent / 100), 0);
    return given > 0 ? [{ member, given, left }] : [];
  });
  const dollars = squad.members
    .filter((m) => m.online)
    .flatMap((m) => m.shares)
    .filter((s) => s.tool === tool && isLive(s, now) && !s.planShare)
    .reduce((sum, s) => sum + (s.maxCostUsd ?? 0) * Math.max(0, 1 - s.usedPercent / 100), 0);
  return {
    parts,
    given: parts.reduce((sum, p) => sum + p.given, 0),
    ready: parts.filter((p) => p.member.online).reduce((sum, p) => sum + p.left, 0),
    dollars: Math.round(dollars * 100) / 100,
  };
}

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

function Pool({ data, squad, now, onPick, onContribute, onOpen, onError }: PoolProps) {
  const [picked, setPicked] = useState<string | null>(null);
  const [window, setWindow] = useState<PlanWindow>("weekly");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<{ text: string; undo: (() => Promise<void>) | null } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const measured = data.localProviders.filter((p) => p.enabled && data.providerQuotas[p.id]);
  const pooled = squad.members.flatMap((m) => m.shares.filter((s) => isLive(s, now)).map((s) => s.tool));
  const tools = [...new Set([...measured.map((p) => p.displayName), ...pooled])];
  const tool = tools.find((t) => t === picked) ?? tools[0] ?? "";
  const provider = measured.find((p) => p.displayName === tool);
  const ownWindow = provider && planWindow(data.providerQuotas[provider.id], window);
  const pool = poolOf(squad, tool, window, now);
  const scale = Math.max(100, pool.given);
  const mine = ownShare(squad, data.nodeId, tool, window, now)?.planShare?.percent ?? 0;
  const limit = window === "session" ? "5-hour limit" : "weekly limit";
  const resetsAt = ownWindow?.resetsAt ? Date.parse(ownWindow.resetsAt) : 0;
  const until = resetsAt > now ? `Yours comes back in ${countdown(resetsAt - now)}` : "Lasts until this limit resets";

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
      if (!provider) return;
      const undo = await onContribute({ squadId: squad.id, localProviderId: provider.id, planShare: { window, percent }, usd: null, keepGoing: false });
      say(`Added ${percent}% of your ${limit}`, undo);
    });

  const takeBack = (undo: () => Promise<void>) =>
    attempt(async () => {
      await undo();
      say("Taken back", null);
    });

  const nameOf = (m: SquadMember) => (m.peerId === data.nodeId ? "You" : m.name);

  return (
    <section className="tile squad" style={{ gridArea: "squad" }}>
      <div className="head">
        {data.squads.length > 1 ? (
          <select className="squad-pick" aria-label="Squad" value={squad.id} onChange={(event) => onPick(event.target.value)}>
            {data.squads.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        ) : (
          <h2 className="squad-name">{squad.name}</h2>
        )}
        <button type="button" className="squad-people" onClick={onOpen} aria-label={`Open ${squad.name}, ${plural(squad.members.length, "member")}`}>
          {squad.members.slice(0, 4).map((m) => (
            <Avatar key={m.peerId} name={m.name} color={memberColor(m, data.nodeId)} />
          ))}
          <span>{squad.members.length > 1 ? "Open" : "Invite"}</span>
        </button>
      </div>

      <div className="squad-total">
        <p>
          <span className="num">
            {tidy(pool.ready)}
            <small>%</small>
          </span>
          <span className="muted">
            of a {limit} ready{pool.dollars > 0 && `, plus ${usdShort(pool.dollars)}`}
          </span>
        </p>
        <Options className="seg" label="Which limit" value={window} onChange={setWindow} options={WINDOWS} />
      </div>

      <div className="pool" role="img" aria-label={pool.parts.map((p) => `${nameOf(p.member)}: ${tidy(p.left)}% left of ${tidy(p.given)}%`).join(", ") || "Nothing in the pool yet"}>
        {pool.parts.map((p) => (
          <span
            key={p.member.peerId}
            className={p.member.online ? "" : "away"}
            title={`${nameOf(p.member)}: ${tidy(p.left)}% left of ${tidy(p.given)}%${p.member.online ? "" : ", offline"}`}
            style={{ ...memberColor(p.member, data.nodeId), width: `${(p.given / scale) * 100}%`, "--left": `${(p.left / p.given) * 100}%` } as CSSProperties}
          >
            <b>{nameOf(p.member)}</b>
          </span>
        ))}
        {!pool.parts.length && <em>No {window === "session" ? "5-hour" : "weekly"} limit in here yet. Go first.</em>}
      </div>

      <div className="squad-give">
        <div className="squad-say">
          <p className="truncate" aria-live="polite">
            {done ? done.text : provider ? `Add from your ${limit}` : ""}
            {!done && mine > 0 && <span className="muted">, {tidy(mine)}% in</span>}
          </p>
          {done?.undo ? (
            <button type="button" className="link" disabled={busy} onClick={() => void takeBack(done.undo!)}>
              Undo
            </button>
          ) : (
            tools.length > 1 && (
              <Options className="seg" label="Which tool" value={tool} onChange={setPicked} options={tools.slice(0, 3).map((t) => ({ value: t, label: t }))} />
            )
          )}
        </div>
        {ownWindow ? (
          <div className="chips">
            {QUICK.map((percent) => (
              <button
                key={percent}
                type="button"
                className="btn"
                disabled={busy || mine + percent > 100}
                aria-label={`Add ${percent}% of your ${limit}`}
                title={until}
                onClick={() => void give(percent)}
              >
                +{percent}%
              </button>
            ))}
          </div>
        ) : (
          <div className="chips-none">
            <span className="muted">{tool ? `We can't read a ${limit} for your ${tool}.` : "We can't read your limits yet."}</span>
            <button type="button" className="btn" onClick={onOpen}>
              Add dollars
            </button>
          </div>
        )}
      </div>
    </section>
  );
}
