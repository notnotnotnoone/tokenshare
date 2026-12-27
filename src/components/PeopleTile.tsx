import { useLayoutEffect, useRef, useState } from "react";
import { Shuffle, Users } from "lucide-react";
import { chatsMean } from "../lib/chats";
import { friendColor, joinNames, percentText, windowName, type Borrowed, type Friend } from "../lib/model";
import { forEveryone, nextUp, offerText, outsiders, peopleIn, squadKind, squadTitle, waitingText, type Person } from "../lib/people";
import type { DashboardSnapshot, Offer, PlanLeft, Squad, SquadChoice } from "../types";
import { Avatar, Menu } from "./ui";

const TICKS = 12;

export interface PeopleActions {
  onPick: (squadId: string) => void;
  /** Someone's peer id, or null for everyone in the squad. */
  onShare: (squad: Squad, to: { peerId: string; name: string } | null) => void;
  onOpen: (key: string) => void;
  onOpenSquad: () => void;
  onAnswer: (offer: Offer, accept: boolean, shareChats: boolean | null) => Promise<void>;
  onInvite: (squad: Squad | null) => void;
  onOneTime: () => void;
  onLeave: (squad: Squad) => void;
  onEnterCode: () => void;
}

export const everyoneKey = (squad: Squad) => `everyone:${squad.id}`;

export function PeopleTile({
  data,
  squad,
  friends,
  borrowed,
  onPick,
  onShare,
  onOpen,
  onOpenSquad,
  onAnswer,
  onInvite,
  onOneTime,
  onLeave,
  onEnterCode,
}: PeopleActions & { data: DashboardSnapshot; squad: Squad | undefined; friends: Friend[]; borrowed: Borrowed[] }) {
  const people = squad ? peopleIn(data, squad, friends, borrowed) : [];
  const together = squad ? forEveryone(squad, friends) : [];
  const rest = outsiders(data, friends, borrowed);
  const title = squad ? squadTitle(squad, data.nodeId) : "";

  const listRef = useRef<HTMLDivElement>(null);
  const [overflows, setOverflows] = useState(false);
  const count = people.length + rest.length + data.offers.length + friends.length + borrowed.length;
  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return setOverflows(false);
    const check = () => setOverflows(el.scrollHeight > el.clientHeight + 2);
    check();
    const observer = new ResizeObserver(check);
    observer.observe(el);
    return () => observer.disconnect();
  }, [count]);

  return (
    <section className="tile people" style={{ gridArea: "people" }}>
      <div className="head">
        {squad && data.squads.length > 1 ? (
          <select className="pick" aria-label="Who to look at" value={squad.id} onChange={(event) => onPick(event.target.value)}>
            {data.squads.map((s) => (
              <option key={s.id} value={s.id}>
                {squadTitle(s, data.nodeId)}
              </option>
            ))}
          </select>
        ) : (
          <h2>{squad ? title : "Your people"}</h2>
        )}
        {squad && <span className="muted mr-auto flex-none">{squadKind(squad)}</span>}
        <Menu label="More">
          {squad && (
            <button type="button" onClick={() => onInvite(squad)}>
              Invite someone
            </button>
          )}
          <button type="button" onClick={onOneTime}>
            Make a one-time code
          </button>
          {squad && (
            <>
              <button type="button" onClick={() => onInvite(null)}>
                Start another duo or squad
              </button>
              <button type="button" onClick={() => onLeave(squad)}>
                Leave {title}
              </button>
            </>
          )}
        </Menu>
      </div>

      <div ref={listRef} className={`people-list ${overflows ? "has-more" : ""}`}>
        {data.offers.map((offer) => (
          <OfferCard key={offer.id} offer={offer} days={data.keepChatsDays} onAnswer={onAnswer} />
        ))}

        {!people.length && data.squadChoices.length > 0 && (
          <ul>
            <SquadRow choices={data.squadChoices} onOpen={onOpenSquad} />
          </ul>
        )}

        {!squad ? (
          <div className="people-none">
            <p className="pitch">Invite a friend once. After that, share your plan with them in a couple of clicks.</p>
            <p className="muted">No codes to send back and forth. You decide how much and for how long, every time.</p>
            <div className="flex gap-2">
              <button type="button" className="btn solid" onClick={() => onInvite(null)}>
                Invite a friend
              </button>
              <button type="button" className="btn" onClick={onEnterCode}>
                I have an invite
              </button>
            </div>
          </div>
        ) : !people.length ? (
          <div className="people-none">
            <p className="pitch">Nobody has joined yet.</p>
            <p className="muted">Send a friend the invite. They show up here as soon as they paste it into TokenShare.</p>
            <div className="flex gap-2">
              <button type="button" className="btn solid" onClick={() => onInvite(squad)}>
                Get the invite
              </button>
            </div>
          </div>
        ) : (
          <ul>
            {data.squadChoices.length > 0 && <SquadRow choices={data.squadChoices} onOpen={onOpenSquad} />}
            {people.map((person) => (
              <PersonRow
                key={person.key}
                person={person}
                onOpen={onOpen}
                onShare={() => onShare(squad, { peerId: person.peerId!, name: person.name })}
              />
            ))}
            {(people.length > 1 || together.length > 0) && (
              <li style={friendColor("Everyone")}>
                <span className="avatar" aria-hidden="true">
                  <Users size={15} />
                </span>
                <div className="who-name">
                  <button type="button" className="cover" onClick={() => onOpen(everyoneKey(squad))}>
                    Everyone
                  </button>
                </div>
                {people.length > 1 && (
                  <button type="button" className="btn" aria-label="Share with everyone" onClick={() => onShare(squad, null)}>
                    Share
                  </button>
                )}
                <Lanes gives={[]} gets={together} none="One amount for all of them, first come, first served" />
              </li>
            )}
          </ul>
        )}

        {rest.length > 0 && (
          <>
            <h3>Not in a squad</h3>
            <ul>
              {rest.map((person) => (
                <PersonRow key={person.key} person={person} onOpen={onOpen} />
              ))}
            </ul>
          </>
        )}
      </div>
    </section>
  );
}

