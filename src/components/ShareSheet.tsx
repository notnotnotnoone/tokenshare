import { useEffect, useRef, useState, type CSSProperties, type FormEvent } from "react";
import { Check, ChevronRight } from "lucide-react";
import { explain, type ShareLimits, FRIEND_SETUP_PROMPT } from "../lib/api";
import {
  compactTokens,
  DEFAULT_FLOOR,
  durationText,
  everyWindow,
  isOnce,
  joinNames,
  percentText,
  planWindow,
  previewColor,
  shareText,
  usdShort,
  windowName,
  type Limit,
} from "../lib/model";
import { DOWNLOAD, type SetupTools } from "../lib/useSetup";
import type { DashboardSnapshot, PlanWindow } from "../types";
import { DAY, endsError, endsOf, endsText, fitLasts, HOUR, lastsFor, LastsPicker, resetsFor, type Lasts } from "./Lasts";
import { CopyButton, Options, Problem, Sheet, Units } from "./ui";

const PLAIN_NUMBER = /^\d+(?:\.\d+)?$/;
const MIN_DOLLARS = 0.01;
const MAX_DOLLARS = 100_000;
const MIN_PERCENT = 1;
const MAX_PERCENT = 100;
const MAX_TOKENS = 10_000_000_000;

/** Reads a typed amount (plain decimal only, no scientific notation). Blank is null; unusable is NaN. */
function amount(text: string): number | null {
  const clean = text.replace(/[$%,\s]/g, "");
  if (!clean) return null;
  if (!PLAIN_NUMBER.test(clean)) return NaN;
  const value = Number(clean);
  return Number.isFinite(value) && value > 0 ? value : NaN;
}

const usable = (value: number | null): value is number => value !== null && !Number.isNaN(value);

