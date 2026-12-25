import { useState, type FormEvent } from "react";
import { api, explain } from "../lib/api";
import { planWindow, usdShort } from "../lib/model";
import { isLive, memberColor, poolAmount, poolEnd, poolHeadline, poolRows } from "../lib/pool";
import type { DashboardSnapshot, PlanWindow, Squad } from "../types";
import { endsOf, fitLasts, lastsFor, LastsPicker, resetsFor, type Lasts } from "./Lasts";
import { PoolLine, StartSquad, type Contribute } from "./SquadTile";
import { Avatar, CopyButton, Options, Problem, Sheet } from "./ui";

type Unit = PlanWindow | "usd";

const LIMITS: { value: PlanWindow; label: string }[] = [
  { value: "session", label: "5-hour limit" },
  { value: "weekly", label: "Weekly limit" },
];

export function SquadSheet({
  data,
  squad,
  now,
  onPick,
  onContribute,
  onTakeBack,
  onCreate,
  onLeave,
  onJoin,
  onClose,
}: {
  data: DashboardSnapshot;
  squad: Squad | undefined;
  now: number;
  onPick: (id: string) => void;
  onContribute: Contribute;
  onTakeBack: (squadId: string, grantId: string | null) => Promise<void>;
  onCreate: (name: string) => Promise<void>;
  onLeave: (squadId: string) => Promise<void>;
  onJoin: () => void;
  onClose: () => void;
}) {
  const inT3 = squad?.tools.filter((t) => t.t3Configured) ?? [];
  const [starting, setStarting] = useState(false);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setProblem("");
    try {
      await action();
    } catch (error) {
      setProblem(explain(error));
    }
    setBusy(false);
  }

  if (!squad) {
    return (
      <Sheet key="none" title="Start a squad" small onClose={onClose}>
        <h2>Start a squad</h2>
        <p className="mb-3">Everyone puts some of their plan in one pool. Whoever needs it uses the member with the most left.</p>
        <StartSquad onCreate={onCreate} />
        <div className="actions">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn" onClick={onJoin}>
            Join with a code
          </button>
        </div>
      </Sheet>
    );
  }

  const code = () => api.squadCode(squad.id);
  const rows = poolRows(data, squad, now);
  const idle = squad.members.filter((m) => !m.shares.some((s) => isLive(s, now)));

  return (
    <Sheet key="squad" title={squad.name} onClose={onClose}>
      <div className="squad-head">
        <h2>{squad.name}</h2>
        {data.squads.length > 1 && (
          <Options className="seg" label="Squad" value={squad.id} onChange={onPick} options={data.squads.slice(0, 4).map((s) => ({ value: s.id, label: s.name }))} />
        )}
      </div>

      <div className="squad-invite">
        <p>{squad.members.length < 2 ? "It's just you so far. Send your friends the invite." : "Anyone with the invite can join and use the pool."}</p>
        <CopyButton text={code} onError={setProblem}>
          Copy code
        </CopyButton>
        <CopyButton
          text={async () => `Join my TokenShare squad "${squad.name}". Paste this into TokenShare:\n\n${await code()}`}
          className="btn solid"
          onError={setProblem}
        >
          Copy message
        </CopyButton>
      </div>

      <h3>{poolHeadline(rows)}</h3>
      <ul className="pool">
        {rows.map((row) => (
          <li key={row.share.grantId} className={row.usable ? "" : "off"} style={memberColor(row.owner, data.nodeId)}>
            <PoolLine row={row} nodeId={data.nodeId} />
            <span className="pool-end muted text-xs">
              {poolEnd(row.share, now)}
              {row.yours && (
                <button
                  type="button"
                  className="btn"
                  disabled={busy}
                  aria-label={`Take back ${poolAmount(row.share)} of ${row.share.tool}`}
                  onClick={() => void run(() => onTakeBack(squad.id, row.share.grantId))}
                >
                  Take back
                </button>
              )}
            </span>
          </li>
        ))}
      </ul>
      {idle.length > 0 && (
        <div className="pool-idle muted text-[13px]">
          {idle.map((m) => (
            <Avatar key={m.peerId} name={m.name} color={memberColor(m, data.nodeId)} />
          ))}
          <span>Nothing in from {idle.map((m) => (m.peerId === data.nodeId ? "you" : m.name)).join(", ")}</span>
        </div>
      )}

      <h3>Put some in</h3>
      <GiveForm data={data} squad={squad} onContribute={onContribute} />

      <h3>Use the pool</h3>
      <p>
        {inT3.length
          ? `In T3 Code, pick ${inT3.map((t) => `"${t.tool} (${squad.name})"`).join(" or ")} as the provider. `
          : `Once someone else puts something in, their tool shows up in T3 Code with "(${squad.name})" after its name. `}
        Each thread runs on one person's plan, whoever has the most left when it starts. When that runs out, start a new thread to move to the next.
      </p>
      <p className="muted mt-2 text-[13px]">Prompts run on the computer of whoever shared, signed in as them. Only invite people you trust.</p>

      <Problem>{problem}</Problem>
      {starting && (
        <div className="mt-4">
          <StartSquad onCreate={onCreate} onDone={() => setStarting(false)} />
        </div>
      )}
      {asking ? (
        <>
          <p className="mt-4" style={{ fontWeight: 600 }}>
            Leave {squad.name}?
          </p>
          <p className="mt-1">What you put in stops working for them, and the pool comes out of your T3 Code. To rejoin you'd need the invite again.</p>
          <div className="actions">
            <button type="button" className="btn" autoFocus onClick={() => setAsking(false)}>
              Stay
            </button>
            <button type="button" className="btn danger" disabled={busy} onClick={() => void run(() => onLeave(squad.id))}>
              Leave
            </button>
          </div>
        </>
      ) : (
        <div className="actions">
          <button type="button" className="btn" onClick={() => setAsking(true)}>
            Leave
          </button>
          <button type="button" className="btn" aria-expanded={starting} onClick={() => setStarting(!starting)}>
            Start another
          </button>
          <button type="button" className="btn solid" onClick={onClose}>
            Done
          </button>
        </div>
      )}
    </Sheet>
  );
}

