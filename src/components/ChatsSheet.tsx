import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowDown } from "lucide-react";
import { dayLabel } from "../activity/dates";
import { Failed, Head, Loading } from "../activity/Frame";
import { usePolled, useTicking } from "../activity/poll";
import { Transcript } from "../chats/Transcript";
import { useChat } from "../chats/useChat";
import { api } from "../lib/api";
import { tookText, whoColor } from "../lib/history";
import { plural, usd } from "../lib/model";
import type { ChatSummary, DashboardSnapshot, RunningTurn } from "../types";
import { StopTurn } from "./StopTurn";
import { Avatar, Problem, Sheet } from "./ui";

const LIST_MS = 2000;

/** Which chat, or which running turn. */
export type PickedChat = { chatId: string } | { turnId: string } | null;

/** Friends' chats on this computer. Only for looking at, and for stopping one. */
export function ChatsSheet({ data, now, start, onClose }: { data: DashboardSnapshot; now: number; start: PickedChat; onClose: () => void }) {
  const list = usePolled("chats", api.chats, LIST_MS);
  const [picked, setPicked] = useState<PickedChat>(start);
  // A notification can ask for another one while this is open.
  useEffect(() => setPicked(start), [start]);
  const [problem, setProblem] = useState("");
  const chats = list.value ?? [];
  // From people who don't share theirs, so there is only what it costs.
  const hidden = data.runningTurns.filter((turn) => !turn.chatId);
  const clock = useTicking(hidden.length > 0 || chats.some((chat) => chat.running), now);

  const pickedTurn = picked && "turnId" in picked ? picked.turnId : null;
  const pickedChat = picked && "chatId" in picked ? picked.chatId : (chats.find((one) => one.running?.turnId === pickedTurn)?.id ?? null);
  const turn = hidden.find((one) => one.id === pickedTurn);
  const chat = turn ? undefined : (chats.find((one) => one.id === pickedChat) ?? chats.find((one) => one.running) ?? (hidden.length ? undefined : chats[0]));
  const alone = turn ?? (chat ? undefined : hidden[0]);

  // Stays on this one when its turn ends, instead of going to whatever runs next.
  const shownId = chat?.id;
  useEffect(() => {
    if (shownId) setPicked({ chatId: shownId });
  }, [shownId]);

  const running = chats.filter((one) => one.running);
  const groups: { label: string; chats: ChatSummary[] }[] = [];
  for (const one of chats.filter((each) => !each.running)) {
    const label = dayLabel(one.updatedAt, now);
    if (groups.at(-1)?.label === label) groups.at(-1)!.chats.push(one);
    else groups.push({ label, chats: [one] });
  }

  let body;
  if (!list.value) {
    body = <div className="back-scroll">{list.error ? <Failed error={list.error} onRetry={list.retry} /> : <Loading rows={5} />}</div>;
  } else if (!chats.length && !hidden.length) {
    body = (
      <div className="back-scroll chats-none">
        <p>No chats yet</p>
        <p className="muted">When a friend uses your plan, you can follow it here and stop it. They need TokenShare 0.6.0 or newer, and can choose not to share their chats.</p>
      </div>
    );
  } else {
    body = (
      <div className="chats-both">
        <nav className="chats-list" aria-label="Chats">
          {(running.length > 0 || hidden.length > 0) && (
            <section>
              <h3>Running now</h3>
              <ul>
                {running.map((one) => (
                  <ChatRow key={one.id} chat={one} now={clock} on={one === chat} onPick={() => setPicked({ chatId: one.id })} />
                ))}
                {hidden.map((one) => (
                  <Row key={one.id} live color={whoColor(one)} name={one.name} title="Chat not shared" project={one.project} on={one === alone} onPick={() => setPicked({ turnId: one.id })}>
                    {usd(one.usd)} · {tookText(clock - one.at)}
                  </Row>
                ))}
              </ul>
            </section>
          )}
          {groups.map((group) => (
            <section key={group.label}>
              <h3>{group.label}</h3>
              <ul>
                {group.chats.map((one) => (
                  <ChatRow key={one.id} chat={one} now={clock} on={one === chat} onPick={() => setPicked({ chatId: one.id })} />
                ))}
              </ul>
            </section>
          ))}
        </nav>
        {alone && <Hidden turn={alone} now={clock} onError={setProblem} />}
        {chat && <OneChat key={chat.id} chat={chat} turn={data.runningTurns.find((one) => one.id === chat.running?.turnId)} now={clock} onError={setProblem} />}
      </div>
    );
  }

  return (
    <Sheet title="Friends' chats" onClose={onClose}>
      <div className="look-back chats">
        <Head title="Friends' chats" onClose={onClose} />
        {body}
        <div className="chats-problem">
          <Problem>{problem}</Problem>
        </div>
        <p className="back-foot muted">Kept on this computer for {data.keepChatsDays} days. If a friend stops sharing, theirs are deleted. Costs are at API prices.</p>
      </div>
    </Sheet>
  );
}

