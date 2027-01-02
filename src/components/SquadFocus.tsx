// A row of friends, and what goes each way for the one picked.
import { useState, type CSSProperties } from "react";
import { friendColor, percentText, usd, type Borrowed, type Friend } from "../lib/model";
import { nextUp, waitingText, type Person } from "../lib/people";
import { agoText } from "../activity/dates";
import { usePolled } from "../activity/poll";
import { ChatsSheet } from "./ChatsSheet";
import { api } from "../lib/api";
import type { DashboardSnapshot, SquadChoice } from "../types";
import { convert, limitsFor, pct, toolOf, until, usableNow, type Tool } from "../lib/share";

export interface SquadFocusProps {
  data: DashboardSnapshot;
  people: Person[];
  rest: Person[];
  together: Friend[];
  choices: SquadChoice[];
  onOpen: (key: string) => void;
  onOpenEveryone: () => void;
  onOpenSquad: () => void;
  onShare: (person: Person | null) => void;
}

// Color says whose plan it comes out of: theirs, or yours (orange, as on "Your plan").
const YOURS = { "--a": "var(--you)", "--b": "var(--you-2)" } as CSSProperties;
const EVERYONE = friendColor("Everyone");

function Bars({ share, count = 20 }: { share: number; count?: number }) {
  return (
    <span className="sq-bars" aria-hidden="true">
      {Array.from({ length: count }, (_, i) => (
        <i key={i} className={(i + 0.5) / count <= share ? "lit" : ""} />
      ))}
    </span>
  );
}

/** What you gave: the part still there, or why there is nothing to count. */
function given(f: Friend): { text: string; share: number | null } {
  const note = waitingText(f) ?? (f.stopped ? f.status : null);
  if (note) return { text: note, share: null };
  if (f.limit.kind === "open") return { text: "No cap", share: null };
  const share = f.limit.cap ? f.limit.left / f.limit.cap : 0;
  return { text: `${percentText(share * 100)} left`, share };
}

function got(b: Borrowed): { text: string; share: number | null } {
  if (!b.ready && b.status) return { text: b.status, share: null };
  return b.left === null ? { text: "?", share: null } : { text: percentText(b.left), share: b.left / 100 };
}

const toolNamed = (name: string): Tool => (name.includes("OpenCode") ? "opencode" : "claude");
interface Room {
  big: string;
  sub: string;
  /** Just when it refills, or why there is no amount. */
  when: string;
  share: number | null;
}

const refills = (at: number | null, now: number) => (at && at > now ? `refills in ${until(at, now)}` : "");
const line = (...parts: string[]) => parts.filter(Boolean).join(", ");

/** What you can use of theirs right now, as a percent of their week. */
function theirRoom(b: Borrowed, person: Person, now: number): Room {
  const shown = got(b);
  if (shown.share === null) return { big: "Not now", sub: shown.text, when: shown.text, share: null };
  const tool = toolNamed(b.tool);
  const planShare = b.source.quota.planShare ?? b.source.ticket.policy.planShare;
  if (!planShare) return { big: shown.text, sub: line("of your share", refills(b.resetsAt, now)), when: refills(b.resetsAt, now), share: shown.share };
  const plan = person.plans.find((p) => toolNamed(p.tool) === tool);
  const limits = limitsFor(tool, plan ? { checkedAt: "", remainingPct: 0, source: "t3Code", windows: plan.windows.map((w) => ({ id: w.window === "session" ? "session" : "weekly", label: "", usedPercent: 100 - w.left, resetsAt: w.resetsAt })) } : null, now);
  const can = usableNow(tool, convert(tool, planShare.percent * shown.share, planShare.window, "weekly"), limits);
  const at = can.heldBy ? can.heldBy.resetsAt : b.resetsAt;
  const sub = line(can.heldBy ? `of their week, held by their ${can.heldBy.short}` : "of their week", refills(at, now));
  return { big: pct(can.percent), sub, when: refills(at, now), share: shown.share };
}

/** What they can use of yours right now, as a percent of your week. */
function yourRoom(f: Friend, data: DashboardSnapshot, now: number): Room {
  const shown = given(f);
  if (shown.share === null || f.limit.kind !== "plan") return { big: f.limit.kind === "open" ? "Open" : "Not yet", sub: shown.text, when: shown.text, share: null };
  const providerId = data.issuedGrants.find((g) => g.id === f.id)?.localProviderId ?? "";
  const tool = toolOf(data.localProviders.find((p) => p.id === providerId)?.kind);
  if (!tool) return { big: shown.text, sub: "of their share", when: "", share: shown.share };
  const can = usableNow(tool, convert(tool, f.limit.left, f.limit.window, "weekly"), limitsFor(tool, data.providerQuotas[providerId], now));
  const at = can.heldBy ? can.heldBy.resetsAt : f.resetsAt;
  const sub = line(can.heldBy ? `of your week, held by your ${can.heldBy.short}` : "of your week", refills(at, now));
  return { big: pct(can.percent), sub, when: refills(at, now), share: shown.share };
}

