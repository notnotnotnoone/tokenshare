import { useState, type CSSProperties, type FormEvent } from "react";
import { ChevronRight } from "lucide-react";
import { explain, type CreateGrantInput } from "../lib/api";
import { compactTokens, DEFAULT_FLOOR, everyWindow, previewColor, usdShort } from "../lib/model";
import { DOWNLOAD, type SetupTools } from "../lib/useSetup";
import type { LocalProvider } from "../types";
import { CopyButton, Options, Problem, Sheet, Units } from "./ui";
import { Glass } from "./Glass";

const HOURS = 3600;

/** Reads a typed amount. Blank is null; anything unusable is NaN. */
function amount(text: string): number | null {
  const clean = text.replace(/[$,\s]/g, "");
  if (!clean) return null;
  const value = Number(clean);
  return Number.isFinite(value) && value > 0 ? value : NaN;
}

export function ShareSheet({
  providers,
  setup,
  onCreate,
  onClose,
}: {
  providers: LocalProvider[];
  setup: SetupTools;
  /** Makes the code and returns it. */
  onCreate: (input: CreateGrantInput) => Promise<string>;
  onClose: () => void;
}) {
  const usable = providers.filter((p) => p.enabled);
  const [name, setName] = useState("");
  const [providerId, setProviderId] = useState((usable.find((p) => setup.state(p).ready) ?? usable.find((p) => setup.found(p.id)) ?? usable[0])?.id ?? "");
  const [cap, setCap] = useState<number | "other" | "none">(15);
  const [otherCap, setOtherCap] = useState("");
  const [more, setMore] = useState(false);
  const [tokenCap, setTokenCap] = useState("");
  const [floor, setFloor] = useState(DEFAULT_FLOOR);
  const [windowSecs, setWindowSecs] = useState(5 * HOURS);
  const [problem, setProblem] = useState<{ field: "name" | "cap" | "tokens" | "all"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [made, setMade] = useState<{ code: string; name: string } | null>(null);

  const dollars = cap === "none" ? null : cap === "other" ? amount(otherCap) : cap;
  const tokens = amount(tokenCap);
  const every = everyWindow(windowSecs || null);
  const picked = usable.find((p) => p.id === providerId);
  const tool = picked?.displayName ?? "";
  const toolState = picked && setup.state(picked);
  const downloads = setup.needsDownload(providerId);
  const color = previewColor(made?.name ?? name);

  const showDollars = dollars !== null && !Number.isNaN(dollars);
  const showTokens = !showDollars && tokens !== null && !Number.isNaN(tokens);
  const big = showDollars ? usdShort(dollars) : showTokens ? compactTokens(tokens) : cap === "other" ? "$" : "No cap";

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (!name.trim()) return setProblem({ field: "name", text: "Add a name so you know whose code this is." });
    if (Number.isNaN(dollars) || (cap === "other" && dollars === null)) {
      return setProblem({ field: "cap", text: "Enter a dollar amount above zero, or pick No cap." });
    }
    if (Number.isNaN(tokens) || (tokens !== null && !Number.isInteger(tokens))) {
      setMore(true);
      return setProblem({ field: "tokens", text: "Enter tokens as a whole number, or leave it blank." });
    }
    if (dollars === null && tokens === null && !floor) {
      setMore(true);
      return setProblem({ field: "all", text: "Set at least one limit, so a friend can't use up your whole plan." });
    }
    setProblem(null);
    setBusy(true);
    // A code for a tool that doesn't start would only fail later, on the friend's side.
    if (!toolState?.ready && !(await setup.prepare(providerId))) {
      return setBusy(false);
    }
    const hasCap = dollars !== null || tokens !== null;
    try {
      const code = await onCreate({
        borrowerName: name.trim(),
        localProviderId: providerId,
        mode: hasCap && floor ? "combined" : hasCap ? "perFriendBudget" : "lenderSafetyFloor",
        maxCostUsd: dollars,
        maxTokens: tokens,
        lenderMinRemainingPct: floor || null,
        windowSecs: windowSecs || null,
      });
      setMade({ code, name: name.trim() });
    } catch (error) {
      setProblem({ field: "all", text: explain(error) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet title="Share with a friend" split onClose={onClose}>
      <div className="card preview" style={color} aria-hidden="true">
        <Glass kind="card" />
        <span className="card-top">
          <span className="truncate">{(made?.name ?? name.trim()) || "Your friend"}</span>
          <span className="fine truncate" style={{ fontWeight: 500 }}>
            {tool}
          </span>
        </span>
        <span className="num" style={{ "--len": Math.max(5, big.length) } as CSSProperties}>
          {big}
        </span>
        <span className="fine" style={{ fontWeight: 500 }}>
          {showTokens ? `tokens ${every}` : showDollars ? every : "of its own"}
        </span>
        <span className="mt-auto fine" style={{ fontWeight: 500 }}>
          <Units limit={showDollars ? { kind: "usd", cap: dollars, left: dollars } : showTokens ? { kind: "tokens", cap: 1, left: 1 } : { kind: "open" }} />
          {floor ? `Stops if you hit ${floor}%` : "Ignores your own quota"}
        </span>
      </div>

      {made ? (
        <div className="self-center">
          <h2>Send {made.name} this code</h2>
          <p>They paste it into TokenShare on their computer. Anyone who has it can use it, so send it privately.</p>
          <p className="code">{made.code}</p>
          <p className="mt-3">
            {setup.setup?.keepRunning
              ? "They can use it whenever this computer is on and awake, even with this window closed."
              : "Keep TokenShare open. Friends can only use your tools while it's running."}
          </p>
          <Problem>{problem?.text}</Problem>
          <div className="actions">
            <button type="button" className="btn" onClick={onClose}>
              Done
            </button>
            <CopyButton text={made.code} className="btn solid" onError={(text) => setProblem({ field: "all", text })}>
              Copy code
            </CopyButton>
          </div>
        </div>
      ) : (
        <form onSubmit={(event) => void submit(event)} noValidate>
          <h2>Share with a friend</h2>
          <label className="label" htmlFor="friend-name">
            Friend's name
          </label>
          <input
            id="friend-name"
            className="field"
            maxLength={40}
            autoComplete="off"
            spellCheck={false}
            data-first
            aria-invalid={problem?.field === "name"}
            value={name}
            onChange={(event) => {
              setName(event.target.value);
              setProblem(null);
            }}
          />

          <span className="label">They can use</span>
          <Options label="They can use" value={providerId} onChange={setProviderId} options={usable.map((p) => ({ value: p.id, label: p.displayName }))} />
          {toolState?.fix ? (
            <Problem>
              {toolState.text}. {toolState.fix}
            </Problem>
          ) : (
            toolState &&
            !toolState.ready && (
              <p className="muted mt-2 fine" role="status">
                {downloads && !toolState.busy ? `${tool} needs a ${DOWNLOAD} add-on before friends can use it.` : `${toolState.text}.`}
              </p>
            )
          )}

          <span className="label">Up to, {every}</span>
          <Options<number | "other" | "none">
            label={`Up to, ${every}`}
            value={cap}
            onChange={(value) => {
              setCap(value);
              setProblem(null);
            }}
            options={[
              ...[5, 10, 15, 25].map((v) => ({ value: v, label: `$${v}` })),
              { value: "other", label: "Other" },
              { value: "none", label: "No cap" },
            ]}
          />
          {cap === "other" && (
            <input
              className="field mt-2"
              inputMode="decimal"
              placeholder="Dollars, like 40"
              aria-label="Dollar cap"
              autoFocus
              aria-invalid={problem?.field === "cap"}
              value={otherCap}
              onChange={(event) => {
                setOtherCap(event.target.value);
                setProblem(null);
              }}
            />
          )}

          <p className="muted mt-2 fine">Dollars are estimates based on API prices, not what your plan costs you.</p>

          <button type="button" className="more" aria-expanded={more} onClick={() => setMore(!more)}>
            <ChevronRight size={15} aria-hidden="true" />
            More limits
          </button>
          {more && (
            <>
              <span className="label mt-2!">Stop when your own quota hits</span>
              <Options
                label="Stop when your own quota hits"
                value={floor}
                onChange={setFloor}
                options={[
                  ...[20, 30, 50, 70].map((v) => ({ value: v, label: `${v}%` })),
                  { value: 0, label: "Never" },
                ]}
              />
              <span className="label">Reset their limit</span>
              <Options
                label="Reset their limit"
                value={windowSecs}
                onChange={setWindowSecs}
                options={[
                  { value: 5 * HOURS, label: "5 hours" },
                  { value: 24 * HOURS, label: "Day" },
                  { value: 168 * HOURS, label: "Week" },
                  { value: 0, label: "Never" },
                ]}
              />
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
                  setProblem(null);
                }}
              />
            </>
          )}

          <p className="mt-3">Their prompts run on this computer, signed in as you. Only share with people you trust.</p>
          <Problem>{problem?.text}</Problem>
          <div className="actions">
            <button type="button" className="btn" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="btn solid" disabled={busy || toolState?.busy}>
              {toolState?.busy ? "Getting it ready" : busy ? "Creating code" : downloads ? "Download and create code" : "Create code"}
            </button>
          </div>
        </form>
      )}
    </Sheet>
  );
}