interface RowProps {
  live: boolean;
  color: ReturnType<typeof whoColor>;
  name: string;
  title: string;
  project: string | null;
  on: boolean;
  onPick: () => void;
  children: React.ReactNode;
}

function Row({ live, color, name, title, project, on, onPick, children }: RowProps) {
  return (
    <li>
      <button type="button" aria-current={on || undefined} className={live ? "live-chat" : ""} style={color} onClick={onPick}>
        <Avatar name={name} color={color} />
        <span className="chats-row">
          <b title={title}>{title}</b>
          <span>{[name, project].filter(Boolean).join(" · ")}</span>
          <span className="fig">{children}</span>
        </span>
      </button>
    </li>
  );
}

const ChatRow = ({ chat, now, on, onPick }: { chat: ChatSummary; now: number; on: boolean; onPick: () => void }) => (
  <Row live={!!chat.running} color={whoColor(chat)} name={chat.name} title={chat.title} project={chat.project} on={on} onPick={onPick}>
    {usd(chat.usd)}
    {chat.running && ` · ${tookText(now - chat.running.at)}`}
  </Row>
);

function Hidden({ turn, now, onError }: { turn: RunningTurn; now: number; onError: (message: string) => void }) {
  return (
    <section className="chat" style={whoColor(turn)}>
      <header className="chat-head">
        <div>
          <h3>{turn.name} doesn't share this chat</h3>
          <p className="muted">{[turn.project, turn.tool].filter(Boolean).join(" · ")}</p>
        </div>
        <StopTurn turnId={turn.id} stopping={turn.stopping} onError={onError} />
      </header>
      <div className="chat-hidden">
        <p className="num">{usd(turn.usd)}</p>
        <p>so far, in {tookText(now - turn.at)}</p>
        <p className="muted">You can still see what it costs and stop it. {turn.name} can share chats from their own TokenShare, version 0.6.0 or newer.</p>
      </div>
    </section>
  );
}

function OneChat({ chat, turn, now, onError }: { chat: ChatSummary; turn: RunningTurn | undefined; now: number; onError: (message: string) => void }) {
  const { value, error, retry } = useChat(chat.id);
  const about = value?.chat ?? chat;
  const scroller = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  /** Keeps up with what is new, until someone scrolls up to read. */
  const following = useRef(true);
  const [behind, setBehind] = useState(false);

  useLayoutEffect(() => {
    const [box, content] = [scroller.current, inner.current];
    if (!box || !content) return;
    // Pictures and opened steps change the height too.
    const observer = new ResizeObserver(() => {
      if (following.current) box.scrollTop = box.scrollHeight;
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, []);

  const { running } = about;
  const stopping = !!turn?.stopping;
  return (
    <section className="chat" style={whoColor(chat)} aria-label={about.title}>
      <header className="chat-head">
        <div>
          <h3 title={about.title}>{about.title}</h3>
          <p className="muted">{[about.name, about.project, about.model ?? about.tool, plural(about.turns, "turn")].filter(Boolean).join(" · ")}</p>
        </div>
        <p className="fig">{usd(about.usd)}</p>
        {running && <StopTurn turnId={running.turnId} stopping={stopping} onError={onError} />}
      </header>
      {running && !!turn?.warnings.length && <p className="chat-warning">{turn.warnings.map((one) => one.text).join(" ")}</p>}
      <div
        className="chat-scroll"
        ref={scroller}
        tabIndex={0}
        aria-label="The chat"
        onScroll={({ currentTarget: box }) => {
          following.current = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
          setBehind(!following.current);
        }}
      >
        <div ref={inner}>
          {error && <Failed error={value ? `${error} Showing what was loaded before.` : error} onRetry={retry} />}
          {!value && !error && <Loading rows={4} />}
          <Transcript items={value?.items ?? []} chatId={chat.id} name={about.name} now={now} live={!!running} />
        </div>
      </div>
      <div className="chat-end">
        {behind && (
          <button type="button" className="btn solid chat-latest" onClick={() => scroller.current?.scrollTo({ top: scroller.current.scrollHeight })}>
            <ArrowDown size={14} aria-hidden="true" />
            Latest
          </button>
        )}
        {running && (
          <p className="chat-now">
            <b>{stopping ? "Stopping" : running.now}</b>
            <span className="fig">
              {usd(running.usd)} · {tookText(now - running.at)}
            </span>
          </p>
        )}
      </div>
    </section>
  );
}
