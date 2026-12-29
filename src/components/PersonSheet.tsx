import { useEffect, useState } from "react";
import { ChevronRight } from "lucide-react";
import { api, explain } from "../lib/api";
import { compactTokens, countdown, durationText, expiryText, headline, percentText, plural, windowName, type Friend } from "../lib/model";
import { waitingText, type Person } from "../lib/people";
import { Extras } from "./Extras";
import { Avatar, CopyButton, Line, Problem, Sheet } from "./ui";

/** Everything between you and one person, or what a whole squad draws from. */
export function PersonSheet({
  person,
  everyone,
  now,
  extras,
  group,
  onExtras,
  onShare,
  onStop,
  onRemove,
  onChats,
  onOpenBorrowed,
  onClose,
}: {
  person: Person;
  everyone?: boolean;
  now: number;
  extras: Record<string, string[]>;
  /** The squad they're in with you, whose choice of skills they get. */
  group?: { key: string; name: string } | null;
  /** After a choice of skills was saved. */
  onExtras: () => Promise<unknown>;
  onShare?: () => void;
  onStop: (id: string) => Promise<void>;
  /** Offered only for offline squad members so dead/ghost entries can be cleared across the squad. */
  onRemove?: () => Promise<void>;
  onChats: (chatId: string) => void;
  onOpenBorrowed: (id: string) => void;
  onClose: () => void;
}) {
  const [problem, setProblem] = useState("");
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [removing, setRemoving] = useState(false);
  const { name, gives, gets } = person;
  // The newest one is where to start.
  const [chatId, setChatId] = useState<string | null>(null);
  useEffect(() => {
    let closed = false;
    if (person.peerId) api.chats().then((chats) => !closed && setChatId(chats.find((chat) => chat.who === person.peerId)?.id ?? null), () => {});
    return () => {
      closed = true;
    };
  }, [person.peerId]);
  let where = person.online ? "Online" : "Offline";
  if (person.online === false && person.plansAt) where = `Offline. Last seen ${countdown(now - person.plansAt)} ago`;
  if (everyone) where = "They all draw from the same amount, first come, first served.";
  else if (person.online === null) where = "Not in a squad with you";

  return (
    <Sheet title={name} onClose={onClose}>
      <div className="mb-1 flex items-center gap-3">
        <Avatar name={name} color={person.color} />
        <div className="min-w-0">
          <h2 className="mb-0!">{name}</h2>
          <p className="muted text-[13px]">{where}</p>
        </div>
      </div>

      {person.plans.length > 0 && (
        <>
          <h3>Left on their plan</h3>
          <div className="grid gap-1">
            {person.plans.flatMap(({ tool, windows }) =>
              windows.map(({ window, left, resetsAt }) => (
                <Line key={`${tool} ${window}`} label={`${tool}, ${windowName(window)}`}>
                  {percentText(left)}
                  {resetsAt && <span className="muted font-normal"> · resets in {countdown(Date.parse(resetsAt) - now)}</span>}
                </Line>
              )),
            )}
          </div>
        </>
      )}

      {!everyone && (
        <>
          <h3>You can use</h3>
          {gives.length ? (
            <div className="rows">
              {gives.map((b) => (
                <button key={b.id} type="button" className="text-left" onClick={() => onOpenBorrowed(b.id)}>
                  <span className="grow">
                    <span className="block" style={{ fontWeight: 550 }}>
                      {b.tool}
                    </span>
                    <span className="muted block text-[13px]">{b.ready && !b.source.t3Configured ? "Not in T3 Code" : b.status}</span>
                    <span className="muted block text-[13px]">
                      {b.share} · {b.expiresAt ? `Ends ${expiryText(b.expiresAt, now).toLowerCase()}` : "No end"}
                    </span>
                  </span>
                  <span className="fig">{b.left === null ? "" : `${percentText(b.left)} left`}</span>
                  <ChevronRight size={16} className="muted flex-none" aria-hidden="true" />
                </button>
              ))}
            </div>
          ) : (
            <p className="muted">Nothing from {name} right now.</p>
          )}
        </>
      )}

      <h3>{everyone ? "What you share" : "They can use"}</h3>
      {gets.length ? (
        <div className="rows">
          {gets.map((f) => (
            <Given key={f.id} friend={f} now={now} onStop={onStop} onError={setProblem} />
          ))}
        </div>
      ) : (
        <p className="muted">{everyone ? "Nothing shared with everyone right now." : "You aren't sharing anything with them right now."}</p>
      )}
      {chatId && (
        <button type="button" className="more" onClick={() => onChats(chatId)}>
          See their chats
          <ChevronRight size={15} aria-hidden="true" />
        </button>
      )}

      {(onShare || gets.length > 0) && (
        <Extras key={person.key} who={everyone ? "everyone" : name} chosenBy={person.key} extras={extras} group={group} onSaved={onExtras} onError={setProblem} />
      )}

      <Problem agentGoal="share" onError={setProblem}>
        {problem}
      </Problem>
      {onRemove && confirmRemove && (
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <p className="grow text-[13px] whitespace-normal!">
            Remove {name} from the squad? They come back automatically if they reconnect later.
          </p>
          <button type="button" className="btn" disabled={removing} onClick={() => setConfirmRemove(false)}>
            Keep
          </button>
          <button
            type="button"
            className="btn danger"
            disabled={removing}
            onClick={() => {
              setRemoving(true);
              setProblem("");
              void onRemove().catch((error) => {
                setProblem(explain(error));
                setRemoving(false);
              });
            }}
          >
            Remove
          </button>
        </div>
      )}
      <div className="actions">
        {onRemove && !confirmRemove && (
          <button type="button" className="btn danger" onClick={() => setConfirmRemove(true)}>
            Remove
          </button>
        )}
        <button type="button" className="btn" data-first={onShare ? undefined : ""} onClick={onClose}>
          Done
        </button>
        {onShare && (
          <button type="button" className="btn solid min-w-0" data-first onClick={onShare}>
            <span className="truncate">Share with {everyone ? "everyone" : name}</span>
          </button>
        )}
      </div>
    </Sheet>
  );
}

