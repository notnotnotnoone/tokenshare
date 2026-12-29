import { useState, type FormEvent } from "react";
import { ChevronRight } from "lucide-react";
import { explain, type AddProviderInput } from "../lib/api";
import { isQuotaStale } from "../lib/model";
import { DOWNLOAD, type SetupTools } from "../lib/useSetup";
import { setTheme, useTheme } from "../lib/theme";
import type { AppUpdate } from "../lib/useUpdate";
import type { DashboardSnapshot, LocalProvider } from "../types";
import { AgentPrompt, CopyButton, Options, Problem, Sheet } from "./ui";

/** Splits typed arguments on spaces, supporting double quotes, single quotes, and escaped quotes without mangling Windows paths. */
export function splitArgs(text: string): string[] {
  const args: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  let hasToken = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\" && i + 1 < text.length && (text[i + 1] === quote || (quote === '"' && text[i + 1] === "\\"))) {
        cur += text[++i];
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
    } else if (ch === "\\" && i + 1 < text.length && (text[i + 1] === '"' || text[i + 1] === "'" || /\s/.test(text[i + 1]))) {
      cur += text[++i];
      hasToken = true;
    } else if (/\s/.test(ch)) {
      if (hasToken) {
        args.push(cur);
        cur = "";
        hasToken = false;
      }
    } else {
      cur += ch;
      hasToken = true;
    }
  }
  if (hasToken) args.push(cur);
  return args;
}

