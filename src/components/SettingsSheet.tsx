import { useState, type FormEvent } from "react";
import { ChevronRight } from "lucide-react";
import { explain, type AddProviderInput } from "../lib/api";
import { DOWNLOAD, type SetupTools } from "../lib/useSetup";
import type { DashboardSnapshot, LocalProvider } from "../types";
import { AgentPrompt, CopyButton, Problem, Sheet } from "./ui";

/** Splits typed arguments on spaces, keeping "quoted parts" together. */
export function splitArgs(text: string): string[] {
  return [...text.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]);
}

const joinArgs = (args: string[]) => args.map((a) => (/\s/.test(a) || !a ? `"${a}"` : a)).join(" ");

export function SettingsSheet({
  data,
  setup,
  onSaveName,
  onSaveTool,
  onClose,
}: {
  data: DashboardSnapshot;
  setup: SetupTools;
  onSaveName: (name: string) => Promise<void>;
  onSaveTool: (input: AddProviderInput) => Promise<void>;
  onClose: () => void;
}) {
  const [name, setName] = useState(data.displayName);
  const [saved, setSaved] = useState(false);
  const [editing, setEditing] = useState<LocalProvider | "new" | null>(null);
  const [technical, setTechnical] = useState(false);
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

  return (
    <Sheet title="Settings" onClose={onClose}>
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
        <p className="muted mt-2 text-[13px]">Friends see this on new codes. Codes you already sent keep the old name.</p>
      </form>

      <h3>Tools friends can use</h3>
      <div className="rows">
        {data.localProviders.map((p) =>
          editing !== "new" && editing?.id === p.id ? (
            <ToolForm key={p.id} tool={p} taken={[]} onSave={onSaveTool} onClose={() => setEditing(null)} />
          ) : (
            <div key={p.id}>
              <div className="grow" title={[p.commandPath, joinArgs(p.commandArgs)].filter(Boolean).join(" ")}>
                <p style={{ fontWeight: 550 }}>{p.displayName}</p>
                <p className="muted text-[13px] whitespace-normal!" role="status">
                  {[setup.state(p).text, setup.state(p).fix].filter(Boolean).join(". ")}
                </p>
              </div>
              <span className="muted text-[13px]">
                {data.providerQuotas[p.id] ? `${Math.round(data.providerQuotas[p.id].remainingPct)}% left` : "Set by hand"}
              </span>
              <button type="button" className="btn" aria-label={`Change the command for ${p.displayName}`} onClick={() => setEditing(p)}>
                Change
              </button>
            </div>
          ),
        )}
        {editing === "new" ? (
          <ToolForm tool={null} taken={data.localProviders.map((p) => p.displayName)} onSave={onSaveTool} onClose={() => setEditing(null)} />
        ) : (
          <div>
            <p className="grow muted text-[13px]">{downloads ? <span className="whitespace-normal!">Claude Code needs a {DOWNLOAD} add-on.</span> : null}</p>
            <button type="button" className="btn" onClick={() => setEditing("new")}>
              Add a tool
            </button>
            <button type="button" className="btn" disabled={setup.busy || !here.length} onClick={() => void Promise.all(here.map((p) => setup.prepare(p.id)))}>
              {setup.busy ? "Working" : downloads ? "Download, set up and test" : "Set up and test"}
            </button>
          </div>
        )}
      </div>

      <h3>In the background</h3>
      <label className="check mt-1!">
        <input type="checkbox" checked={keepRunning} disabled={!setup.setup} onChange={(event) => background(event.target.checked, !!startWithComputer)} />
        <span>Keep running when I close the window</span>
      </label>
      {startWithComputer != null && (
        <label className="check mt-2!">
          <input type="checkbox" checked={startWithComputer} onChange={(event) => background(keepRunning, event.target.checked)} />
          <span>Start with my computer</span>
        </label>
      )}

      <h3>T3 Code</h3>
      <p>Entering a code sets this up for you. If borrowed limits don't show in T3 Code, open Settings, Providers, Usage providers there and add this as an HTTP source.</p>
      <div className="mt-2 flex items-center gap-2">
        <p className="field path flex items-center">{data.quotasUrl}</p>
        <CopyButton text={data.quotasUrl} className="btn h-10!" onError={setProblem}>
          Copy address
        </CopyButton>
      </div>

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

      <Problem>{problem}</Problem>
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
  onSave: (input: AddProviderInput) => Promise<void>;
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
      <Problem>{problem}</Problem>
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
