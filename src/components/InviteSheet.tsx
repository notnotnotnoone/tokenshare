import { useEffect, useRef, useState, type FormEvent } from "react";
import { api, explain, FRIEND_SETUP_PROMPT } from "../lib/api";
import { squadTitle } from "../lib/people";
import type { Squad } from "../types";
import { CopyButton, Problem, Sheet } from "./ui";

/** The invite for a squad. Without one, starts it first. */
export function InviteSheet({
  squad,
  nodeId,
  onCreate,
  onClose,
}: {
  squad: Squad | null;
  nodeId: string;
  onCreate: (name: string) => Promise<void>;
  onClose: () => void;
}) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const copyRef = useRef<HTMLButtonElement>(null);
  const id = squad?.id;

  useEffect(() => {
    if (id) copyRef.current?.focus();
  }, [id]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setProblem("");
    try {
      await onCreate(name.trim());
    } catch (error) {
      setProblem(explain(error));
    }
    setBusy(false);
  }

  if (!squad) {
    return (
      <Sheet title="Invite a friend" small locked={busy} onClose={onClose}>
        <form onSubmit={(event) => void submit(event)} noValidate>
          <h2>Invite a friend</h2>
          <p>You get one invite to send. With one friend it's a duo, and the same invite lets more people join later.</p>
          <label className="label" htmlFor="squad-name">
            Name it, if you want
          </label>
          <input
            id="squad-name"
            className="field"
            placeholder="Leave empty to go by people's names"
            maxLength={30}
            autoComplete="off"
            spellCheck={false}
            data-first
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
          <Problem agentGoal="share" onError={setProblem}>
            {problem}
          </Problem>
          <div className="actions">
            <button type="button" className="btn" disabled={busy} onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="btn solid" disabled={busy}>
              {busy ? "Making it" : "Make the invite"}
            </button>
          </div>
        </form>
      </Sheet>
    );
  }

  const code = () => api.squadCode(squad.id);
  const alone = squad.members.length < 2;
  return (
    <Sheet title="Your invite" small onClose={onClose}>
      <h2>{alone ? "Send this to your friend" : `Invite someone to ${squadTitle(squad, nodeId)}`}</h2>
      <p>They paste it into TokenShare once. After that you can share with each other without codes.</p>
      <p className="muted mt-2 text-[13px]">Anyone who has the invite can join. You'll all see how much each other has left, but nobody can use your plan until you share it.</p>
      <div className="actions">
        <CopyButton text={code} onError={setProblem}>
          Copy invite only
        </CopyButton>
        <CopyButton
          buttonRef={copyRef}
          text={async () => `Let's share our AI plans in TokenShare. Paste this into it:\n\n${await code()}`}
          className="btn solid"
          onError={setProblem}
        >
          Copy message
        </CopyButton>
      </div>
      <div className="help">
        <p className="muted">New to TokenShare? Their own agent can set it up from this.</p>
        <CopyButton text={FRIEND_SETUP_PROMPT} onError={setProblem}>
          Copy setup instructions
        </CopyButton>
      </div>
      <Problem agentGoal="share" onError={setProblem}>
        {problem}
      </Problem>
      <button type="button" className="btn mt-4" onClick={onClose}>
        Done
      </button>
    </Sheet>
  );
}

export function LeaveSheet({
  squad,
  nodeId,
  onLeave,
  onClose,
}: {
  squad: Squad;
  nodeId: string;
  onLeave: () => Promise<void>;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const title = squadTitle(squad, nodeId);

  async function leave() {
    setBusy(true);
    try {
      await onLeave();
    } catch (error) {
      setProblem(explain(error));
      setBusy(false);
    }
  }

  return (
    <Sheet title={`Leave ${title}`} small locked={busy} onClose={onClose}>
      <h2>Leave {title}?</h2>
      <p>
        Sharing stops both ways with anyone you aren't in another squad with, and their tools come out of your T3 Code. To come back you'd need the
        invite again.
      </p>
      <Problem agentGoal="share" onError={setProblem}>
        {problem}
      </Problem>
      <div className="actions">
        <button type="button" className="btn" data-first disabled={busy} onClick={onClose}>
          Stay
        </button>
        <button type="button" className="btn danger" disabled={busy} onClick={() => void leave()}>
          Leave
        </button>
      </div>
    </Sheet>
  );
}
