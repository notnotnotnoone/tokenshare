import { useState } from "react";
import { ChevronRight } from "lucide-react";
import { explain } from "../lib/api";
import { borrowedReset, everyWindow, usdShort, compactTokens, type Borrowed } from "../lib/model";
import { Avatar, Line, Problem, Sheet } from "./ui";
import { Glass } from "./Glass";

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

export function BorrowedTiles({
  borrowed,
  now,
  onOpen,
  onRedeem,
}: {
  borrowed: Borrowed[];
  now: number;
  onOpen: (id: string) => void;
  onRedeem: () => void;
}) {
  if (borrowed.length > 2) {
    return (
      <div className="borrowed">
        <section className="tile">
          <Glass kind="tile" />
          <div className="head">
            <h2>Yours to use</h2>
            <span className="muted">{borrowed.filter((b) => b.ready).length} ready</span>
          </div>
          <div className="shelf">
            {borrowed.map((b) => (
              <button key={b.id} type="button" onClick={() => onOpen(b.id)} style={b.color}>
                <Avatar name={b.name} color={b.color} />
                <span className="two">
                  <span style={{ fontWeight: 600 }}>{b.name}</span>
                  <span className="muted text-(length:--caption)">
                    {b.tool}. {b.status}
                  </span>
                </span>
                <span className="ticks" aria-hidden="true" style={{ opacity: b.ready ? 1 : 0.45 }}>
                  {Array.from({ length: 12 }, (_, i) => (
                    <i key={i} className={b.left !== null && (i / 12) * 100 < b.left ? "lit" : ""} />
                  ))}
                </span>
                <span className="fig text-right">{b.left === null ? "?" : `${b.left}%`}</span>
              </button>
            ))}
          </div>
        </section>
      </div>
    );
  }

  return (
    <div className="borrowed">
      {borrowed.map((b) => (
        <section key={b.id} className={`tile gauge-tile ${b.ready ? "ready" : ""}`} style={b.color}>
          <Glass kind="tile" />
          <div className="head">
            <h2>
              <button type="button" className="cover" onClick={() => onOpen(b.id)}>
                Yours from {b.name}
              </button>
            </h2>
            <ChevronRight className="chevron muted" size={16} aria-hidden="true" />
          </div>
          <div className="gauge">
            <Gauge left={b.left} faded={!b.ready} />
            <div className={`num ${b.ready ? "" : "muted"}`}>{b.left === null ? "?" : `${b.left}%`}</div>
          </div>
          <p className="muted mt-px text-center">{b.caption}</p>
          <div className="facts">
            <Line label="Status">{b.status}</Line>
            <Line label="Resets in">{borrowedReset(b, now)}</Line>
            <Line label="Their quota">{b.theirQuota}</Line>
          </div>
        </section>
      ))}
      {borrowed.length < 2 && (
        <section className="tile">
          <Glass kind="tile" />
          <div className="head">
            <h2>{borrowed.length ? "Got another code?" : "Yours to use"}</h2>
          </div>
          <p className="muted mt-1">
            {borrowed.length
              ? "Every friend's tool you add gets its own tile."
              : "When a friend sends you a code, their tool shows up here and in T3 Code."}
          </p>
          <div className="gauge mt-auto!">
            <Gauge left={null} faded />
          </div>
          <button type="button" className="btn mt-auto" onClick={onRedeem}>
            Redeem a code
          </button>
        </section>
      )}
    </div>
  );
}

export function BorrowedSheet({
  borrowed: b,
  now,
  onRemove,
  onClose,
}: {
  borrowed: Borrowed;
  now: number;
  onRemove: (id: string) => Promise<void>;
  onClose: () => void;
}) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [technical, setTechnical] = useState(false);
  const [problem, setProblem] = useState("");
  const { ticket, t3Configured } = b.source;
  const { mode, maxCostUsd, maxTokens, windowSecs } = ticket.policy;
  const caps = [maxCostUsd ? usdShort(maxCostUsd) : null, maxTokens ? `${compactTokens(maxTokens)} tokens` : null].filter(Boolean);
  const limit = mode === "lenderSafetyFloor" || !caps.length ? "No cap of its own" : `${caps.join(" or ")} ${everyWindow(windowSecs)}`;

  return (
    <Sheet title={`${b.name}'s ${b.tool}`} small onClose={onClose}>
      <div style={b.color}>
        <div className="mb-3 flex items-center gap-3">
          <Avatar name={b.name} color={b.color} />
          <h2 className="mb-0!">
            {b.name}'s {b.tool}
          </h2>
        </div>
        <div className="grid gap-1">
          <Line label="Status">{b.status}</Line>
          <Line label="Left for you">{b.left === null ? "Unknown" : `${b.left}%`}</Line>
          <Line label="Resets in">{borrowedReset(b, now)}</Line>
          <Line label="Your limit">{limit}</Line>
          <Line label="Their quota">{b.theirQuota}</Line>
          <Line label="In T3 Code">{t3Configured ? "Added" : "Not added"}</Line>
        </div>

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

        <Problem>{problem}</Problem>
        {asking ? (
          <>
            <p className="mt-4" style={{ fontWeight: 600 }}>
              Remove {b.name}'s {b.tool}?
            </p>
            <p className="mt-1">It also comes out of T3 Code. To get it back you'd need the code again.</p>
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
