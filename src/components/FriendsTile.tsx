import { useState, type CSSProperties } from "react";
import { ChevronRight } from "lucide-react";
import { api, explain } from "../lib/api";
import { compactTokens, expiryText, headline, plural, resetText, type Friend } from "../lib/model";
import { Avatar, CopyButton, Line, Problem, Sheet, Units } from "./ui";

const VISIBLE = 4;

export function FriendsTile({
  friends,
  front,
  now,
  onFront,
  onRevoke,
  onShare,
  onSeeAll,
  onError,
}: {
  /** Every grant, oldest first. */
  friends: Friend[];
  front: string | null;
  now: number;
  onFront: (id: string) => void;
  onRevoke: (friend: Friend) => Promise<void>;
  onShare: () => void;
  onSeeAll: () => void;
  onError: (message: string) => void;
}) {
  const active = friends.filter((f) => !f.revoked);
  const picked = active.find((f) => f.id === front) ?? active.find((f) => f.session) ?? active[active.length - 1];
  // The picked card sits in front; behind it, whoever is running and then the newest codes.
  const behind = active
    .filter((f) => f !== picked)
    .sort((a, b) => Number(!!a.session) - Number(!!b.session) || a.createdAt - b.createdAt)
    .slice(-(VISIBLE - 1));
  const stack = picked ? [...behind, picked] : [];
  const step = Math.min(40, Math.floor(104 / Math.max(1, stack.length - 1)));

  return (
    <section
      className="tile cards"
      style={{ gridArea: "cards" }}
      onPointerMove={(event) => {
        const box = event.currentTarget.getBoundingClientRect();
        event.currentTarget.style.setProperty("--gx", `${((event.clientX - box.left) / box.width) * 100}%`);
      }}
    >
      <div className="head">
        <h2>Friends using yours</h2>
        {friends.length > 0 && (
          <button type="button" className="link" onClick={onSeeAll}>
            {active.length > stack.length ? `All ${active.length}` : "See all"}
          </button>
        )}
      </div>

      {picked ? (
        <>
          <div className="stack">
            <div className="panel-backing" style={picked.color} aria-hidden="true" />
            {/* Rendered in a fixed order so a card keeps its element, and its motion, when it changes place. */}
            {active
              .filter((f) => stack.includes(f))
              .map((f) => {
                const place = stack.indexOf(f);
                const { value, unit, caption } = headline(f);
                return (
                  <button
                    key={f.id}
                    type="button"
                    className={`card ${f === picked ? "front" : ""}`}
                    aria-pressed={f === picked}
                    aria-label={`${f.name}, ${value} ${unit} ${caption}, ${f.status}`}
                    onClick={() => onFront(f.id)}
                    style={
                      {
                        ...f.color,
                        "--y": `${place * step}px`,
                        "--s": 1 - (stack.length - 1 - place) * 0.05,
                        zIndex: place + 1,
                      } as CSSProperties
                    }
                  >
                    <span className="card-top">
                      <span className="truncate">{f.name}</span>
                      <span className="fig">
                        {value} <small>{unit}</small>
                      </span>
                    </span>
                    <span className="card-body">
                      <Units limit={f.limit} />
                      {caption}. {f.status}
                    </span>
                  </button>
                );
              })}
          </div>
          <CardPanel key={picked.id} friend={picked} now={now} onRevoke={onRevoke} onError={onError} />
        </>
      ) : (
        <div className="flex flex-1 flex-col p-4 pt-2">
          <p style={{ fontWeight: 500 }}>Nobody has a code yet</p>
          <p className="muted mt-1">Pick a slice of your plan and send a friend the code.</p>
          <div className="relative my-4 flex-1" aria-hidden="true">
            {["lilac", "sky", "lime"].map((name, i) => (
              <span
                key={name}
                className="card absolute"
                style={
                  {
                    "--a": `var(--${name})`,
                    "--b": `var(--${name}-2)`,
                    inset: `${i * 34}px ${(2 - i) * 6}px 0`,
                  } as CSSProperties
                }
              />
            ))}
          </div>
          <button type="button" className="btn solid" onClick={onShare}>
            Share with a friend
          </button>
        </div>
      )}
    </section>
  );
}

export function RevokeConfirm({ friend, onKeep, onRevoke }: { friend: Friend; onKeep: () => void; onRevoke: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  return (
    <>
      <p className="truncate" style={{ fontWeight: 600 }} title={`Revoke ${friend.name}'s code?`}>
        Revoke {friend.name}'s code?
      </p>
      <p className="text-[12.5px] leading-snug">{friend.session ? "Their current turn can finish. " : ""}You can't undo this. They'd need a new code.</p>
      <div className="panel-actions">
        <button type="button" className="btn" autoFocus onClick={onKeep}>
          Keep
        </button>
        <button
          type="button"
          className="btn danger"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            await onRevoke();
            setBusy(false);
          }}
        >
          Revoke
        </button>
      </div>
    </>
  );
}

