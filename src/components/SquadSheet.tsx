import { useEffect, useState, type FormEvent } from "react";
import { api, explain } from "../lib/api";
import { isOnce, joinNames, planWindow, usdShort } from "../lib/model";
import { isLive, memberColor, ownShares, poolAmount, poolEnd, poolHeadline, poolRows } from "../lib/pool";
import { DOWNLOAD, type SetupTools } from "../lib/useSetup";
import type { DashboardSnapshot, PlanWindow, Squad } from "../types";
import { endsError, endsOf, fitLasts, lastsFor, LastsPicker, resetsFor, type Lasts } from "./Lasts";
import { PoolLine, StartSquad, type Contribute } from "./SquadTile";
import { Avatar, CopyButton, Options, Problem, Sheet } from "./ui";

type Unit = PlanWindow | "usd";

const PLAIN_NUMBER = /^\d+(?:\.\d+)?$/;
const MIN_DOLLARS = 0.01;
const MAX_DOLLARS = 100_000;

const LIMITS: { value: PlanWindow; label: string }[] = [
  { value: "session", label: "5-hour limit" },
  { value: "weekly", label: "Weekly limit" },
];

export function SquadSheet({
  data,
  setup,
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
  setup: SetupTools;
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
  const [takingBack, setTakingBack] = useState<string | "all" | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");

  // Reset confirmations and transient errors cleanly when switching between squads.
  useEffect(() => {
    setAsking(false);
    setTakingBack(null);
    setStarting(false);
    setProblem("");
  }, [squad?.id]);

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
        <StartSquad autoFocus onCreate={onCreate} />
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
  const myRows = rows.filter((r) => r.yours);
  const activeOnMine = [...new Set(myRows.flatMap((r) => r.users.filter((u) => u !== "You")))];
  const idle = squad.members.filter((m) => !m.shares.some((s) => isLive(s, now)));

  return (
    <Sheet key="squad" title={squad.name} locked={busy} onClose={onClose}>
      <div className="squad-head">
        <h2>{squad.name}</h2>
        {data.squads.length > 1 &&
          (data.squads.length <= 3 ? (
            <Options className="seg" label="Squad" value={squad.id} onChange={onPick} options={data.squads.map((s) => ({ value: s.id, label: s.name }))} />
          ) : (
            <select className="pick" aria-label="Squad" value={squad.id} onChange={(event) => onPick(event.target.value)}>
              {data.squads.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          ))}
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

      <div className="mt-6 mb-2 flex items-center justify-between gap-2">
        <h3 className="m-0!">{poolHeadline(rows)}</h3>
        {myRows.length >= 2 && takingBack !== "all" && (
          <button type="button" className="btn" disabled={busy} onClick={() => setTakingBack("all")}>
            Take back all
          </button>
        )}
      </div>

      {takingBack === "all" && (
        <div className="mb-3 rounded-[12px] p-3" style={{ background: "color-mix(in srgb, var(--fg) 7%, transparent)" }}>
          <p style={{ fontWeight: 600 }}>Take back all {myRows.length} of your shares?</p>
          <p className="mt-1 text-[13px]">
            {activeOnMine.length
              ? `${joinNames(activeOnMine)} ${activeOnMine.length > 1 ? "are" : "is"} on your plans now; their current turns can finish. `
              : ""}
            Your shares will leave the {squad.name} pool.
          </p>
          <div className="mt-2 flex justify-end gap-2">
            <button type="button" className="btn" autoFocus onClick={() => setTakingBack(null)}>
              Keep
            </button>
            <button
              type="button"
              className="btn danger"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await onTakeBack(squad.id, null);
                  setTakingBack(null);
                })
              }
            >
              Take back all
            </button>
          </div>
        </div>
      )}

      <ul className="pool">
        {rows.map((row) => {
          const confirming = takingBack === row.share.grantId;
          const visitors = row.users.filter((u) => u !== "You");
          return (
            <li key={row.share.grantId} className={row.usable ? "" : "off"} style={memberColor(row.owner, data.nodeId)}>
              <PoolLine row={row} nodeId={data.nodeId} />
              {confirming ? (
                <div className="pool-confirm">
                  <p className="text-[13px]">
                    <strong>Take back {poolAmount(row.share)} of {row.share.tool}?</strong>{" "}
                    {visitors.length
                      ? `${joinNames(visitors)} ${visitors.length > 1 ? "are" : "is"} on this now; their current turn can finish.`
                      : "The squad won't be able to use this share any more."}
                  </p>
                  <div className="flex gap-2">
                    <button type="button" className="btn" autoFocus onClick={() => setTakingBack(null)}>
                      Keep
                    </button>
                    <button
                      type="button"
                      className="btn danger"
                      disabled={busy}
                      onClick={() =>
                        void run(async () => {
                          await onTakeBack(squad.id, row.share.grantId);
                          setTakingBack(null);
                        })
                      }
                    >
                      Take back
                    </button>
                  </div>
                </div>
              ) : (
                <span className="pool-end muted text-xs">
                  {poolEnd(row.share, now)}
                  {row.yours && (
                    <button
                      type="button"
                      className="btn"
                      disabled={busy}
                      aria-label={`Take back ${poolAmount(row.share)} of ${row.share.tool}`}
                      onClick={() => setTakingBack(row.share.grantId)}
                    >
                      Take back
                    </button>
                  )}
                </span>
              )}
            </li>
          );
        })}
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
      <GiveForm key={squad.id} data={data} setup={setup} squad={squad} now={now} onContribute={onContribute} />

      <h3>Use the pool</h3>
      <p>
        {inT3.length
          ? `In T3 Code, pick ${inT3.map((t) => `"${t.tool} (${squad.name})"`).join(" or ")} as the provider. `
          : `Once someone else puts something in, their tool shows up in T3 Code with "(${squad.name})" after its name. `}
        Each thread runs on one person's plan, whoever has the most left when it starts. When that runs out, start a new thread to move to the next.
      </p>
      <p className="muted mt-2 text-[13px]">Prompts run on the computer of whoever shared, signed in as them. Only invite people you trust.</p>

      <Problem agentGoal="share" onError={setProblem}>
        {problem}
      </Problem>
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
          <button type="button" className="btn solid" data-first onClick={onClose}>
            Done
          </button>
        </div>
      )}
    </Sheet>
  );
}

