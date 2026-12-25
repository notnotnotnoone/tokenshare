import { useState, type CSSProperties, type FormEvent } from "react";
import { Check, ChevronRight } from "lucide-react";
import { explain, type CreateGrantInput } from "../lib/api";
import {
  compactTokens,
  DEFAULT_FLOOR,
  durationText,
  everyWindow,
  joinNames,
  percentText,
  planWindow,
  previewColor,
  shareText,
  usdShort,
  windowName,
  WINDOW_SECS,
  type Limit,
} from "../lib/model";
import { DOWNLOAD, type SetupTools } from "../lib/useSetup";
import type { DashboardSnapshot, PlanWindow } from "../types";
import { CopyButton, Options, Problem, Sheet, Units } from "./ui";

const HOUR = 3600;
const DAY = 24 * HOUR;
type Lasts = number | "none" | "custom";

/** Reads a typed amount. Blank is null; anything unusable is NaN. */
function amount(text: string): number | null {
  const clean = text.replace(/[$%,\s]/g, "");
  if (!clean) return null;
  const value = Number(clean);
  return Number.isFinite(value) && value > 0 ? value : NaN;
}

const usable = (value: number | null): value is number => value !== null && !Number.isNaN(value);

export function ShareSheet({
  data,
  setup,
  onCreate,
  onClose,
}: {
  data: DashboardSnapshot;
  setup: SetupTools;
  /** Makes the code and returns it. */
  onCreate: (input: CreateGrantInput) => Promise<string>;
  onClose: () => void;
}) {
  const providers = data.localProviders.filter((p) => p.enabled);
  const [name, setName] = useState("");
  /** Null until the choice is touched, so tools that turn out ready are still picked. */
  const [chosen, setChosen] = useState<string[] | null>(null);
  const [unit, setUnit] = useState<PlanWindow | "usd">("session");
  const [percentTyped, setPercentTyped] = useState("20");
  const [cap, setCap] = useState<number | "other">(15);
  const [otherCap, setOtherCap] = useState("");
  const [lasts, setLasts] = useState<Lasts>(7 * DAY);
  const [customCount, setCustomCount] = useState("3");
  const [customUnit, setCustomUnit] = useState(DAY);
  const [more, setMore] = useState(false);
  const [tokenCap, setTokenCap] = useState("");
  /** Null means the usual one for the kind of limit picked. */
  const [ownFloor, setOwnFloor] = useState<number | null>(null);
  const [refill, setRefill] = useState(0);
  const [problem, setProblem] = useState<{ field: "name" | "tools" | "amount" | "lasts" | "tokens" | "all"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [made, setMade] = useState<{ code: string; name: string } | null>(null);

  const ready = providers.filter((p) => setup.state(p).ready);
  const fallback = providers.find((p) => setup.found(p.id)) ?? providers[0];
  const defaults = ready.length ? ready : fallback ? [fallback] : [];
  const picked = chosen ? providers.filter((p) => chosen.includes(p.id)) : defaults;
  const toolNames = joinNames(picked.map((p) => p.displayName));

  const inPlan = unit !== "usd";
  const typedPercent = amount(percentTyped);
  const percent = usable(typedPercent) && typedPercent <= 100 ? typedPercent : null;
  const dollars = cap === "other" ? amount(otherCap) : cap;
  const count = amount(customCount);
  const lastsSecs = lasts === "none" ? null : lasts === "custom" ? (usable(count) ? Math.round(count * customUnit) : NaN) : lasts;
  const tokens = amount(tokenCap);
  const floor = ownFloor ?? (inPlan ? 0 : DEFAULT_FLOOR);
  const unreadable = inPlan ? picked.filter((p) => !planWindow(data.providerQuotas[p.id], unit)) : [];
  const preparing = picked.some((p) => setup.state(p).busy);
  const downloads = picked.some((p) => setup.needsDownload(p.id));
  const color = previewColor(made?.name ?? name);

  const policy = {
    mode: floor ? ("combined" as const) : ("perFriendBudget" as const),
    planShare: inPlan ? { window: unit, percent: percent ?? 0 } : null,
    maxCostUsd: !inPlan && usable(dollars) ? dollars : null,
    maxTokens: usable(tokens) ? tokens : null,
    windowSecs: inPlan ? null : refill || null,
  };
  const lastsText = lastsSecs === null ? "until you end it" : Number.isNaN(lastsSecs) ? "" : `for ${durationText(lastsSecs)}`;
  const big = inPlan ? (percent === null ? "?" : percentText(percent)) : usable(dollars) ? usdShort(dollars) : "$";
  const once = inPlan && lastsSecs !== null && lastsSecs <= WINDOW_SECS[unit];
  const unitText = inPlan ? `of ${once ? "your" : "every"} ${windowName(unit)}` : everyWindow(refill || null);
  const drawn: Limit = inPlan
    ? { kind: "plan", window: unit, cap: 100, left: percent ?? 0 }
    : usable(dollars)
      ? { kind: "usd", cap: dollars, left: dollars }
      : { kind: "open" };

  const clear = () => setProblem(null);

  function toggle(id: string) {
    const ids = picked.map((p) => p.id);
    setChosen(ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]);
    clear();
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (!name.trim()) return setProblem({ field: "name", text: "Add a name so you know whose code this is." });
    if (!picked.length) return setProblem({ field: "tools", text: "Pick at least one tool." });
    if (inPlan && percent === null) return setProblem({ field: "amount", text: "Enter a percent above zero, up to 100." });
    if (!inPlan && !usable(dollars)) return setProblem({ field: "amount", text: "Enter a dollar amount above zero." });
    if (unreadable.length) return setProblem({ field: "amount", text: `Switch to dollars, or leave out ${joinNames(unreadable.map((p) => p.displayName))}.` });
    if (lastsSecs !== null && !(lastsSecs >= 60)) return setProblem({ field: "lasts", text: "Enter how long the code should last." });
    if (tokens !== null && !Number.isInteger(tokens)) {
      setMore(true);
      return setProblem({ field: "tokens", text: "Enter tokens as a whole number, or leave it blank." });
    }
    clear();
    setBusy(true);
    try {
      // A code for a tool that doesn't start would only fail later, on the friend's side.
      for (const tool of picked) {
        if (!setup.state(tool).ready && !(await setup.prepare(tool.id))) return;
      }
      const code = await onCreate({
        borrowerName: name.trim(),
        localProviderIds: picked.map((p) => p.id),
        ...policy,
        lenderMinRemainingPct: floor || null,
        expiresInSecs: lastsSecs,
      });
      // Kept as picked, so the message still matches the code if a tool changes state meanwhile.
      setChosen(picked.map((p) => p.id));
      setMade({ code, name: name.trim() });
    } catch (error) {
      setProblem({ field: "all", text: explain(error) });
    } finally {
      setBusy(false);
    }
  }

  const summary = `${shareText(policy, lastsSecs)}${lastsSecs === null ? "" : `, ${lastsText}`}`;
  const message = made && `Hey ${made.name}, you can use my ${toolNames}: ${summary}. Paste this into TokenShare:\n\n${made.code}`;

  return (
    <Sheet title="Share with a friend" split onClose={onClose}>
      <div className="card preview" style={color} aria-hidden="true">
        <span className="card-top">
          <span className="truncate">{(made?.name ?? name.trim()) || "Your friend"}</span>
        </span>
        <span className="num" style={{ "--len": Math.max(5, big.length) } as CSSProperties}>
          {big}
        </span>
        <span className="text-[13px]" style={{ fontWeight: 500 }}>
          {unitText}
          {lastsText && `, ${lastsText}`}
        </span>
        <span className="mt-auto text-[13px]" style={{ fontWeight: 500 }}>
          <Units limit={drawn} />
          {toolNames || "No tool picked"}
          {usable(tokens) && `. At most ${compactTokens(tokens)} tokens`}
          {floor > 0 && `. Stops if you hit ${floor}%`}
        </span>
      </div>

      {made && message ? (
        <div className="self-center">
          <h2>Send this to {made.name}</h2>
          <p>
            They paste it into TokenShare and can use your {toolNames}. Anyone who has the code can use it, so send it privately.
          </p>
          <p className="code">{made.code}</p>
          <div className="actions">
            <CopyButton text={message} onError={(text) => setProblem({ field: "all", text })}>
              Copy message
            </CopyButton>
            <CopyButton text={made.code} className="btn solid" onError={(text) => setProblem({ field: "all", text })}>
              Copy code
            </CopyButton>
          </div>
          <Problem>{problem?.text}</Problem>
          <p className="mt-4">
            {setup.setup?.keepRunning
              ? "It works whenever this computer is on and awake, even with this window closed."
              : "Keep TokenShare open. Friends can only use your tools while it's running."}
          </p>
          <button type="button" className="btn mt-3" onClick={onClose}>
            Done
          </button>
        </div>
      ) : (
        <form onSubmit={(event) => void submit(event)} noValidate>
          <h2>Share with a friend</h2>
          <label className="label" htmlFor="friend-name">
            Who is it for?
          </label>
          <input
            id="friend-name"
            className="field"
            placeholder="Friend's name"
            maxLength={40}
            autoComplete="off"
            spellCheck={false}
            data-first
            aria-invalid={problem?.field === "name"}
            value={name}
            onChange={(event) => {
              setName(event.target.value);
              clear();
            }}
          />

          <span className="label">What can they use?</span>
          <div className="toggles" role="group" aria-label="What can they use?">
            {providers.map((p) => (
              <button key={p.id} type="button" aria-pressed={picked.includes(p)} onClick={() => toggle(p.id)}>
                <Check size={15} aria-hidden="true" />
                <span className="truncate">{p.displayName}</span>
              </button>
            ))}
          </div>
          {providers.length > 1 && <p className="muted mt-2 text-[13px]">One code works for everything you pick.</p>}
          {picked.map((p) => {
            const at = setup.state(p);
            if (at.fix) {
              return (
                <Problem key={p.id}>
                  {p.displayName}: {at.text}. {at.fix}
                </Problem>
              );
            }
            return at.ready ? null : (
              <p key={p.id} className="muted mt-2 text-[13px]" role="status">
                {setup.needsDownload(p.id) && !at.busy ? `${p.displayName} needs a ${DOWNLOAD} add-on before friends can use it.` : `${p.displayName}: ${at.text}.`}
              </p>
            );
          })}

          <span className="label">How much?</span>
          <Options<PlanWindow | "usd">
            label="How much?"
            value={unit}
            onChange={(value) => {
              setUnit(value);
              clear();
            }}
            options={[
              { value: "session", label: "5-hour limit" },
              { value: "weekly", label: "Weekly limit" },
              { value: "usd", label: "Dollars" },
            ]}
          />
          {inPlan ? (
            <>
              <div className="percent" style={color}>
                <input
                  type="range"
                  min={1}
                  max={100}
                  value={percent ?? 1}
                  style={{ "--p": (Math.max(1, percent ?? 1) - 1) / 99 } as CSSProperties}
                  aria-label={`Percent of your ${windowName(unit)}`}
                  aria-valuetext={`${percent ?? 0}% of your ${windowName(unit)}`}
                  onChange={(event) => {
                    setPercentTyped(event.target.value);
                    clear();
                  }}
                />
                <div className="suffixed">
                  <input
                    className="field"
                    inputMode="decimal"
                    aria-label="Exact percent"
                    aria-invalid={problem?.field === "amount"}
                    value={percentTyped}
                    onChange={(event) => {
                      setPercentTyped(event.target.value);
                      clear();
                    }}
                  />
                  <span aria-hidden="true">%</span>
                </div>
              </div>
              <div className="mt-2">
                <Options
                  label="Quick percents"
                  value={percent ?? 0}
                  onChange={(value) => {
                    setPercentTyped(String(value));
                    clear();
                  }}
                  options={[10, 20, 30, 50].map((v) => ({ value: v, label: `${v}%` }))}
                />
              </div>
              {unreadable.length > 0 ? (
                <>
                  <Problem>
                    TokenShare can't read the {windowName(unit)} on {joinNames(unreadable.map((p) => p.displayName))}, so it can't share a percent of it. Share dollars instead.
                  </Problem>
                  <button
                    type="button"
                    className="btn mt-2"
                    onClick={() => {
                      setUnit("usd");
                      clear();
                    }}
                  >
                    Use dollars
                  </button>
                </>
              ) : (
                <p className="muted mt-2 text-[13px]">
                  Refills each time your {windowName(unit)} resets.
                  {picked.length > 1 && " Counted separately per tool."}
                </p>
              )}
            </>
          ) : (
            <>
              <div className="mt-2">
                <Options<number | "other">
                  label="Dollars"
                  value={cap}
                  onChange={(value) => {
                    setCap(value);
                    clear();
                  }}
                  options={[...[5, 10, 15, 25, 50].map((v) => ({ value: v, label: `$${v}` })), { value: "other" as const, label: "Other" }]}
                />
              </div>
              {cap === "other" && (
                <input
                  className="field mt-2"
                  inputMode="decimal"
                  placeholder="Dollars, like 40"
                  aria-label="Dollars"
                  autoFocus
                  aria-invalid={problem?.field === "amount"}
                  value={otherCap}
                  onChange={(event) => {
                    setOtherCap(event.target.value);
                    clear();
                  }}
                />
              )}
              <p className="muted mt-2 text-[13px]">
                Estimated at API prices, not what your plan costs you.{picked.length > 1 && " All the tools share this one amount."}
              </p>
            </>
          )}

          <span className="label">How long does the code work?</span>
          <Options<Lasts>
            label="How long does the code work?"
            value={lasts}
            onChange={(value) => {
              setLasts(value);
              clear();
            }}
            options={[
              { value: 2 * HOUR, label: "2 hours" },
              { value: DAY, label: "1 day" },
              { value: 7 * DAY, label: "7 days" },
              { value: 20 * DAY, label: "20 days" },
              { value: "none", label: "No end" },
              { value: "custom", label: "Custom" },
            ]}
          />
          {lasts === "custom" && (
            <div className="beside">
              <input
                className="field"
                inputMode="decimal"
                aria-label="How many hours or days"
                autoFocus
                aria-invalid={problem?.field === "lasts"}
                value={customCount}
                onChange={(event) => {
                  setCustomCount(event.target.value);
                  clear();
                }}
              />
              <Options
                label="Hours or days"
                value={customUnit}
                onChange={setCustomUnit}
                options={[
                  { value: HOUR, label: "Hours" },
                  { value: DAY, label: "Days" },
                ]}
              />
            </div>
          )}

          <button type="button" className="more" aria-expanded={more} onClick={() => setMore(!more)}>
            <ChevronRight size={15} aria-hidden="true" />
            More limits
          </button>
          {more && (
            <>
              <span className="label mt-2!">Stop them when you're down to</span>
              <Options
                label="Stop them when you're down to"
                value={floor}
                onChange={setOwnFloor}
                options={[...[20, 30, 50, 70].map((v) => ({ value: v, label: `${v}%` })), { value: 0, label: "Never" }]}
              />
              {!inPlan && (
                <>
                  <span className="label">Refill the dollars</span>
                  <Options
                    label="Refill the dollars"
                    value={refill}
                    onChange={setRefill}
                    options={[
                      { value: 5 * HOUR, label: "Every 5 hours" },
                      { value: DAY, label: "Every day" },
                      { value: 7 * DAY, label: "Every week" },
                      { value: 0, label: "Never" },
                    ]}
                  />
                </>
              )}
              <label className="label" htmlFor="token-cap">
                Token cap, if you want one
              </label>
              <input
                id="token-cap"
                className="field"
                inputMode="numeric"
                placeholder="Like 2,000,000"
                aria-invalid={problem?.field === "tokens"}
                value={tokenCap}
                onChange={(event) => {
                  setTokenCap(event.target.value);
                  clear();
                }}
              />
            </>
          )}

          <p className="mt-3">Prompts run on this computer as you. Only share with people you trust.</p>
          <Problem>{problem?.text}</Problem>
          <div className="actions">
            <button type="button" className="btn" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="btn solid" disabled={busy || preparing}>
              {preparing ? "Getting it ready" : busy ? "Creating code" : downloads ? "Download and create code" : "Create code"}
            </button>
          </div>
        </form>
      )}
    </Sheet>
  );
}