function CardPanel({
  friend,
  now,
  onRevoke,
  onError,
}: {
  friend: Friend;
  now: number;
  onRevoke: (friend: Friend) => Promise<void>;
  onError: (message: string) => void;
}) {
  const [asking, setAsking] = useState(false);
  return (
    <div className="panel glass on-glass">
      {asking ? (
        <RevokeConfirm friend={friend} onKeep={() => setAsking(false)} onRevoke={() => onRevoke(friend)} />
      ) : (
        <>
          <Line label={friend.tools.length > 1 ? "Tools" : "Tool"}>{friend.tool}</Line>
          <Line label="Resets in">{resetText(friend.resetsAt, friend.windowSecs, now)}</Line>
          <Line label="Code ends">{expiryText(friend.expiresAt, now)}</Line>
          <div className="panel-actions">
            <CopyButton text={() => api.grantCode(friend.id)} onError={onError}>
              Copy code
            </CopyButton>
            <button type="button" className="btn" onClick={() => setAsking(true)}>
              Revoke
            </button>
          </div>
        </>
      )}
    </div>
  );
}

/** Every code you've made, including the ones that have ended. */
export function FriendsSheet({
  friends,
  now,
  onRevoke,
  onClose,
}: {
  friends: Friend[];
  now: number;
  onRevoke: (id: string) => Promise<void>;
  onClose: () => void;
}) {
  const [asking, setAsking] = useState<string | null>(null);
  const [problem, setProblem] = useState("");
  const newest = [...friends].sort((a, b) => b.createdAt - a.createdAt);
  const active = newest.filter((f) => !f.revoked);
  const ended = newest.filter((f) => f.revoked);
  const [showEnded, setShowEnded] = useState(() => ended.length <= 5);

  async function revoke(id: string) {
    try {
      await onRevoke(id);
      setAsking(null);
    } catch (error) {
      setProblem(explain(error));
    }
  }

  return (
    <Sheet title="Friends using yours" onClose={onClose}>
      <h2>Friends using yours</h2>
      {!active.length && <p>No codes are active right now.</p>}
      <div className="rows">
        {active.map((f) =>
          asking === f.id ? (
            <div key={f.id} className="block! py-3!">
              <RevokeConfirm friend={f} onKeep={() => setAsking(null)} onRevoke={() => revoke(f.id)} />
            </div>
          ) : (
            <div key={f.id}>
              <Avatar name={f.name} color={f.color} />
              <div className="grow">
                <p style={{ fontWeight: 500 }}>{f.name}</p>
                <p className="muted text-[13px]">
                  {f.tool}. {f.status}. {plural(f.turns, "turn")}
                </p>
                <p className="muted text-[13px]">
                  {f.share}
                  {f.floor ? ` · Stops at ${f.floor}%` : ""}
                  {f.maxTokens && f.limit.kind !== "tokens" ? ` · Max ${compactTokens(f.maxTokens)} tokens` : ""}
                  {" · "}
                  {f.expiresAt ? `Ends ${expiryText(f.expiresAt, now).toLowerCase()}` : "No end date"}
                </p>
              </div>
              <p className="fig text-right">
                {headline(f).value} {headline(f).unit}
              </p>
              <CopyButton text={() => api.grantCode(f.id)} onError={setProblem}>
                Copy code
              </CopyButton>
              <button type="button" className="btn" onClick={() => setAsking(f.id)}>
                Revoke
              </button>
            </div>
          ),
        )}
      </div>
      {ended.length > 0 && (
        <>
          <button type="button" className="more mt-5!" aria-expanded={showEnded} onClick={() => setShowEnded(!showEnded)}>
            <ChevronRight size={15} aria-hidden="true" />
            Ended ({ended.length})
          </button>
          {showEnded && (
            <div className="rows mt-1">
              {ended.map((f) => (
                <div key={f.id}>
                  <Avatar name={f.name} color={f.color} />
                  <div className="grow">
                    <p style={{ fontWeight: 500 }}>{f.name}</p>
                    <p className="muted text-[13px]">
                      {f.tool}. {f.status}
                    </p>
                  </div>
                  <p className="muted text-[13px]">Made {new Date(f.createdAt).toLocaleDateString()}</p>
                </div>
              ))}
            </div>
          )}
        </>
      )}
      <Problem agentGoal="share" onError={setProblem}>
        {problem}
      </Problem>
      <div className="actions justify-end">
        <button type="button" className="btn solid max-w-40" data-first onClick={onClose}>
          Done
        </button>
      </div>
    </Sheet>
  );
}
