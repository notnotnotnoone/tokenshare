import { useEffect, useRef, useState, type FormEvent } from "react";
import { ChevronRight } from "lucide-react";
import { api, explain } from "../lib/api";
import { chatsMean } from "../lib/chats";
import { extractCodes } from "../lib/codes";
import { countdown, joinNames, ownedLabel, plural, previewColor, shareText } from "../lib/model";
import { squadTitle } from "../lib/people";
import type { CodePreview, Redeemed } from "../types";
import { AgentPrompt, CopyButton, Problem, Sheet } from "./ui";

const NO_CODE = "There's no invite or code in that. They start with SQ- or TS-.";
const PASTE_SHORTCUT = typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent) ? "Cmd+V" : "Ctrl+V";

async function readCode(text: string): Promise<{ code: string; preview: CodePreview }> {
  let reason: unknown = new Error(NO_CODE);
  for (const code of extractCodes(text)) {
    try {
      return { code, preview: await api.previewCode(code) };
    } catch (error) {
      reason = error;
    }
  }
  throw reason;
}

const isExpiredPreview = (preview: CodePreview | undefined) =>
  preview?.kind === "friend" && !!preview.policy.expiresAt && Date.parse(preview.policy.expiresAt) <= Date.now();

export function RedeemSheet({
  quotasUrl,
  nodeId,
  keepChatsDays,
  initialCode,
  onRedeem,
  onClose,
}: {
  quotasUrl: string;
  nodeId: string;
  keepChatsDays: number;
  /** Text that was already pasted somewhere else. */
  initialCode?: string;
  onRedeem: (code: string, addToT3: boolean, shareChats: boolean | null) => Promise<Redeemed>;
  onClose: () => void;
}) {
  const [text, setText] = useState(initialCode ?? "");
  const [found, setFound] = useState<{ code: string; preview: CodePreview } | null>(null);
  const [checking, setChecking] = useState(false);
  const [addToT3, setAddToT3] = useState(true);
  /** What was picked here. Until then it's what they chose for this friend before. */
  const [shareChats, setShareChats] = useState<boolean | null>(null);
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [done, setDone] = useState<Redeemed | null>(null);
  const box = useRef<HTMLTextAreaElement>(null);

  // Only when it needs no permission prompt, and only if a code is really there.
  useEffect(() => {
    let closed = false;
    void (async () => {
      try {
        const allowed = await navigator.permissions.query({ name: "clipboard-read" as PermissionName });
        if (allowed.state !== "granted") return;
        const copied = await navigator.clipboard.readText();
        if (!closed && extractCodes(copied).length) setText((typed) => typed || copied.trim());
      } catch {
        /* They can still paste it themselves. */
      }
    })();
    return () => {
      closed = true;
    };
  }, []);

  useEffect(() => {
    setFound(null);
    setProblem("");
    if (!text.trim()) {
      setChecking(false);
      return;
    }
    let stale = false;
    setChecking(true);
    const timer = setTimeout(async () => {
      try {
        const answer = await readCode(text);
        if (!stale) setFound(answer);
      } catch (error) {
        // Someone still typing the first letters hasn't done anything wrong.
        if (!stale && text.trim().length > 3) setProblem(explain(error));
      } finally {
        if (!stale) setChecking(false);
      }
    }, 200);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [text]);

  async function paste() {
    try {
      setText((await navigator.clipboard.readText()).trim());
    } catch {
      setProblem(`Couldn't reach the clipboard. Click the box and press ${PASTE_SHORTCUT}.`);
    }
    box.current?.focus();
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !text.trim()) return;
    setProblem("");
    setBusy(true);
    try {
      let resolved = found;
      if (!resolved) {
        resolved = await readCode(text);
        setFound(resolved);
        setChecking(false);
        // They haven't seen yet who it is from and what that friend can see.
        if (resolved.preview.kind === "friend") return;
      }
      if (isExpiredPreview(resolved.preview)) {
        setProblem(`This code has expired. Ask ${resolved.preview.kind === "friend" ? resolved.preview.lenderName : "your friend"} for a new one.`);
        return;
      }
      setDone(await onRedeem(resolved.code, addToT3, resolved.preview.kind === "friend" ? (shareChats ?? resolved.preview.shareChats ?? true) : null));
    } catch (error) {
      setProblem(explain(error));
    } finally {
      setBusy(false);
    }
  }

  if (done) return <Success done={done} addToT3={addToT3} quotasUrl={quotasUrl} nodeId={nodeId} onClose={onClose} />;

  const preview = found?.preview;
  const expired = isExpiredPreview(preview);
  let action = "Add it";
  if (preview?.kind === "friend") action = `Add ${preview.lenderName}'s ${preview.tools.length > 2 ? plural(preview.tools.length, "tool") : joinNames(preview.tools)}`;
  if (preview?.kind === "squad") action = `Join ${preview.squadName || preview.invitedBy}`;
  const busyText = preview?.kind === "squad" ? "Joining" : found ? "Reaching your friend" : "Checking code...";

  return (
    <Sheet key="form" title="Enter an invite or code" small locked={busy} onClose={onClose}>
      <form onSubmit={(event) => void submit(event)} noValidate>
        <h2>Enter an invite or code</h2>
        <div className="label-row">
          <label className="label" htmlFor="redeem-code">
            Paste what your friend sent you
          </label>
          <button type="button" className="btn" disabled={busy} onClick={() => void paste()}>
            Paste
          </button>
        </div>
        <textarea
          ref={box}
          id="redeem-code"
          className="field paste"
          placeholder="The invite, the code, or the whole message"
          autoComplete="off"
          spellCheck={false}
          disabled={busy}
          data-first
          aria-invalid={!!problem}
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }
          }}
        />
        <div role="status">
          {checking && !preview && text.trim().length > 3 && <p className="muted mt-2 text-[13px]">Checking code...</p>}
          {preview && <Found preview={preview} />}
        </div>
        {preview?.kind === "friend" && !expired && (
          <label className="check">
            <input type="checkbox" checked={shareChats ?? preview.shareChats ?? true} disabled={busy} onChange={(event) => setShareChats(event.target.checked)} />
            <span>
              <span className="block" style={{ fontWeight: 600 }}>
                Share my chats with {preview.lenderName}
              </span>
              <span className="muted block text-[13px]">{chatsMean(preview.lenderName, keepChatsDays)} You can turn this off any time.</span>
            </span>
          </label>
        )}
        <Problem agentGoal="borrow" onError={setProblem}>
          {problem}
        </Problem>
        <p className="muted mt-3 text-[13px]">Projects you work on go straight to your friend's computer, with their git history and uncommitted changes. Your friend sees the project's name, when you used their plan and what it cost.</p>
        <div className="actions">
          <button type="button" className="btn flex-none!" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn solid min-w-0" disabled={busy || expired || !text.trim() || (!found && !!problem && !checking)}>
            <span className="truncate">{busy ? busyText : action}</span>
          </button>
        </div>
        <button type="button" className="more" aria-expanded={more} onClick={() => setMore(!more)}>
          <ChevronRight size={15} aria-hidden="true" />
          Options
        </button>
        {more && (
          <label className="check mt-2!">
            <input type="checkbox" checked={addToT3} onChange={(event) => setAddToT3(event.target.checked)} />
            <span>Add it to T3 Code for me</span>
          </label>
        )}
      </form>
    </Sheet>
  );
}

