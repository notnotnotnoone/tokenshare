import { countdown, friendColor } from "../lib/model";
import { canTake, nextUp } from "../lib/people";
import type { SquadChoice } from "../types";
import { Avatar, Sheet } from "./ui";

/** Who a new chat from each of T3 Code's "Squad" entries would go to, and why it isn't someone else. */
export function SquadSheet({ choices, now, onClose }: { choices: SquadChoice[]; now: number; onClose: () => void }) {
  return (
    <Sheet title="Squad" onClose={onClose}>
      <h2>Squad</h2>
      <p>
        Pick {choices.map(({ name }) => `“${name}”`).join(" or ")} in T3 Code and each new chat goes to whoever is online with the most left for you. The chat stays with them until it ends.
      </p>
      <p className="muted mt-2">When nobody can take one, it stops and says so. It never uses your own plan.</p>
      {choices.map((choice) => (
        <section key={choice.id}>
          <h3>{choices.length > 1 ? `Next in line for ${choice.tool}` : "Next in line"}</h3>
          <ol className="line-up">
            {choice.people.map((person) => (
              <li key={person.peerId} className={canTake(person) ? "" : "out"}>
                <Avatar name={person.name} color={friendColor(person.name)} />
                <span className="truncate" style={{ fontWeight: 550 }}>
                  {person.name}
                </span>
                <span className="muted">{standingText(person, person === nextUp(choice), now)}</span>
              </li>
            ))}
          </ol>
          <p className="muted mt-2">
            {choice.last ? `${choice.last.name} got the last one, ${ago(now - Date.parse(choice.last.at))}.` : "No chats from it yet."}
            {!choice.inT3 && " It isn't in T3 Code yet."}
          </p>
        </section>
      ))}
      <div className="actions">
        <button type="button" className="btn" data-first onClick={onClose}>
          Done
        </button>
      </div>
    </Sheet>
  );
}

const ago = (ms: number) => (ms < 60_000 ? "just now" : `${countdown(ms)} ago`);

function standingText({ standing, resetsAt }: SquadChoice["people"][number], next: boolean, now: number): string {
  if (standing === "busy") return next ? "On one of your chats, gets the next too" : "On another chat of yours";
  if (standing === "offline") return "Offline";
  if (standing === "paused") return "Paused sharing";
  if (standing === "ready") return next ? "Gets the next chat" : "Can take one";
  const back = resetsAt ? Date.parse(resetsAt) - now : 0;
  return back > 0 ? `Nothing left for ${countdown(back)}` : "Nothing left for you";
}
