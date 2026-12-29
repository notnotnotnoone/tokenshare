// What asks for an answer or a look, at the top of the board.
import { useState, type FormEvent } from "react";
import { api, explain } from "../lib/api";
import { chatsMean, suggestMore } from "../lib/chats";
import { friendColor, percentText } from "../lib/model";
import type { AskedForMore, ChatSharing, DashboardSnapshot, RunningTurn } from "../types";
import { StopTurn } from "./StopTurn";
import { Avatar, Problem } from "./ui";

interface Shared {
  refresh: () => Promise<unknown>;
  onError: (message: string) => void;
}

export function Attention({ data, onWatch, ...shared }: Shared & { data: DashboardSnapshot; onWatch: (turn: RunningTurn) => void }) {
  const unusual = data.runningTurns.filter((turn) => turn.warnings.length > 0);
  const unasked = data.chatSharing.filter((one) => one.share === null);
  if (!unusual.length && !unasked.length && !data.askedForMore.length) return null;
  return (
    <div className="attention" role="region" aria-label="Needs your attention">
      {unusual.map((turn) => (
        <Unusual key={turn.id} turn={turn} onWatch={() => onWatch(turn)} {...shared} />
      ))}
      {data.askedForMore.map((ask) => (
        <Asked key={`${ask.grantId} ${ask.peerId}`} ask={ask} {...shared} />
      ))}
      {unasked.map((one) => (
        <ChatNotice key={one.lenderPeerId} lender={one} days={data.keepChatsDays} {...shared} />
      ))}
    </div>
  );
}

function Unusual({ turn, onWatch, refresh, onError }: Shared & { turn: RunningTurn; onWatch: () => void }) {
  async function dismiss() {
    try {
      await Promise.all(turn.warnings.map(({ kind }) => api.dismissWarning(turn.id, kind)));
    } catch (error) {
      onError(explain(error));
    }
    await refresh();
  }
  return (
    <div className="ask-card" role="alert">
      <Avatar name={turn.name} color={friendColor(turn.name)} />
      <div className="grow">
        <p>
          <b>{turn.name}'s turn looks unusual</b>
          {turn.project && <span className="muted"> {turn.project}</span>}
        </p>
        <p>{turn.warnings.map((one) => one.text).join(" ")}</p>
      </div>
      <div className="ask-actions">
        <button type="button" className="btn" onClick={() => void dismiss()}>
          It's fine
        </button>
        <button type="button" className="btn" onClick={onWatch}>
          {turn.chatId ? "Watch" : "Look"}
        </button>
        <StopTurn turnId={turn.id} stopping={turn.stopping} onError={onError} />
      </div>
    </div>
  );
}

function has({ unit, now }: AskedForMore): string {
  if (unit === "percent") return `They have ${percentText(now)} of your limit.`;
  if (unit === "usd") return `They have $${now.toLocaleString("en-US")}.`;
  if (unit === "tokens") return `They have ${now.toLocaleString("en-US")} tokens.`;
  return `They can use it until you're down to ${percentText(now)}.`;
}

function Asked({ ask, refresh, onError }: Shared & { ask: AskedForMore }) {
  const [text, setText] = useState(() => String(suggestMore(ask)));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const id = `more-${ask.grantId}-${ask.peerId}`;

  async function answer(size: number | null) {
    setBusy(true);
    setProblem("");
    try {
      await api.answerMore(ask.grantId, ask.peerId, size);
    } catch (error) {
      if (size === null) onError(explain(error));
      else setProblem(explain(error));
    }
    await refresh();
    setBusy(false);
  }

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (text.trim() === "" || !Number.isFinite(Number(text))) return setProblem("Enter a number.");
    void answer(Number(text));
  };

  return (
    <form className="ask-card" onSubmit={submit} noValidate>
      <Avatar name={ask.name} color={friendColor(ask.name)} />
      <div className="grow">
        <p>
          <b>
            {ask.name} asks for more {ask.tool}
          </b>
        </p>
        <p className="muted">{has(ask)}</p>
      </div>
      <div className="ask-actions">
        <label htmlFor={id}>{ask.unit === "floor" ? "Until you're down to" : "Make it"}</label>
        <span className={`ask-size in-${ask.unit}`}>
          {ask.unit === "usd" && <span aria-hidden="true">$</span>}
          <input id={id} inputMode="decimal" autoComplete="off" value={text} aria-invalid={!!problem} onChange={(event) => setText(event.target.value)} />
          {ask.unit !== "usd" && <span>{ask.unit === "tokens" ? "tokens" : "%"}</span>}
        </span>
        <button type="button" className="btn" disabled={busy} onClick={() => void answer(null)}>
          Not now
        </button>
        <button type="submit" className="btn solid" disabled={busy}>
          Give more
        </button>
      </div>
      <Problem>{problem}</Problem>
    </form>
  );
}

function ChatNotice({ lender: { lenderPeerId, lenderName }, days, refresh, onError }: Shared & { lender: ChatSharing; days: number }) {
  const [busy, setBusy] = useState(false);
  async function choose(share: boolean) {
    setBusy(true);
    await api.setChatSharing(lenderPeerId, share).catch((error: unknown) => onError(explain(error)));
    await refresh();
    setBusy(false);
  }
  return (
    <div className="ask-card">
      <Avatar name={lenderName} color={friendColor(lenderName)} />
      <div className="grow">
        <p>
          <b>Share your chats with {lenderName}?</b>
        </p>
        <p>
          {chatsMean(lenderName, days)} Nothing has been shared so far. You can change this any time.
        </p>
      </div>
      <div className="ask-actions">
        <button type="button" className="btn" disabled={busy} onClick={() => void choose(false)}>
          Don't share
        </button>
        <button type="button" className="btn solid" disabled={busy} onClick={() => void choose(true)}>
          Share chats
        </button>
      </div>
    </div>
  );
}