function Found({ preview }: { preview: CodePreview }) {
  if (preview.kind === "squad") {
    return (
      <div className="found" style={previewColor(preview.invitedBy)}>
        <strong>{preview.squadName || preview.invitedBy}</strong>
        <span>
          {preview.members > 1
            ? `A squad with ${plural(preview.members, "person", "people")}. Invited by ${preview.invitedBy}.`
            : `${preview.invitedBy} invited you.`}
        </span>
        <span>You'll see how much each other has left. Nobody can use a plan until it's shared.</span>
      </div>
    );
  }
  const { lenderName, tools, policy } = preview;
  const left = policy.expiresAt ? Date.parse(policy.expiresAt) - Date.now() : null;
  const capped = policy.planShare || policy.maxCostUsd || policy.maxTokens;
  return (
    <div className="found" style={previewColor(lenderName)}>
      <strong>
        {lenderName}'s {joinNames(tools)}
      </strong>
      <span>{capped ? `You get ${shareText(policy)}` : "No cap of its own"}</span>
      <span>
        {left === null ? "No end date" : left <= 0 ? `This code has expired. Ask ${lenderName} for a new one.` : `Works for another ${countdown(left)}`}
      </span>
    </div>
  );
}

function Success({
  done,
  addToT3,
  quotasUrl,
  nodeId,
  onClose,
}: {
  done: Redeemed;
  addToT3: boolean;
  quotasUrl: string;
  nodeId: string;
  onClose: () => void;
}) {
  const [problem, setProblem] = useState("");

  if (done.kind === "squad") {
    const { squad } = done;
    return (
      <Sheet key="added" title="Joined" small onClose={onClose}>
        <h2>{squad.name ? `You're in ${squad.name}` : `You're connected with ${squadTitle(squad, nodeId)}`}</h2>
        <p>From now on you can share with each other from the board, without codes.</p>
        <div className="actions">
          <button type="button" className="btn solid" data-first onClick={onClose}>
            Done
          </button>
        </div>
      </Sheet>
    );
  }

  const { grants, usageConnected } = done;
  const lender = grants[0]?.ticket.lenderName ?? "Your friend";
  const tools = joinNames(grants.map((g) => ownedLabel(g.ticket.displayName, g.ticket.lenderName)));
  const inT3 = grants.length > 0 && grants.every((g) => g.t3Configured);
  const ended = grants.length > 0 && grants.every((g) => g.quota.revoked);
  const online = grants.some((g) => g.quota.online);

  return (
    <Sheet key="added" title={ended ? "This code has ended" : "Code added"} small onClose={onClose}>
      <h2>{ended ? "This code has ended" : `${lender}'s ${tools} ${grants.length > 1 ? "are" : "is"} yours to use`}</h2>
      {ended ? (
        <p>{lender} has already ended this code. Ask them for a new one.</p>
      ) : (
        <>
          {inT3 && (
            <p style={{ fontWeight: 600 }}>
              Next: open T3 Code and pick {grants.map((g) => `"${g.ticket.displayName}"`).join(" or ")} as the provider.
            </p>
          )}
          {!addToT3 && <p className="mt-2">Open it on the board to copy its command for T3 Code or another editor.</p>}
          {!online && <p className="mt-2">We couldn't reach {lender} just now. It starts working once their TokenShare is open and sharing is on.</p>}
          <p className="muted mt-2">Your project goes straight to {lender}'s computer, with its git history and unsaved changes. Files git ignores stay here. {lender} sees its name, when you used their plan and what it cost.</p>
        </>
      )}
      {addToT3 && !inT3 && <Problem>We couldn't add it to T3 Code. Open T3 Code once on this computer, then enter the code again.</Problem>}
      {addToT3 && !inT3 && !ended && (
        <div className="help">
          <p className="muted">Or let your own agent sort it out.</p>
          <AgentPrompt goal="borrow" problem="My friend's code was accepted, but TokenShare couldn't add their tool to T3 Code." grantId={grants[0]?.ticket.grantId} onError={setProblem} />
        </div>
      )}
      {addToT3 && inT3 && !usageConnected && (
        <>
          <h3>See what's left inside T3 Code</h3>
          <p>You only do this once. In T3 Code, open Settings, Providers, Usage providers, then add this as an HTTP source.</p>
          <p className="code">{quotasUrl}</p>
          <div className="mt-2">
            <CopyButton text={quotasUrl} onError={setProblem}>
              Copy address
            </CopyButton>
          </div>
        </>
      )}
      <Problem agentGoal="borrow" onError={setProblem}>
        {problem}
      </Problem>
      <div className="actions">
        <button type="button" className="btn solid" data-first onClick={onClose}>
          Done
        </button>
      </div>
    </Sheet>
  );
}