const joinArgs = (args: string[]) => args.map((a) => (/\s|["']/.test(a) || !a ? `"${a.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"` : a)).join(" ");

export function SettingsSheet({
  data,
  setup,
  update,
  onUpdate,
  onSaveName,
  onNotify,
  onSaveTool,
  onRemoveTool,
  onClose,
}: {
  data: DashboardSnapshot;
  setup: SetupTools;
  update: AppUpdate;
  onUpdate: () => void;
  onSaveName: (name: string) => Promise<void>;
  onNotify: (on: boolean) => Promise<void>;
  onSaveTool: (input: AddProviderInput) => Promise<LocalProvider>;
  onRemoveTool: (providerId: string) => Promise<void>;
  onClose: () => void;
}) {
  const [name, setName] = useState(data.displayName);
  const theme = useTheme();
  const [saved, setSaved] = useState(false);
  const [editing, setEditing] = useState<LocalProvider | "new" | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [removeBusy, setRemoveBusy] = useState(false);
  const [technical, setTechnical] = useState(false);
  const [notifyBusy, setNotifyBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const nameChanged = name.trim() !== "" && name.trim() !== data.displayName;

  const here = data.localProviders.filter((p) => setup.found(p.id));
  const downloads = here.some((p) => setup.needsDownload(p.id));
  const { keepRunning = false, startWithComputer } = setup.setup ?? {};

  function background(keep: boolean, start: boolean) {
    setProblem("");
    setup.setBackground(keep, start).catch((error: unknown) => setProblem(explain(error)));
  }

  async function saveName(event: FormEvent) {
    event.preventDefault();
    if (!nameChanged) return;
    setProblem("");
    try {
      await onSaveName(name.trim());
      setSaved(true);
    } catch (error) {
      setProblem(explain(error));
    }
  }

  function activeGrantsFor(providerId: string) {
    const now = Date.now();
    return data.issuedGrants.filter((g) => !g.revoked && (!g.policy.expiresAt || Date.parse(g.policy.expiresAt) > now) && g.localProviderId === providerId).length;
  }

  async function removeTool(providerId: string) {
    setRemoveBusy(true);
    setProblem("");
    try {
      await onRemoveTool(providerId);
      setRemoving(null);
    } catch (error) {
      setProblem(explain(error));
    }
    setRemoveBusy(false);
  }

  return (
    <Sheet title="Settings" locked={removeBusy} onClose={onClose}>
      <h2>Settings</h2>
      <form onSubmit={(event) => void saveName(event)}>
        <label className="label" htmlFor="your-name">
          Your name
        </label>
        <div className="flex gap-2">
          <input
            id="your-name"
            className="field"
            maxLength={40}
            autoComplete="off"
            spellCheck={false}
            data-first
            value={name}
            onChange={(event) => {
              setName(event.target.value);
              setSaved(false);
            }}
          />
          <button type="submit" className="btn solid h-10!" disabled={!nameChanged}>
            {saved && !nameChanged ? "Saved" : "Save"}
          </button>
        </div>
        <p className="muted mt-2 text-[13px]">People in your squads see it change. Codes you already sent keep the old name.</p>
      </form>

      <h3>Appearance</h3>
      <Options
        label="Appearance"
        value={theme}
        onChange={setTheme}
        options={[
          { value: "system", label: "Same as computer" },
          { value: "light", label: "Light" },
          { value: "dark", label: "Dark" },
        ]}
      />

      <h3>Tools friends can use</h3>
      {setup.setupError && (
        <div className="mb-2">
          <Problem agentGoal="share" onError={setProblem}>
            {`Couldn't check tools: ${setup.setupError}`}
          </Problem>
          <button type="button" className="btn mt-2" onClick={() => void setup.load().catch(() => {})}>
            Try again
          </button>
        </div>
      )}
      <div className="rows">
        {data.localProviders.map((p) => {
          if (editing !== "new" && editing?.id === p.id) {
            return <ToolForm key={p.id} tool={p} taken={[]} onSave={onSaveTool} onClose={() => setEditing(null)} />;
          }
          if (removing === p.id) {
            const liveCount = activeGrantsFor(p.id);
            return (
              <div key={p.id} className="block! py-3!">
                <p style={{ fontWeight: 600 }}>Remove {p.displayName}?</p>
                <p className="mt-1 text-[13px]">
                  {liveCount > 0
                    ? `${liveCount} active ${liveCount === 1 ? "share uses" : "shares use"} this tool and will stop working.`
                    : "You can add it again later."}
                </p>
                <div className="mt-2 flex justify-end gap-2">
                  <button type="button" className="btn" autoFocus onClick={() => setRemoving(null)}>
                    Keep
                  </button>
                  <button type="button" className="btn danger" disabled={removeBusy} onClick={() => void removeTool(p.id)}>
                    Remove
                  </button>
                </div>
              </div>
            );
          }
          const st = setup.state(p);
          const isHere = setup.found(p.id);
          const needsDl = setup.needsDownload(p.id);
          return (
            <div key={p.id}>
              <div className="grow" title={[p.commandPath, joinArgs(p.commandArgs)].filter(Boolean).join(" ")}>
                <p style={{ fontWeight: 550 }}>{p.displayName}</p>
                <p className="muted text-[13px] whitespace-normal!" role="status">
                  {[st.text, st.fix].filter(Boolean).join(". ")}
                </p>
              </div>
              <span className="muted text-[13px]">
                {data.providerQuotas[p.id]
                  ? isQuotaStale(data.providerQuotas[p.id], Date.now())
                    ? "Stale"
                    : `${Math.round(data.providerQuotas[p.id].remainingPct)}% left`
                  : "Set by hand"}
              </span>
              {isHere && (
                <button
                  type="button"
                  className="btn"
                  disabled={st.busy}
                  aria-label={needsDl ? `Download add-on and test ${p.displayName}` : `Test ${p.displayName}`}
                  onClick={() => void setup.prepare(p.id)}
                >
                  {st.busy ? "Testing" : needsDl ? "Install & test" : "Test"}
                </button>
              )}
              <button type="button" className="btn" aria-label={`Change the command for ${p.displayName}`} onClick={() => setEditing(p)}>
                Change
              </button>
              {p.kind === "customAcp" && (
                <button type="button" className="btn" aria-label={`Remove ${p.displayName}`} onClick={() => setRemoving(p.id)}>
                  Remove
                </button>
              )}
            </div>
          );
        })}
        {editing === "new" ? (
          <ToolForm
            tool={null}
            taken={data.localProviders.map((p) => p.displayName)}
            onSave={async (input) => {
              const added = await onSaveTool(input);
              void setup.prepare(added.id);
              return added;
            }}
            onClose={() => setEditing(null)}
          />
        ) : (
          <div>
            <p className="grow muted text-[13px]">{downloads ? <span className="whitespace-normal!">Claude Code needs a {DOWNLOAD} add-on.</span> : null}</p>
            <button type="button" className="btn" onClick={() => setEditing("new")}>
              Add a tool
            </button>
            <button type="button" className="btn" disabled={setup.busy || !here.length} onClick={() => void Promise.all(here.map((p) => setup.prepare(p.id)))}>
              {setup.busy ? "Working" : downloads ? "Download & test all" : "Test all"}
            </button>
          </div>
        )}
      </div>

      <h3>In the background</h3>
      <label className="check mt-1!">
        <input
          type="checkbox"
          checked={keepRunning}
          disabled={!setup.setup || setup.bgBusy}
          onChange={(event) => background(event.target.checked, !!startWithComputer)}
        />
        <span>Keep running when I close the window</span>
      </label>
      {startWithComputer != null && (
        <label className="check mt-2!">
          <input
            type="checkbox"
            checked={startWithComputer}
            disabled={!setup.setup || setup.bgBusy}
            onChange={(event) => background(keepRunning, event.target.checked)}
          />
          <span>Start with my computer</span>
        </label>
      )}

      <h3>Notifications</h3>
      <label className="check mt-1!">
        <input
          type="checkbox"
          checked={data.notify}
          disabled={notifyBusy}
          onChange={async (event) => {
            setProblem("");
            setNotifyBusy(true);
            await onNotify(event.target.checked).catch((error: unknown) => setProblem(explain(error)));
            setNotifyBusy(false);
          }}
        />
        <span>
          Show desktop notifications
          <span className="muted block text-[13px]">When a friend's turn looks unusual, someone asks for more or answers you, or what you promised friends may not fit in what's left.</span>
        </span>
      </label>

      <h3>T3 Code</h3>
      <p>Entering a code sets this up for you. If borrowed limits don't show in T3 Code, open Settings, Providers, Usage providers there and add this as an HTTP source.</p>
      <div className="mt-2 flex items-center gap-2">
        <p className="field path url-field flex items-center">{data.quotasUrl}</p>
        <CopyButton text={data.quotasUrl} className="btn h-10!" onError={setProblem}>
          Copy address
        </CopyButton>
      </div>

      <h3>Updates</h3>
      <div className="flex items-center gap-2">
        <p className="grow" role="status">
          {setup.setup && `You have version ${setup.setup.version}. `}
          {update.offer ? `${update.offer.version} is out.` : update.checked && !update.checking ? "It's the newest." : ""}
        </p>
        {update.offer ? (
          <button type="button" className="btn" onClick={onUpdate}>
            Update
          </button>
        ) : (
          <button type="button" className="btn" disabled={update.checking} onClick={() => void update.check()}>
            {update.checking ? "Checking" : "Check for updates"}
          </button>
        )}
      </div>
      <Problem>{update.problem}</Problem>

      <h3>If something isn't working</h3>
      <div className="help">
        <p>Any agent that can use a terminal can find the cause. The prompt says what TokenShare sees right now, and leaves out your codes.</p>
        <AgentPrompt goal="both" problem="Something in TokenShare isn't working the way I expect. Ask me what, if the checks don't show it." onError={setProblem} />
      </div>

      <button type="button" className="more mt-5!" aria-expanded={technical} onClick={() => setTechnical(!technical)}>
        <ChevronRight size={15} aria-hidden="true" />
        Technical details
      </button>
      {technical && (
        <dl className="detail">
          <dt>This computer's node</dt>
          <dd>{data.nodeId}</dd>
          <dt>Local port</dt>
          <dd>{data.daemonPort}</dd>
          <dt>Connector</dt>
          <dd>{data.shimPath}</dd>
          <dt>T3 Code settings</dt>
          <dd>{data.t3SettingsPath ?? "Not found"}</dd>
        </dl>
      )}

      <Problem agentGoal="both" onError={setProblem}>
        {problem}
      </Problem>
      <div className="actions justify-end">
        <button type="button" className="btn solid max-w-40" onClick={onClose}>
          Done
        </button>
      </div>
    </Sheet>
  );
}

function ToolForm({
  tool,
  taken,
  onSave,
  onClose,
}: {
  tool: LocalProvider | null;
  taken: string[];
  onSave: (input: AddProviderInput) => Promise<LocalProvider>;
  onClose: () => void;
}) {
  const [name, setName] = useState(tool?.displayName ?? "");
  const [command, setCommand] = useState(tool?.commandPath ?? "");
  const [args, setArgs] = useState(joinArgs(tool?.commandArgs ?? []));
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  // The backend files tools by a simplified name, so "Open Code!" and "open-code" are the same tool.
  const slug = (text: string) => text.toLowerCase().replace(/[^a-z0-9_]+/g, "-").replace(/^-|-$/g, "");

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (!slug(name)) return setProblem("Give the tool a name with at least one letter or number.");
    if (!tool && taken.some((t) => slug(t) === slug(name))) return setProblem("You already have a tool with that name.");
    if (!command.trim()) return setProblem("Add the command that starts it.");
    setBusy(true);
    try {
      await onSave({
        displayName: name.trim(),
        kind: tool?.kind ?? "customAcp",
        commandPath: command.trim().replace(/^"(.*)"$/, "$1"),
        commandArgs: splitArgs(args),
      });
      onClose();
    } catch (error) {
      setProblem(explain(error));
      setBusy(false);
    }
  }

  return (
    <form className="block! py-3!" onSubmit={(event) => void submit(event)} noValidate>
      {tool ? (
        <p style={{ fontWeight: 600 }}>{tool.displayName}</p>
      ) : (
        <>
          <p>Any command-line agent that speaks ACP works.</p>
          <label className="label" htmlFor="tool-name">
            Name
          </label>
          <input id="tool-name" className="field" maxLength={40} autoComplete="off" autoFocus value={name} onChange={(e) => setName(e.target.value)} />
        </>
      )}
      <div className="flex gap-2">
        <div className="flex-1">
          <label className="label" htmlFor="tool-command">
            Command or full path
          </label>
          <input id="tool-command" className="field" autoComplete="off" spellCheck={false} autoFocus={!!tool} value={command} onChange={(e) => setCommand(e.target.value)} />
        </div>
        <div className="w-44">
          <label className="label" htmlFor="tool-args">
            Arguments
          </label>
          <input id="tool-args" className="field" autoComplete="off" spellCheck={false} placeholder="Optional" value={args} onChange={(e) => setArgs(e.target.value)} />
        </div>
      </div>
      <Problem agentGoal="share" onError={setProblem}>
        {problem}
      </Problem>
      <div className="mt-3 flex justify-end gap-2">
        <button type="button" className="btn" onClick={onClose}>
          Cancel
        </button>
        <button type="submit" className="btn solid" disabled={busy}>
          {tool ? "Save" : "Add tool"}
        </button>
      </div>
    </form>
  );
}
