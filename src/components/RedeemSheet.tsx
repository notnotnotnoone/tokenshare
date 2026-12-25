import { useState, type FormEvent } from "react";
import { explain } from "../lib/api";
import { ownedLabel } from "../lib/model";
import type { AddedGrant } from "../types";
import { CopyButton, Problem, Sheet } from "./ui";

export function RedeemSheet({
  quotasUrl,
  onRedeem,
  onClose,
}: {
  quotasUrl: string;
  onRedeem: (code: string, addToT3: boolean) => Promise<AddedGrant>;
  onClose: () => void;
}) {
  const [code, setCode] = useState("");
  const [addToT3, setAddToT3] = useState(true);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [added, setAdded] = useState<AddedGrant | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    // Chat apps like to wrap long codes in spaces, line breaks or backticks.
    const clean = code.replace(/[\s`]/g, "");
    if (!clean) return setProblem("Paste a code first.");
    setProblem("");
    setBusy(true);
    try {
      setAdded(await onRedeem(clean, addToT3));
    } catch (error) {
      setProblem(explain(error));
    } finally {
      setBusy(false);
    }
  }

  if (added) {
    const { ticket, quota, t3Configured, usageConnected } = added;
    const tool = ownedLabel(ticket.displayName, ticket.lenderName);
    return (
      <Sheet key="added" title="Code added" small onClose={onClose}>
        <h2>
          {ticket.lenderName}'s {tool} is yours to use
        </h2>
        {quota.revoked ? (
          <p>But {ticket.lenderName} has already ended this code. Ask them for a new one.</p>
        ) : !quota.online ? (
          <p>We couldn't reach {ticket.lenderName} just now. It starts working once their TokenShare is open and lending is on.</p>
        ) : t3Configured ? (
          <p>Pick it as a provider in T3 Code.</p>
        ) : null}
        <p className="mt-2">
          Your project goes to {ticket.lenderName}'s computer through its git remote, including changes you haven't committed. It needs a remote named
          origin that you can both open.
        </p>
        {addToT3 && !t3Configured && (
          <Problem>We couldn't add it to T3 Code. Open T3 Code once on this computer, then redeem the code again.</Problem>
        )}
        {!usageConnected && (
          <>
            <h3>See what's left inside T3 Code</h3>
            <p>You only do this once. In T3 Code, open Settings, Providers, Usage providers, then add this as an HTTP source.</p>
            <p className="code">{quotasUrl}</p>
          </>
        )}
        <Problem>{problem}</Problem>
        <div className="actions justify-end">
          {!usageConnected && (
            <CopyButton text={quotasUrl} onError={setProblem}>
              Copy address
            </CopyButton>
          )}
          <button type="button" className="btn solid" data-first onClick={onClose}>
            Done
          </button>
        </div>
      </Sheet>
    );
  }

  return (
    <Sheet key="form" title="Redeem a code" small onClose={onClose}>
      <form onSubmit={(event) => void submit(event)} noValidate>
        <h2>Redeem a code</h2>
        <label className="label" htmlFor="redeem-code">
          Paste the code your friend sent you
        </label>
        <input
          id="redeem-code"
          className="field"
          placeholder="Starts with TS-"
          autoComplete="off"
          spellCheck={false}
          data-first
          aria-invalid={!!problem}
          value={code}
          onChange={(event) => {
            setCode(event.target.value);
            setProblem("");
          }}
        />
        <label className="check">
          <input type="checkbox" checked={addToT3} onChange={(event) => setAddToT3(event.target.checked)} />
          <span>Add it to T3 Code for me</span>
        </label>
        <Problem>{problem}</Problem>
        <div className="actions">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn solid" disabled={busy}>
            {busy ? "Reaching your friend" : "Add it"}
          </button>
        </div>
      </form>
    </Sheet>
  );
}