function Amount({ tool, room, title }: { tool: string; room: Room; title?: string }) {
  return (
    <div className="sq-amount" title={title ?? room.sub}>
      <b className="num">{room.big}</b>
      <span>{tool}</span>
      <Bars share={room.share ?? 0} count={16} />
      <span className="sq-when">{room.sub}</span>
    </div>
  );
}

const short = (tool: string) => (toolNamed(tool) === "claude" ? "Claude Code" : "OpenCode");

export function SquadFocus({ data, people, rest, together, choices, onOpen, onOpenEveryone, onOpenSquad, onShare }: SquadFocusProps) {
  const all = [...people, ...rest];
  const [picked, setPicked] = useState<string | null>(null);
  const everyone = picked === "everyone";
  const person = all.find((p) => p.key === picked) ?? all[0];
  const [watching, setWatching] = useState<string | null>(null);
  const chats = usePolled("squad-chats", api.chats, 3000).value ?? [];
  const mine = usePolled("squad-turns", () => api.ownTurns({ grantId: null, wasted: false, skip: 0, limit: 20 }), 5000).value?.turns ?? [];
  const now = Date.now();
  if (!person) return null;

  const tab = (key: string, name: string, color: CSSProperties, away: boolean) => (
    <button key={key} type="button" aria-pressed={everyone ? key === "everyone" : key === person.key} className={away ? "away" : ""} style={color} onPointerDown={() => setPicked(key)} onClick={() => setPicked(key)}>
      <span className="sq-face">{name[0]}</span>
      <span className="truncate">{name}</span>
    </button>
  );
  const next = choices.filter((c) => nextUp(c)?.name === person.name).map((c) => c.tool);

  const lately = everyone
    ? []
    : [
        ...chats.filter((c) => c.who === person.peerId).map((c) => ({ key: c.id, mine: false, title: c.title, where: c.project, usd: c.usd, at: c.updatedAt, chatId: c.id as string | null })),
        ...mine.filter((t) => t.lenderPeerId === person.peerId && t.kind === "turn").map((t) => ({ key: t.id, mine: true, title: `You used their ${short(t.tool)}`, where: t.project, usd: t.usd, at: t.at, chatId: null })),
      ]
        .sort((a, b) => b.at - a.at)
        .slice(0, 5);

  return (
    <div className="sq">
      <div className="sq-tabs" role="group" aria-label="Friends">
        {all.map((p) => tab(p.key, p.name, p.color, p.online === false))}
        {people.length > 1 && tab("everyone", "Everyone", EVERYONE, false)}
      </div>

      {!everyone && (
        <section className="card sq-block" style={person.color}>
          <header>
            <button type="button" className="sq-name" onClick={() => onOpen(person.key)}>
              {person.gives.length ? `You can use ${person.name}'s` : person.name}
            </button>
            {person.online === false && <span>Offline</span>}
          </header>
          {person.gives.length ? (
            <div className="sq-amounts">
              {person.gives.map((b) => (
                <Amount key={b.id} tool={short(b.tool)} room={theirRoom(b, person, now)} />
              ))}
            </div>
          ) : (
            <p className="sq-empty">Isn't sharing with you</p>
          )}
          {next.length > 0 && (
            <button type="button" className="sq-when sq-squad" onClick={onOpenSquad}>
              Picking “Squad” in T3 Code uses {person.name}'s {next.join(" and ")}.
            </button>
          )}
        </section>
      )}

      <section className="sq-block sq-yours" style={YOURS}>
        <header>
          <h3>
            {everyone ? (
              <button type="button" onClick={onOpenEveryone}>
                Everyone can use yours
              </button>
            ) : (
              `${person.name} can use yours`
            )}
          </h3>
          {(everyone || person.peerId) && (
            <button type="button" className="btn" onClick={() => onShare(everyone ? null : person)}>
              Share
            </button>
          )}
        </header>
        {(everyone ? together : person.gets).length ? (
          <div className="sq-amounts">
            {(everyone ? together : person.gets).map((f) => (
              <Amount key={f.id} tool={short(f.tool)} room={yourRoom(f, data, now)} />
            ))}
          </div>
        ) : (
          <p className="sq-empty muted">Nothing shared yet</p>
        )}
      </section>

      {lately.length > 0 && (
        <>
          <h3 className="sq-title">Lately</h3>
          <div className="sq-lately">
            {lately.map((one) => (
              <button key={one.key} type="button" disabled={!one.chatId} style={one.mine ? person.color : YOURS} onClick={() => setWatching(one.chatId)}>
                <i />
                <span className="truncate">{one.title}</span>
                <span className="muted truncate">{one.where}</span>
                <b>{one.usd === null ? "" : usd(one.usd)}</b>
                <span className="muted">{agoText(now - one.at)}</span>
              </button>
            ))}
          </div>
        </>
      )}
      {watching && <ChatsSheet data={data} now={now} start={{ chatId: watching }} onClose={() => setWatching(null)} />}
    </div>
  );
}