export function ShareSheet({
  data,
  setup,
  to,
  onSend,
  onClose,
}: {
  data: DashboardSnapshot;
  setup: SetupTools;
  /** Who it goes to. Null makes a one-time code instead. */
  to: { name: string; everyone: boolean } | null;
  /** Sends it and closes this, or makes a code for the typed name and returns that. */
  onSend: (limits: ShareLimits, name: string) => Promise<string | null>;
  onClose: () => void;
}) {
  const providers = data.localProviders.filter((p) => p.enabled);
  const ready = providers.filter((p) => setup.state(p).ready);
  const fallback = providers.find((p) => setup.found(p.id)) ?? providers[0];
  const defaults = ready.length ? ready : fallback ? [fallback] : [];

  const [name, setName] = useState(to?.name ?? "");
  /** Null until the choice is touched, so tools that turn out ready are still picked. */
  const [chosen, setChosen] = useState<string[] | null>(null);
  // Default to the first readable plan window, falling back to dollars on manual/unmeasured plans.
  const [unit, setUnit] = useState<PlanWindow | "usd">(() => {
    const ids = defaults.map((p) => p.id);
    if (ids.length && ids.every((id) => planWindow(data.providerQuotas[id], "session"))) return "session";
    if (ids.length && ids.every((id) => planWindow(data.providerQuotas[id], "weekly"))) return "weekly";
    return "usd";
  });
  const [percentTyped, setPercentTyped] = useState("20");
  const [cap, setCap] = useState<number | "other">(15);
  const [otherCap, setOtherCap] = useState("");
  const [lastsPicked, setLasts] = useState<Lasts>(lastsFor(7 * DAY));
  const [more, setMore] = useState(false);
  const [tokenCap, setTokenCap] = useState("");
  /** Null means the usual one for the kind of limit picked. */
  const [ownFloor, setOwnFloor] = useState<number | null>(null);
  const [refill, setRefill] = useState(0);
  const [problem, setProblem] = useState<{ field: "name" | "tools" | "amount" | "lasts" | "tokens" | "all"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [made, setMade] = useState<{ code: string; name: string } | null>(null);
  const copyCodeRef = useRef<HTMLButtonElement>(null);
  const toolStatusRefs = useRef<Record<string, HTMLElement | null>>({});

  useEffect(() => {
    if (made) copyCodeRef.current?.focus();
  }, [made]);

  const picked = chosen ? providers.filter((p) => chosen.includes(p.id)) : defaults;
  const toolNames = joinNames(picked.map((p) => p.displayName));

  const inPlan = unit !== "usd";
  const typedPercent = amount(percentTyped);
  const percent = usable(typedPercent) && typedPercent >= MIN_PERCENT && typedPercent <= MAX_PERCENT ? typedPercent : null;
  const rawDollars = cap === "other" ? amount(otherCap) : cap;
  const dollars = usable(rawDollars) && rawDollars >= MIN_DOLLARS && rawDollars <= MAX_DOLLARS ? Math.round(rawDollars * 100) / 100 : null;
  const resets = resetsFor(data, picked.map((p) => p.id), unit);
  const lasts = fitLasts(lastsPicked, resets);
  const ends = endsOf(lasts);
  const tokens = amount(tokenCap);
  const validTokens = usable(tokens) && Number.isInteger(tokens) && tokens >= 1 && tokens <= MAX_TOKENS ? tokens : null;
  const floor = ownFloor ?? (inPlan ? 0 : DEFAULT_FLOOR);
  const unreadable = inPlan ? picked.filter((p) => !planWindow(data.providerQuotas[p.id], unit)) : [];
  const preparing = picked.some((p) => setup.state(p).busy);
  const downloads = picked.some((p) => setup.needsDownload(p.id));
  const color = previewColor(made?.name ?? name);

  const policy = {
    mode: floor ? ("combined" as const) : ("perFriendBudget" as const),
    planShare: inPlan ? { window: unit, percent: percent ?? 0 } : null,
    maxCostUsd: !inPlan && dollars !== null ? dollars : null,
    maxTokens: validTokens,
    windowSecs: inPlan ? null : refill || null,
  };
  const lastsText = endsText(ends, unit);
  const big = inPlan ? (percent === null ? "?" : percentText(percent)) : dollars !== null ? usdShort(dollars) : "$";
  const once = inPlan && isOnce(ends, unit);
  const dollarOverTime = !inPlan && !refill && ends?.kind === "after";
  const unitText = inPlan
    ? `of ${once ? "your" : "every"} ${windowName(unit)}`
    : dollarOverTime
      ? `over ${durationText(ends.secs)}`
      : everyWindow(refill || null);
  const drawn: Limit = inPlan
    ? { kind: "plan", window: unit, cap: 100, left: percent ?? 0 }
    : dollars !== null
      ? { kind: "usd", cap: dollars, left: dollars }
      : { kind: "open" };

  // Summarize active non-default settings inside collapsed "More limits".
  const activeMore: string[] = [];
  if (inPlan && floor > 0) activeMore.push(`${floor}% floor`);
  if (!inPlan && ownFloor !== null && ownFloor !== DEFAULT_FLOOR) activeMore.push(floor > 0 ? `${floor}% floor` : "no floor");
  if (!inPlan && refill > 0) activeMore.push(everyWindow(refill));
  if (validTokens !== null) activeMore.push(`${compactTokens(validTokens)} tokens`);

  const clear = () => setProblem(null);
  const title = !to ? "Make a one-time code" : `Share with ${to.everyone ? "everyone" : to.name}`;
  const howLong = to ? "How long can they use it?" : "How long does the code work?";
  let submitText = downloads ? "Download and create code" : "Create code";
  if (to) submitText = downloads ? "Download and share" : "Share";
  if (busy) submitText = to ? "Sending" : "Creating code";
  if (preparing) submitText = "Getting it ready";

  function toggle(id: string) {
    const ids = picked.map((p) => p.id);
    setChosen(ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]);
    clear();
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (!to && !name.trim()) return setProblem({ field: "name", text: "Add a name so you know whose code this is." });
    if (!picked.length) return setProblem({ field: "tools", text: "Pick at least one tool." });
    if (inPlan && percent === null) return setProblem({ field: "amount", text: "Enter a percent from 1 to 100." });
    if (!inPlan && dollars === null) return setProblem({ field: "amount", text: "Enter a dollar amount between $0.01 and $100,000." });
    if (unreadable.length) return setProblem({ field: "amount", text: `Switch to dollars, or leave out ${joinNames(unreadable.map((p) => p.displayName))}.` });
    const durationErr = endsError(lasts);
    if (durationErr || !ends) return setProblem({ field: "lasts", text: durationErr ?? "Enter how long it should last." });
    if (tokens !== null && validTokens === null) {
      setMore(true);
      return setProblem({ field: "tokens", text: "Enter a whole number of tokens up to 10,000,000,000, or leave it blank." });
    }
    clear();
    setBusy(true);
    try {
      // A share of a tool that doesn't start would only fail later, on the friend's side.
      for (const tool of picked) {
        if (!setup.state(tool).ready && !(await setup.prepare(tool.id))) {
          setProblem({ field: "tools", text: `${tool.displayName} isn't ready yet — see the note above.` });
          toolStatusRefs.current[tool.id]?.scrollIntoView({ behavior: "smooth", block: "nearest" });
          return;
        }
      }
      const limits = { localProviderIds: picked.map((p) => p.id), ...policy, lenderMinRemainingPct: floor || null, ends };
      const code = await onSend(limits, name.trim());
      if (code === null) return;
      // Kept as picked, so the message still matches the code if a tool changes state meanwhile.
      setChosen(picked.map((p) => p.id));
      setMade({ code, name: name.trim() });
    } catch (error) {
      setProblem({ field: "all", text: explain(error) });
    } finally {
      setBusy(false);
    }
  }

  let summary: string;
  if (dollarOverTime && ends?.kind === "after") {
    const caps = [policy.maxCostUsd ? usdShort(policy.maxCostUsd) : null, policy.maxTokens ? `${compactTokens(policy.maxTokens)} tokens` : null].filter(Boolean);
    summary = caps.length ? `${caps.join(" or ")} over ${durationText(ends.secs)}` : `${shareText(policy, once)}, ${endsText(ends, unit, "my")}`;
  } else {
    summary = `${shareText(policy, once)}${ends?.kind === "never" ? "" : `, ${endsText(ends, unit, "my")}`}`;
  }
  const message = made && `Hey ${made.name}, you can use my ${toolNames}: ${summary}. Paste this into TokenShare:\n\n${made.code}`;

  return (
    <Sheet title={title} split locked={busy || preparing} onClose={onClose}>
      <div className="card preview" style={color} aria-hidden="true">
        <span className="card-top">
          <span className="truncate">{(made?.name ?? name.trim()) || "Your friend"}</span>
        </span>
        <span className="num" style={{ "--len": Math.max(5, big.length) } as CSSProperties}>
          {big}
        </span>
        <span className="text-[13px]" style={{ fontWeight: 500 }}>
          {unitText}
          {!dollarOverTime && lastsText && `, ${lastsText}`}
        </span>
        <span className="mt-auto text-[13px]" style={{ fontWeight: 500 }}>
          {inPlan && <span className="mb-1 block text-[11px] opacity-80">{percent === null ? "?%" : percentText(percent)} of your plan</span>}
          <Units limit={drawn} />
          {toolNames || "No tool picked"}
          {validTokens !== null && `. At most ${compactTokens(validTokens)} tokens`}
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
            <CopyButton buttonRef={copyCodeRef} text={made.code} className="btn solid" onError={(text) => setProblem({ field: "all", text })}>
              Copy code
            </CopyButton>
          </div>
          <div className="help">
            <p className="muted">New to TokenShare? Their own agent can set it up from this. Then they enter the code themselves.</p>
            <CopyButton text={FRIEND_SETUP_PROMPT} onError={(text) => setProblem({ field: "all", text })}>
              Copy setup instructions
            </CopyButton>
          </div>
          <Problem agentGoal="share" onError={(text) => setProblem({ field: "all", text })}>
            {problem?.text}
          </Problem>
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
        <form className="share-form" onSubmit={(event) => void submit(event)} noValidate>
          <h2>{title}</h2>
          {!to && <p>For someone you don't want to invite. Whoever has the code can use it.</p>}
          {!to && (
            <>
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
            </>
          )}

          <span className="label">What can they use?</span>
          <div className="toggles" role="group" aria-label="What can they use?">
            {providers.map((p) => (
              <button key={p.id} type="button" aria-pressed={picked.includes(p)} onClick={() => toggle(p.id)}>
                <Check size={15} aria-hidden="true" />
                <span className="truncate">{p.displayName}</span>
              </button>
            ))}
          </div>
          {!to && providers.length > 1 && <p className="muted mt-2 text-[13px]">One code works for everything you pick.</p>}
          {picked.map((p) => {
            const at = setup.state(p);
            if (at.fix) {
              return (
                <div
                  key={p.id}
                  ref={(node) => {
                    toolStatusRefs.current[p.id] = node;
                  }}
                >
                  <Problem agentGoal="share" onError={(text) => setProblem({ field: "all", text })}>
                    {`${p.displayName}: ${at.text}. ${at.fix}`}
                  </Problem>
                </div>
              );
            }
            return at.ready ? null : (
              <p
                key={p.id}
                ref={(node) => {
                  toolStatusRefs.current[p.id] = node;
                }}
                className="muted mt-2 text-[13px]"
                role="status"
              >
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
                  {once ? `They get this once. It doesn't refill.` : `Refills each time your ${windowName(unit)} resets.`}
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

          <span className="label">{howLong}</span>
          <LastsPicker
            label={howLong}
            value={lasts}
            resets={resets}
            invalid={problem?.field === "lasts"}
            onChange={(value) => {
              setLasts(value);
              clear();
            }}
          />
          {to && ends?.kind === "after" && (
            <p className="muted mt-2 text-[13px]">{to.everyone ? "Starts when the first of them accepts." : "Starts when they accept."}</p>
          )}
          {ends?.kind === "reset" && picked.length > 1 && <p className="muted mt-2 text-[13px]">Each tool stops at its own reset.</p>}

          <button type="button" className="more" aria-expanded={more} onClick={() => setMore(!more)}>
            <ChevronRight size={15} aria-hidden="true" />
            <span>More limits</span>
            {!more && activeMore.length > 0 && <span className="muted font-normal">· {activeMore.join(" · ")}</span>}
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
          <Problem agentGoal="share" onError={(text) => setProblem({ field: "all", text })}>
            {problem?.text}
          </Problem>
          <div className="actions sticky-actions">
            <button type="button" className="btn" disabled={busy || preparing} onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="btn solid" disabled={busy || preparing}>
              {submitText}
            </button>
          </div>
        </form>
      )}
    </Sheet>
  );
}