function GiveForm({ data, squad, onContribute }: { data: DashboardSnapshot; squad: Squad; onContribute: Contribute }) {
  const tools = data.localProviders.filter((p) => p.enabled);
  const [toolId, setToolId] = useState((tools.find((p) => data.providerQuotas[p.id]) ?? tools[0])?.id ?? "");
  const [picked, setPicked] = useState<Unit>("weekly");
  const [percent, setPercent] = useState(20);
  const [dollars, setDollars] = useState("10");
  const [lastsPicked, setLasts] = useState<Lasts>(lastsFor("reset-weekly"));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [done, setDone] = useState("");

  const quota = data.providerQuotas[toolId];
  const units: { value: Unit; label: string }[] = [
    ...LIMITS.filter((w) => quota && planWindow(quota, w.value)),
    { value: "usd", label: "Dollars" },
  ];
  const unit = units.some((u) => u.value === picked) ? picked : units[0].value;
  const resets = resetsFor(data, [toolId], unit);
  const lasts = fitLasts(lastsPicked, resets);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const usd = Number(dollars.replace(/[$,\s]/g, ""));
    if (unit === "usd" && !(Number.isFinite(usd) && usd > 0)) return setProblem("Enter a dollar amount above zero.");
    const ends = endsOf(lasts);
    if (!ends) return setProblem("Enter how long to share it for.");
    setBusy(true);
    setProblem("");
    setDone("");
    try {
      await onContribute({
        squadId: squad.id,
        localProviderId: toolId,
        planShare: unit === "usd" ? null : { window: unit, percent },
        usd: unit === "usd" ? usd : null,
        ends,
      });
      setDone(`Added ${unit === "usd" ? usdShort(usd) : `${percent}%`} to the pool.`);
    } catch (error) {
      setProblem(explain(error));
    }
    setBusy(false);
  }

  if (!tools.length) return <p>Add a tool in Settings first.</p>;

  return (
    <form className="give-form" onSubmit={(event) => void submit(event)} noValidate>
      {tools.length > 1 && <Options label="Tool" value={toolId} onChange={setToolId} options={tools.map((p) => ({ value: p.id, label: p.displayName }))} />}
      <Options<Unit> label="Share as" value={unit} onChange={setPicked} options={units} />
      {unit === "usd" ? (
        <input className="field" inputMode="decimal" aria-label="Dollars to add" placeholder="Dollars, like 10" value={dollars} onChange={(event) => setDollars(event.target.value)} />
      ) : (
        <label className="slide">
          <input type="range" min={1} max={100} value={percent} aria-label="Percent to add" onChange={(event) => setPercent(Number(event.target.value))} />
          <output className="num">{percent}%</output>
        </label>
      )}
      <LastsPicker label="For how long" value={lasts} resets={resets} invalid={!!problem && !endsOf(lasts)} onChange={setLasts} />
      <button type="submit" className="btn solid" disabled={busy}>
        {busy ? "Adding" : `Add ${unit === "usd" ? "dollars" : `${percent}%`} to the pool`}
      </button>
      <p className="muted text-[13px]" role="status">
        {done ||
          (unit === "usd"
            ? `Dollars are estimates at API prices.${lasts.pick === "never" ? " They refill every week." : ""}`
            : lasts.pick === `reset-${unit}`
              ? "This adds to what you already put in."
              : `Refills each time your ${unit === "session" ? "5-hour" : "weekly"} limit resets${lasts.pick === "never" ? "" : ", until the time is up"}.`)}
      </p>
      <Problem>{problem}</Problem>
    </form>
  );
}
