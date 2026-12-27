import { useEffect, useState } from "react";
import { ChevronRight } from "lucide-react";
import { api, explain } from "../lib/api";
import { OwnTurns } from "../activity/OwnTurns";
import { chatsMean } from "../lib/chats";
import { borrowedReset, expiryText, percentText, type Borrowed } from "../lib/model";
import type { Check, DashboardSnapshot } from "../types";
import { AgentPrompt, Avatar, CopyButton, Line, Problem, Sheet } from "./ui";

const TICKS = 31;

export function Gauge({ left, faded, off = "var(--dim)" }: { left: number | null; faded: boolean; off?: string }) {
  return (
    <svg viewBox="0 0 168 86" aria-hidden="true">
      {Array.from({ length: TICKS }, (_, i) => {
        const angle = Math.PI * (1 + i / (TICKS - 1));
        const [x, y] = [Math.cos(angle), Math.sin(angle)];
        const lit = left !== null && left > 0 && (i / (TICKS - 1)) * 100 <= left;
        return (
          <line
            key={i}
            x1={84 + x * 60}
            y1={82 + y * 60}
            x2={84 + x * 78}
            y2={82 + y * 78}
            stroke={lit ? "var(--a)" : off}
            opacity={lit && faded ? 0.45 : 1}
            strokeWidth={4.6}
            strokeLinecap="round"
          />
        );
      })}
    </svg>
  );
}

/** What T3 Code and the checks call it: one code, or everything from one person's tool. */
const idOf = ({ source: { direct, ticket } }: Borrowed) => (direct ? ticket.providerInstanceId : ticket.grantId);

export function BorrowedSheet({
  borrowed: b,
  data,
  now,
  refresh,
  onRemove,
  onClose,
}: {
  borrowed: Borrowed;
  data: DashboardSnapshot;
  now: number;
  refresh: () => Promise<unknown>;
  onRemove: (id: string) => Promise<void>;
  onClose: () => void;
}) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [technical, setTechnical] = useState(false);
  const [problem, setProblem] = useState("");
  const { ticket, t3Configured } = b.source;
  const checkId = idOf(b);
  const [elsewhere, setElsewhere] = useState(false);
  const [turnsOpen, setTurnsOpen] = useState(false);
  const command = [
    `"${data.shimPath}"`,
    `--grant ${checkId}`,
    ...(data.daemonPort === 4242 ? [] : [`--daemon-url http://127.0.0.1:${data.daemonPort}`]),
  ].join(" ");

  const leftDisplay =
    b.left === null
      ? "Unknown"
      : b.source.quota.paused
        ? `${percentText(b.left)} (when paused)`
        : !b.source.quota.online
          ? `${percentText(b.left)} (when last seen)`
          : `${percentText(b.left)}`;

  return (
    <Sheet title={`${b.name}'s ${b.tool}`} small locked={busy} onClose={onClose}>
      <div style={b.color}>
        <div className="mb-3 flex items-center gap-3">
          <Avatar name={b.name} color={b.color} />
          <h2 className="mb-0!">
            {b.name}'s {b.tool}
          </h2>
        </div>
        <div className="grid gap-1">
          <Line label="Status">{b.status}</Line>
          <Line label="You get">{b.share}</Line>
          <Line label="Left for you">{leftDisplay}</Line>
          <Line label="Resets in">{borrowedReset(b, now)}</Line>
          <Line label="Ends">{expiryText(b.expiresAt, now)}</Line>
          <Line label="Left on their plan">{b.theirQuota}</Line>
          <Line label="In T3 Code">{t3Configured ? "Added" : "Not added"}</Line>
        </div>

        <AskMore borrowed={b} data={data} now={now} refresh={refresh} onError={setProblem} />
        <BorrowedHelp borrowed={b} now={now} onError={setProblem} />
        {t3Configured && b.ready && <p className="mt-3">In T3 Code, pick "{ticket.displayName}" as the provider.</p>}

        <ShareChats borrowed={b} data={data} refresh={refresh} onError={setProblem} />

        <div>
          <button type="button" className="more" aria-expanded={turnsOpen} onClick={() => setTurnsOpen(!turnsOpen)}>
            <ChevronRight size={15} aria-hidden="true" />
            Your turns
          </button>
        </div>
        {turnsOpen && <OwnTurns grantId={ticket.grantId} now={now} />}
        <div>
          <button type="button" className="more" aria-expanded={elsewhere} onClick={() => setElsewhere(!elsewhere)}>
            <ChevronRight size={15} aria-hidden="true" />
            Use it in another app
          </button>
        </div>
        {elsewhere && (
          <>
            <p className="mt-1">Any editor that can run ACP agents, such as Zed, can start it with this command. Keep TokenShare open while you use it.</p>
            <p className="code path mt-2!">{command}</p>
            <div className="mt-2">
              <CopyButton text={command} onError={setProblem}>
                Copy command
              </CopyButton>
            </div>
          </>
        )}
        <button type="button" className="more" aria-expanded={technical} onClick={() => setTechnical(!technical)}>
          <ChevronRight size={15} aria-hidden="true" />
          Connection details
        </button>
        {technical && (
          <dl className="detail">
            <dt>Provider ID</dt>
            <dd>{ticket.providerInstanceId}</dd>
            <dt>Their node</dt>
            <dd>{ticket.lenderNodeId}</dd>
            <dt>Relay</dt>
            <dd>{ticket.lenderRelayUrl || "None"}</dd>
            <dt>Direct addresses</dt>
            <dd>{ticket.lenderDirectAddrs?.join(", ") || "None"}</dd>
          </dl>
        )}

        <Problem agentGoal="borrow" grantId={checkId} onError={setProblem}>
          {problem}
        </Problem>
        {asking ? (
          <>
            <p className="mt-4" style={{ fontWeight: 600 }}>
              Remove {b.name}'s {b.tool}?
            </p>
            <p className="mt-1">
              It also comes out of T3 Code. {b.source.direct ? `${b.name} can always share it again.` : "To get it back you'd need the code again."}
            </p>
            <div className="actions">
              <button type="button" className="btn" autoFocus onClick={() => setAsking(false)}>
                Keep
              </button>
              <button
                type="button"
                className="btn danger"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  try {
                    await onRemove(b.id);
                  } catch (error) {
                    setProblem(explain(error));
                    setBusy(false);
                  }
                }}
              >
                Remove
              </button>
            </div>
          </>
        ) : (
          <div className="actions">
            <button type="button" className="btn" onClick={() => setAsking(true)}>
              Remove
            </button>
            <button type="button" className="btn solid" data-first onClick={onClose}>
              Done
            </button>
          </div>
        )}
      </div>
    </Sheet>
  );
}

