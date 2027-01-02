import { useEffect, useRef, useState, type CSSProperties, type FormEvent } from "react";
import { Check, ChevronRight } from "lucide-react";
import { explain, type ShareLimits, FRIEND_SETUP_PROMPT } from "../lib/api";
import { compactTokens, DEFAULT_FLOOR, previewColor, usdShort } from "../lib/model";
import { DOWNLOAD, type SetupTools } from "../lib/useSetup";
import type { DashboardSnapshot, Grant } from "../types";
import { DAY, endsError, endsOf, endsText, fitLasts, HOUR, lastsFor, LastsPicker, resetsFor, type Lasts } from "./Lasts";
import { CopyButton, Options, Problem, Sheet, Units } from "./ui";
import { ceiling, convert, limitsFor, pct, toolOf, type Limit, type Tool } from "../lib/share";

const MAX_TOKENS = 10_000_000_000;
const MAX_DOLLARS = 100_000;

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
  /** What they already have on each tool. Saving changes it. */
  const [had] = useState(() => {
    const found: Record<string, Grant> = {};
    for (const g of data.issuedGrants) {
      if (!to || !g.direct || g.revoked || !(g.policy.planShare || g.policy.maxCostUsd) || g.direct.everyone !== to.everyone) continue;
      if (to.everyone || g.borrowerName === to.name) found[g.localProviderId] = g;
    }
    return found;
  });

  const [name, setName] = useState(to?.name ?? "");
  const [toolId, setToolId] = useState(() => (providers.find((p) => had[p.id]) ?? providers.find((p) => setup.state(p).ready) ?? providers[0])?.id ?? "");
  /** Only what was changed here. The rest stays as they have it. */
  const [drafts, setDrafts] = useState<Record<string, number>>({});
  /** Null until picked. */
  const [pickedLasts, setLasts] = useState<Lasts | null>(null);
  const [more, setMore] = useState(false);
  const [tokenCap, setTokenCap] = useState("");
  /** Null means the usual one for the kind of limit. */
  const [ownFloor, setOwnFloor] = useState<number | null>(null);
  /** Only for tools shared in dollars. */
  const [refill, setRefill] = useState(0);
  const [problem, setProblem] = useState<{ field: "name" | "amount" | "lasts" | "tokens" | "all"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [made, setMade] = useState<{ code: string; name: string } | null>(null);
  const copyCodeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (made) copyCodeRef.current?.focus();
  }, [made]);

  const provider = providers.find((p) => p.id === toolId);
  const tool = toolOf(provider?.kind);
  const limits = tool ? limitsFor(tool, data.providerQuotas[toolId], Date.now()) : [];
  const priced = tool !== null && limits.some((l) => l.left !== null);
  const max = tool ? ceiling(tool, limits) : { percent: 100, by: null };

  // Shares are percents of the week. One made on the 5-hour limit is shown converted, its use too.
  const asWeek = (g: Grant, points: number) => {
    const t = toolOf(providers.find((p) => p.id === g.localProviderId)?.kind);
    return g.policy.planShare && t ? convert(t, points, g.policy.planShare.window, "weekly") : 0;
  };
  const weekOf = (g: Grant) => asWeek(g, g.policy.planShare?.percent ?? 0);
  /** Where a tool's limits can't be read, there is nothing to take a percent of, so it is shared in dollars. */
  const readable = (id: string) => {
    const t = toolOf(providers.find((p) => p.id === id)?.kind);
    return t !== null && limitsFor(t, data.providerQuotas[id], Date.now()).some((l) => l.left !== null);
  };
  const saved = (id: string) => (!had[id] ? 0 : readable(id) ? weekOf(had[id]) : (had[id].policy.maxCostUsd ?? 0));
  const amountOf = (id: string) => drafts[id] ?? saved(id);
  const show = (id: string, value: number) => (readable(id) ? pct(value) : usdShort(value));
  const amount = amountOf(toolId);
  const changed = providers.filter((p) => amountOf(p.id) > 0 && (!had[p.id] || amountOf(p.id) !== saved(p.id)));

  const usedOf = (g: Grant) => asWeek(g, g.usage.planUsedPct ?? 0);
  const left = Math.max(0, amount - (had[toolId] ? usedOf(had[toolId]) : 0));
  const others = data.issuedGrants
    .filter((g) => !g.revoked && g.localProviderId === toolId && g.id !== had[toolId]?.id)
    .reduce((sum, g) => sum + Math.max(0, weekOf(g) - usedOf(g)), 0);

  const lasts = pickedLasts ?? lastsFor("never");
  const resets = resetsFor(data, [toolId], priced ? "weekly" : "usd");
  const ends = endsOf(fitLasts(lasts, resets));
  const floor = ownFloor ?? (priced ? 0 : DEFAULT_FLOOR);
  const tokens = tokenCap.trim() ? Number(tokenCap.replace(/[,\s]/g, "")) : null;
  const validTokens = tokens !== null && Number.isInteger(tokens) && tokens >= 1 && tokens <= MAX_TOKENS ? tokens : null;
  const at = provider ? setup.state(provider) : null;
  const preparing = changed.some((p) => setup.state(p).busy);
  const downloads = changed.some((p) => setup.needsDownload(p.id));
  const color = previewColor(made?.name ?? name);
  const many = changed.length > 1;

  const activeMore: string[] = [];
  if (floor > 0) activeMore.push(`${floor}% floor`);
  if (validTokens !== null) activeMore.push(`${compactTokens(validTokens)} tokens`);

  const worth = priced ? `${pct(amount)} of your week` : usdShort(amount);
  const big = show(toolId, amount);
  const clear = () => setProblem(null);
  const title = !to ? "Make a one-time code" : `Share with ${to.everyone ? "everyone" : to.name}`;
  const howLong = to ? "How long can they use it?" : "How long does the code work?";
  let submitText = downloads ? "Download and create code" : "Create code";
  if (to) submitText = Object.keys(had).length ? "Save" : downloads ? "Download and share" : "Share";
  if (busy) submitText = to ? "Sending" : "Creating code";
  if (preparing) submitText = "Getting it ready";

  const give = (weekly: number) => {
    const most = priced ? max.percent : MAX_DOLLARS;
    const places = priced ? 10 : 100;
    setDrafts({ ...drafts, [toolId]: Math.round(Math.max(0, Math.min(Number.isFinite(weekly) ? weekly : 0, most)) * places) / places });
    clear();
  };

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (!to && !name.trim()) return setProblem({ field: "name", text: "Add a name so you know whose code this is." });
    if (!changed.length) return setProblem({ field: "amount", text: priced ? "Drag a slider first." : "Enter an amount first." });
    const durationErr = endsError(lasts);
    if (durationErr || !ends) return setProblem({ field: "lasts", text: durationErr ?? "Enter how long it should last." });
    if (tokens !== null && validTokens === null) {
      setMore(true);
      return setProblem({ field: "tokens", text: "Enter a whole number of tokens up to 10,000,000,000, or leave it blank." });
    }
    clear();
    setBusy(true);
    try {
      for (const p of changed) {
        if (!setup.state(p).ready && !(await setup.prepare(p.id))) {
          setToolId(p.id);
          setProblem({ field: "all", text: `${p.displayName} isn't ready yet. See the note above.` });
          return;
        }
      }
      // A code covers the one tool on screen. Sent shares can change several at once.
      for (const p of to ? changed : [provider!]) {
        const code = await onSend(
          {
            localProviderIds: [p.id],
            mode: (ownFloor ?? (readable(p.id) ? 0 : DEFAULT_FLOOR)) ? "combined" : "perFriendBudget",
            planShare: readable(p.id) ? { window: "weekly", percent: amountOf(p.id) } : null,
            maxCostUsd: readable(p.id) ? null : amountOf(p.id),
            maxTokens: validTokens,
            windowSecs: readable(p.id) ? null : refill || null,
            lenderMinRemainingPct: (ownFloor ?? (readable(p.id) ? 0 : DEFAULT_FLOOR)) || null,
            ends,
          },
          name.trim(),
        );
        if (code !== null) setMade({ code, name: name.trim() });
      }
      if (to) onClose();
    } catch (error) {
      setProblem({ field: "all", text: explain(error) });
    } finally {
      setBusy(false);
    }
  }

  const message = made && `Hey ${made.name}, you can use my ${provider?.displayName}: ${worth}. Paste this into TokenShare:\n\n${made.code}`;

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
          {priced ? "of your week" : "to use"}
          {ends && `, ${endsText(ends, priced ? "weekly" : "usd")}`}
        </span>
        <span className="mt-auto text-[13px]" style={{ fontWeight: 500 }}>
          {priced && amount > 0 && <span className="mb-1 block text-[11px] opacity-80">{pct(left)} left to use</span>}
          <Units limit={amount <= 0 ? { kind: "open" } : priced ? { kind: "plan", window: "weekly", cap: 100, left } : { kind: "usd", cap: amount, left: amount }} />
          {provider?.displayName ?? "No tool picked"}
          {validTokens !== null && `. At most ${compactTokens(validTokens)} tokens`}
          {floor > 0 && `. Stops if you hit ${floor}%`}
        </span>
      </div>

      {made && message ? (
        <div className="self-center">
          <h2>Send this to {made.name}</h2>
          <p>They paste it into TokenShare and can use your {provider?.displayName}. Anyone who has the code can use it, so send it privately.</p>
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
          {!to && (
            <>
              <p>For someone you don't want to invite. Whoever has the code can use it.</p>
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
              <button key={p.id} type="button" aria-pressed={p.id === toolId} onClick={() => setToolId(p.id)}>
                {amountOf(p.id) > 0 && <Check size={15} aria-hidden="true" />}
                <span className="truncate">
                  {p.displayName}
                  {amountOf(p.id) > 0 && ` · ${show(p.id, amountOf(p.id))}`}
                </span>
              </button>
            ))}
          </div>
          {provider && at?.fix ? (
            <Problem agentGoal="share" onError={(text) => setProblem({ field: "all", text })}>{`${provider.displayName}: ${at.text}. ${at.fix}`}</Problem>
          ) : (
            provider &&
            !at?.ready && (
              <p className="muted mt-2 text-[13px]" role="status">
                {setup.needsDownload(provider.id) && !at?.busy ? `${provider.displayName} needs a ${DOWNLOAD} add-on before friends can use it.` : `${provider.displayName}: ${at?.text}.`}
              </p>
            )
          )}

          <span className="label">How much?</span>
          {priced && tool ? (
            <>
              {limits.map((limit) => (
                <Slider key={limit.id} tool={tool} limit={limit} amount={amount} others={others} color={color} onAmount={give} />
              ))}
              <p className="legend" style={color}>
                <span>
                  <i className="key give" />
                  Theirs
                </span>
                {others > 0 && (
                  <span>
                    <i className="key offered" />
                    Offered to others
                  </span>
                )}
                <span>
                  <i className="key yours" />
                  Yours
                </span>
                <span>
                  <i className="key" />
                  Used
                </span>
              </p>
              <p className="muted mt-2 text-[12px]" aria-live="polite">
                Saved as a percent of your week, and refills with it.
                {max.by && ` Up to ${pct(max.percent)}, then your ${max.by.short} runs out.`}
                {amount > 0 && others + amount > max.percent && " Others have offers too, so whoever gets there first uses it."}
              </p>
            </>
          ) : (
            <>
              <div className="mt-2">
                <Options
                  label="Dollars"
                  value={amount}
                  onChange={give}
                  options={[5, 10, 15, 25, 50].map((v) => ({ value: v, label: `$${v}` }))}
                />
              </div>
              <input
                className="field mt-2"
                type="number"
                min={0}
                aria-label="Dollars"
                placeholder="Dollars, like 40"
                aria-invalid={problem?.field === "amount"}
                value={amount || ""}
                onChange={(event) => give(Number(event.target.value))}
              />
              <p className="muted mt-2 text-[12px]">TokenShare can't read this tool's limits, so this is in dollars, estimated at API prices.</p>
            </>
          )}

          <span className="label">{howLong}</span>
          <LastsPicker
            label={howLong}
            value={fitLasts(lasts, resets)}
            resets={resets}
            invalid={problem?.field === "lasts"}
            onChange={(value) => {
              setLasts(value);
              clear();
            }}
          />
          {to && ends?.kind === "after" && <p className="muted mt-2 text-[13px]">{to.everyone ? "Starts when the first of them accepts." : "Starts when they accept."}</p>}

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
                options={[...[20, DEFAULT_FLOOR, 50, 70].map((v) => ({ value: v, label: `${v}%` })), { value: 0, label: "Never" }]}
              />
              {!priced && (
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
            <button type="submit" className="btn solid" disabled={busy || preparing || (!changed.length && Object.keys(had).length > 0)}>
              {submitText}
              {to && many && ` ${changed.length} tools`}
            </button>
          </div>
        </form>
      )}
    </Sheet>
  );
}