function OfferCard({ offer, days, onAnswer }: { offer: Offer; days: number; onAnswer: PeopleActions["onAnswer"] }) {
  const [busy, setBusy] = useState(false);
  // Until it is clicked here, it follows what was last chosen for them, which can change while this is on screen.
  const [picked, setPicked] = useState<boolean | null>(null);
  const shareChats = picked ?? offer.shareChats ?? true;
  const answer = async (accept: boolean) => {
    setBusy(true);
    await onAnswer(offer, accept, accept ? shareChats : null);
    setBusy(false);
  };
  return (
    <div className="offer" style={friendColor(offer.lenderName)} role="group" aria-label={`From ${offer.lenderName}`}>
      <div>
        <strong>
          {offer.lenderName} wants to share {joinNames(offer.tools)}
        </strong>
        <p>{offerText(offer)}</p>
        <p className="text-[12px]">They see your project's name, when you use it and what it costs.</p>
      </div>
      <div className="flex gap-2">
        <button type="button" className="btn" disabled={busy} onClick={() => void answer(false)}>
          No thanks
        </button>
        <button type="button" className="btn solid" disabled={busy} onClick={() => void answer(true)}>
          Accept
        </button>
      </div>
      <label className="check">
        <input type="checkbox" checked={shareChats} disabled={busy} onChange={(event) => setPicked(event.target.checked)} />
        <span>
          <b>Share my chats with {offer.lenderName}.</b> {chatsMean(offer.lenderName, days)}
        </span>
      </label>
    </div>
  );
}