const ASKED = {
  waiting: (name: string) => `Asked. It reaches ${name} once they're online.`,
  asked: (name: string) => `Asked. Waiting for ${name}'s answer.`,
  given: (name: string) => `${name} gave you more.`,
  declined: (name: string) => `${name} said not now.`,
  outdated: (name: string) => `${name} has to update TokenShare before you can ask here.`,
};

interface PartProps {
  borrowed: Borrowed;
  data: DashboardSnapshot;
  refresh: () => Promise<unknown>;
  onError: (message: string) => void;
}

function AskMore({ borrowed: b, data, now, refresh, onError }: PartProps & { now: number }) {
  const [busy, setBusy] = useState(false);
  const { grantId } = b.source.ticket;
  const answer = data.asks[grantId]?.answer;
  if (b.source.quota.revoked || (b.expiresAt !== null && b.expiresAt <= now)) return null;
  const open = answer === "waiting" || answer === "asked";
  return (
    <div className="ask-more">
      <p className="muted" role="status">
        {answer && ASKED[answer](b.name)}
      </p>
      {!open && (
        <button
          type="button"
          className="btn"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            onError("");
            await api.askMore(grantId).catch((error: unknown) => onError(explain(error)));
            await refresh();
            setBusy(false);
          }}
        >
          {busy ? "Asking..." : answer ? "Ask again" : "Ask for more"}
        </button>
      )}
    </div>
  );
}

function ShareChats({ borrowed: b, data, refresh, onError }: PartProps) {
  const [busy, setBusy] = useState(false);
  const { lenderNodeId } = b.source.ticket;
  const sharing = data.chatSharing.find((one) => one.lenderPeerId === lenderNodeId);
  if (!sharing) return null;
  return (
    <label className="check">
      <input
        type="checkbox"
        checked={sharing.share === true}
        disabled={busy}
        onChange={async (event) => {
          setBusy(true);
          onError("");
          await api.setChatSharing(lenderNodeId, event.target.checked).catch((error: unknown) => onError(explain(error)));
          await refresh();
          setBusy(false);
        }}
      />
      <span>
        <span className="block" style={{ fontWeight: 600 }}>
          Share my chats with {b.name}
        </span>
        <span className="muted block text-[13px]">
          {chatsMean(b.name, data.keepChatsDays)}
          {sharing.share && ` Turning this off also deletes the ones kept there, once ${b.name}'s TokenShare is online.`}
        </span>
      </span>
    </label>
  );
}

/** What to do when a friend's tool can't be used: ask the friend, or have an agent look here. */
function BorrowedHelp({ borrowed: b, now, onError }: { borrowed: Borrowed; now: number; onError: (message: string) => void }) {
  const { ticket, quota, t3Configured } = b.source;
  const checkId = idOf(b);
  const [friend, setFriend] = useState<Check | null>(null);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [looking, setLooking] = useState(false);
  const expired = b.expiresAt !== null && b.expiresAt <= now;
  const paused = quota.paused === true;
  const away = !quota.online && !quota.revoked && !expired && !paused;

  useEffect(() => {
    if (!away) {
      setFriend(null);
      setCheckError(null);
      return;
    }
    let closed = false;
    setLooking(true);
    setCheckError(null);
    api
      .checks("borrow", checkId)
      .then((report) => {
        if (!closed) setFriend(report.checks.find((c) => c.id === `friend:${checkId}`) ?? null);
      })
      .catch((error: unknown) => {
        if (!closed) setCheckError(explain(error));
      })
      .finally(() => {
        if (!closed) setLooking(false);
      });
    return () => {
      closed = true;
    };
  }, [away, checkId]);

  if (paused && t3Configured) {
    return (
      <div className="help">
        <p className="muted" role="status">
          {b.name} paused sharing right now. It works again when they turn sharing back on.
        </p>
      </div>
    );
  }
  if (!away && t3Configured) return null;
  if (checkError) {
    return (
      <Problem agentGoal="borrow" grantId={checkId} onError={onError}>
        {`Couldn't check connection: ${checkError}`}
      </Problem>
    );
  }
  const problem = away ? `${ticket.displayName} isn't working. ${friend?.detail ?? b.status}` : `${ticket.displayName} isn't in T3 Code yet.`;
  return (
    <div className="help" aria-busy={looking}>
      <p role="status">{looking ? `Trying to reach ${b.name}` : away ? (friend?.detail ?? `${b.name} can't be reached right now.`) : "It isn't in T3 Code yet."}</p>
      {!looking && (
        <>
          {friend?.messageForFriend && (
            <CopyButton text={friend.messageForFriend} onError={onError}>
              Copy a message for {b.name}
            </CopyButton>
          )}
          <AgentPrompt goal="borrow" problem={problem} grantId={checkId} onError={onError} />
        </>
      )}
    </div>
  );
}