const BARS = 40;

/** One plan limit as the quota tile draws it: theirs, offered to others, still yours, used. */
function Slider({ tool, limit, amount, others, color, onAmount }: { tool: Tool; limit: Limit; amount: number; others: number; color: CSSProperties; onAmount: (weekly: number) => void }) {
  const points = convert(tool, amount, "weekly", limit.id);
  // A 5-hour budget past 100% shows as whole limits beside the slider and the remainder on it.
  const extra = limit.id === "session" && points > 100 ? Math.ceil(points / 100 - 1e-9) - 1 : 0;
  const shown = Math.min(100, points - extra * 100);
  const held = useRef<number | null>(null);
  const left = limit.left ?? 0;
  const theirs = Math.min(convert(tool, others, "weekly", limit.id), Math.max(0, left - shown));
  const fill = (at: number) => {
    if (at < shown) return at < left ? "give" : "give later";
    if (at >= left) return "";
    return at < shown + theirs ? "offered" : "open";
  };

  return (
    <div className="limit" style={color}>
      <div className="limit-head">
        <h3>{limit.name}</h3>
        <span className="muted">{limit.left === null ? "no reading" : `${pct(left)} left`}</span>
        <span className="limit-value num">
          {extra > 0 && `${extra}× + `}
          {pct(shown)}
        </span>
      </div>
      <div className="strip" style={{ "--p": shown / 100 } as CSSProperties}>
        {Array.from({ length: BARS }, (_, i) => (
          <i key={i} className={fill(((i + 0.5) * 100) / BARS)} style={{ "--i": i } as CSSProperties} />
        ))}
        <input
          type="range"
          min={0}
          max={100}
          step={0.5}
          value={shown}
          aria-label={`${limit.name} part of this budget`}
          aria-valuetext={`${extra ? `${extra} whole limits and ` : ""}${pct(shown)}`}
          onPointerDown={() => (held.current = extra)}
          onPointerUp={() => (held.current = null)}
          onChange={(e) => onAmount(convert(tool, (held.current ?? extra) * 100 + Number(e.target.value), limit.id, "weekly"))}
        />
        <span className="handle" />
      </div>
      {limit.id === "session" && (extra > 0 || shown > left + 0.5) && <small className="muted">The faded part waits for the reset.</small>}
    </div>
  );
}