const ANSWERS = {
  waiting: "not online yet",
  asked: "hasn't answered",
  accepted: "accepted",
  declined: "said no",
  outdated: "needs to update TokenShare",
} as const;

function Given({
  friend: f,
  now,
  onStop,
  onError,
}: {
  friend: Friend;
  now: number;
  onStop: (id: string) => Promise<void>;
  onError: (message: string) => void;
}) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const waiting = waitingText(f);
  const { value, unit } = headline(f);

  async function stop() {
    setBusy(true);
    try {
      await onStop(f.id);
    } catch (error) {
      onError(explain(error));
    } finally {
      setBusy(false);
    }
  }

  if (asking) {
    return (
      <div className="flex-wrap">
        <div className="grow">
          <p className="whitespace-normal!" style={{ fontWeight: 600 }}>
            {f.to ? `Stop sharing ${f.tool} with ${f.everyone ? "everyone" : f.name}?` : `End ${f.name}'s code?`}
          </p>
          <p className="text-[13px] whitespace-normal!">
            {f.session ? "Their current turn can finish. " : ""}
            {f.to ? "You can share it again whenever you like." : "You can't undo this. They'd need a new code."}
          </p>
        </div>
        <button type="button" className="btn" autoFocus onClick={() => setAsking(false)}>
          Keep
        </button>
        <button type="button" className="btn danger" disabled={busy} onClick={() => void stop()}>
          {f.to ? "Stop sharing" : "End code"}
        </button>
      </div>
    );
  }

  let ends = f.expiresAt ? `Ends ${expiryText(f.expiresAt, now).toLowerCase()}` : "No end";
  if (f.startSecs) ends = `${durationText(f.startSecs)} from when they accept`;
  const limits = [
    f.share,
    f.floor ? `Stops at ${f.floor}%` : "",
    f.maxTokens && f.limit.kind !== "tokens" ? `Max ${compactTokens(f.maxTokens)} tokens` : "",
    ends,
  ];
  const refused = !!f.to && f.to.every((one) => one.answer === "declined");
  return (
    <div className="flex-wrap">
      <div className="grow">
        <p style={{ fontWeight: 550 }}>{f.tool}</p>
        <p className="muted text-[13px]">{waiting ?? `${f.status}. ${plural(f.turns, "turn")}`}</p>
        <p className="muted text-[13px]">{limits.filter(Boolean).join(" · ")}</p>
        {f.everyone && (
          <p className="muted text-[13px] whitespace-normal!">{f.to!.map((one) => `${one.name} ${ANSWERS[one.answer]}`).join(", ")}</p>
        )}
      </div>
      {!waiting && (
        <p className="fig text-right">{f.limit.kind === "plan" && f.stopped !== "unreadable" ? `${percentText((f.limit.left / f.limit.cap) * 100)} left` : `${value} ${unit}`}</p>
      )}
      {!f.to && (
        <CopyButton text={() => api.grantCode(f.id)} onError={onError}>
          Copy code
        </CopyButton>
      )}
      <button type="button" className="btn" disabled={busy} onClick={() => (waiting ? void stop() : setAsking(true))}>
        {refused ? "Clear" : waiting ? "Cancel" : f.to ? "Stop" : "End"}
      </button>
    </div>
  );
}