/** T3 Code's "Squad" entries, and who the next chat from each goes to. */
function SquadRow({ choices, onOpen }: { choices: SquadChoice[]; onOpen: () => void }) {
  return (
    <li>
      <span className="avatar plain" aria-hidden="true">
        <Shuffle size={14} />
      </span>
      <div className="who-name">
        <button type="button" className="cover" onClick={onOpen}>
          Squad
        </button>
        <span className="muted">Whoever has the most left</span>
      </div>
      <div className="lanes">
        {choices.map((choice) => {
          const next = nextUp(choice);
          return (
            <div key={choice.id} className="lane">
              <span className="muted">Next</span>
              <span className="truncate" title={choice.tool}>
                {choice.tool}
              </span>
              <span className="lane-note muted">
                {!choice.inT3 ? (
                  "Not in T3 Code"
                ) : next ? (
                  <>
                    goes to{" "}
                    <b className="who-tag" style={friendColor(next.name)}>
                      {next.name}
                    </b>
                  </>
                ) : (
                  "Nobody can take one"
                )}
              </span>
            </div>
          );
        })}
      </div>
    </li>
  );
}

function PersonRow({ person, onOpen, onShare }: { person: Person; onOpen: (key: string) => void; onShare?: () => void }) {
  return (
    <li style={person.color}>
      <Avatar name={person.name} color={person.color} />
      <div className="who-name">
        <button type="button" className="cover" onClick={() => onOpen(person.key)}>
          {person.name}
        </button>
        {person.online === false && <span className="muted">Offline</span>}
      </div>
      {onShare && (
        <button type="button" className="btn" aria-label={`Share with ${person.name}`} onClick={onShare}>
          Share
        </button>
      )}
      <Lanes plans={person.plans} gives={person.gives} gets={person.gets} none="Nothing shared yet" />
    </li>
  );
}

/** What they have left themselves, then what goes each way, one line per tool. */
function Lanes({ plans = [], gives, gets, none }: { plans?: PlanLeft[]; gives: Borrowed[]; gets: Friend[]; none: string }) {
  if (!plans.length && !gives.length && !gets.length) return <p className="lanes muted">{none}</p>;
  return (
    <div className="lanes">
      {plans.map(({ tool, windows }) => (
        <div key={tool} className="lane">
          <span className="muted">Has left</span>
          <span className="truncate" title={tool}>
            {tool}
          </span>
          <span className="lane-plan">
            {windows.map(({ window, left }) => (
              <span key={window} title={`${percentText(left)} of their ${windowName(window)} left`}>
                <span className="muted">{window === "session" ? "5-hour" : "Weekly"}</span> {percentText(left)}
              </span>
            ))}
          </span>
        </div>
      ))}
      {gives.map((b) => (
        <Lane
          key={b.id}
          label="You get"
          tool={b.tool}
          left={b.left}
          busy={b.status === "You're on it now"}
          note={b.ready ? (b.source.t3Configured ? null : "Not in T3 Code") : b.source.quota.online || b.source.quota.paused ? b.status : null}
        />
      ))}
      {gets.map((f) => (
        <Lane
          key={f.id}
          label="They get"
          tool={f.tool}
          left={leftOf(f)}
          busy={!!f.session}
          note={waitingText(f) ?? (f.stopped ? f.status : f.limit.kind === "open" ? "No cap" : null)}
        />
      ))}
    </div>
  );
}

const leftOf = ({ limit }: Friend) => (limit.kind === "open" ? null : (limit.left / limit.cap) * 100);

function Lane({ label, tool, left, busy, note }: { label: string; tool: string; left: number | null; busy: boolean; note: string | null }) {
  return (
    <div className="lane">
      <span className="muted">{label}</span>
      <span className="truncate" title={tool}>
        {tool}
        {busy && <span className="now-tag">In use</span>}
      </span>
      {note ? (
        <span className="lane-note muted" title={note}>
          {note}
        </span>
      ) : (
        <>
          <span className="ticks" aria-hidden="true">
            {Array.from({ length: TICKS }, (_, i) => (
              <i key={i} className={left !== null && (i / TICKS) * 100 < left ? "lit" : ""} />
            ))}
          </span>
          <span className="fig">{left === null ? "?" : `${percentText(left)} left`}</span>
        </>
      )}
    </div>
  );
}