function GiveForm({
  data,
  setup,
  squad,
  now,
  onContribute,
}: {
  data: DashboardSnapshot;
  setup: SetupTools;
  squad: Squad;
  now: number;
  onContribute: Contribute;
}) {
  const tools = data.localProviders.filter((p) => p.enabled);
  const [toolId, setToolId] = useState((tools.find((p) => data.providerQuotas[p.id]) ?? tools[0])?.id ?? "");
  const [picked, setPicked] = useState<Unit>("weekly");
  const [percent, setPercent] = useState(20);
  const [dollars, setDollars] = useState("10");
  const [lastsPicked, setLasts] = useState<Lasts>(lastsFor("reset-weekly"));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [done, setDone] = useState("");

  const tool = tools.find((p) => p.id === toolId) ?? tools[0];
  const quota = tool ? data.providerQuotas[tool.id] : undefined;
  const units: { value: Unit; label: string }[] = [
    ...LIMITS.filter((w) => quota && planWindow(quota, w.value)),
    { value: "usd", label: "Dollars" },
  ];
  const unit = units.some((u) => u.value === picked) ? picked : units[0].value;
  const resets = resetsFor(data, tool ? [tool.id] : [], unit);
  const lasts = fitLasts(lastsPicked, resets);
  const ends = endsOf(lasts);

  const existing = tool ? ownShares(squad, data.nodeId, tool.displayName, unit === "usd" ? null : unit, now) : [];
  const alreadyIn = unit === "usd" ? 0 : existing.reduce((sum, s) => sum + (s.planShare?.percent ?? 0), 0);
  const remainingCap = Math.max(0, 100 - Math.round(alreadyIn));
  const effectivePercent = Math.min(percent, Math.max(1, remainingCap));
  const toolState = tool ? setup.state(tool) : null;
  const needsDownload = tool ? setup.needsDownload(tool.id) : false;
  const once = unit !== "usd" && isOnce(ends, unit);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !tool) return;
    if (unit !== "usd" && remainingCap <= 0) {
      return setProblem(`You already have 100% of this ${unit === "session" ? "5-hour" : "weekly"} limit in the pool.`);
    }
    const cleanUsd = dollars.replace(/[$,\s]/g, "");
    const parsedUsd = PLAIN_NUMBER.test(cleanUsd) ? Number(cleanUsd) : NaN;
    const roundedUsd = Number.isFinite(parsedUsd) ? Math.round(parsedUsd * 100) / 100 : NaN;
    if (unit === "usd" && !(Number.isFinite(roundedUsd) && roundedUsd >= MIN_DOLLARS && roundedUsd <= MAX_DOLLARS)) {
      return setProblem("Enter a dollar amount between $0.01 and $100,000.");
    }
    const durationErr = endsError(lasts);
    if (durationErr || !ends) return setProblem(durationErr ?? "Enter how long to share it for.");

    setBusy(true);
    setProblem("");
    setDone("");
    try {
      // Explicit download & test confirmation right inside the form, matching ShareSheet.
      if (!setup.state(tool).ready && !(await setup.prepare(tool.id))) {
        const after = setup.state(tool);
        setProblem(`${tool.displayName}: ${after.text}.${after.fix ? ` ${after.fix}` : ""}`);
        return;
      }
      await onContribute({
        squadId: squad.id,
        localProviderId: tool.id,
        planShare: unit === "usd" ? null : { window: unit, percent: effectivePercent },
        usd: unit === "usd" ? roundedUsd : null,
        ends,
      });
      setDone(`Added ${unit === "usd" ? usdShort(roundedUsd) : `${effectivePercent}%`} to the pool.`);
    } catch (error) {
      setProblem(explain(error));
    } finally {
      setBusy(false);
    }
  }

  if (!tools.length || !tool) return <p>Add a tool in Settings first.</p>;

  const helper =
    done ||
    (unit === "usd"
      ? `Dollars are estimates at API prices.${lasts.pick === "never" ? " They refill every week." : ""}`
      : remainingCap <= 0
        ? "You already have 100% of this limit in the pool."
        : existing.length > 0 && once
          ? `This adds to the ${Math.round(alreadyIn)}% you already put in.`
          : once
            ? "They get this once. It doesn't refill."
            : `${existing.length > 0 ? `You already have ${Math.round(alreadyIn)}% in. ` : ""}Refills each time your ${unit === "session" ? "5-hour" : "weekly"} limit resets${lasts.pick === "never" ? "" : ", until the time is up"}.`);

  return (
    <form className="give-form" onSubmit={(event) => void submit(event)} noValidate>
      {tools.length > 1 && <Options label="Tool" value={tool.id} onChange={setToolId} options={tools.map((p) => ({ value: p.id, label: p.displayName }))} />}
      {toolState && !toolState.ready && (
        <p className="muted text-[13px]" role="status">
          {needsDownload && !toolState.busy ? `${tool.displayName} needs a ${DOWNLOAD} add-on before friends can use it.` : `${tool.displayName}: ${toolState.text}.${toolState.fix ? ` ${toolState.fix}` : ""}`}
        </p>
      )}
      <Options<Unit> label="Share as" value={unit} onChange={setPicked} options={units} />
      {unit === "usd" ? (
        <input
          className="field"
          inputMode="decimal"
          aria-label="Dollars to add"
          placeholder="Dollars, like 10"
          value={dollars}
          onChange={(event) => {
            setDollars(event.target.value);
            setProblem("");
          }}
        />
      ) : (
        <label className="slide">
          <input
            type="range"
            min={1}
            max={Math.max(1, remainingCap)}
            disabled={remainingCap <= 0}
            value={effectivePercent}
            aria-label="Percent to add"
            onChange={(event) => {
              setPercent(Number(event.target.value));
              setProblem("");
            }}
          />
          <output className="num">{remainingCap <= 0 ? "0%" : `${effectivePercent}%`}</output>
        </label>
      )}
      <LastsPicker
        label="For how long"
        value={lasts}
        resets={resets}
        invalid={!!problem && (!ends || !!endsError(lasts))}
        onChange={(next) => {
          setLasts(next);
          setProblem("");
        }}
      />
      <button type="submit" className="btn solid" disabled={busy || toolState?.busy || (unit !== "usd" && remainingCap <= 0)}>
        {toolState?.busy
          ? "Getting it ready"
          : busy
            ? "Adding"
            : needsDownload
              ? `Download and add ${unit === "usd" ? "dollars" : `${effectivePercent}%`}`
              : `Add ${unit === "usd" ? "dollars" : `${effectivePercent}%`} to the pool`}
      </button>
      <p className="muted text-[13px]" role="status">
        {helper}
      </p>
      <Problem agentGoal="share" onError={setProblem}>
        {problem}
      </Problem>
    </form>
  );
}
