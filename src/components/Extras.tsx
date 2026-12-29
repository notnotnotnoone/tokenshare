import { useEffect, useRef, useState } from "react";
import { ChevronRight } from "lucide-react";
import { api, explain } from "../lib/api";
import { plural } from "../lib/model";
import type { Extra } from "../types";
import { Options } from "./ui";

/** Which of your skills and connectors a friend's or a group's Claude may use. Saves as you tick. */
export function Extras({
  who,
  chosenBy,
  extras,
  group,
  onSaved,
  onError,
}: {
  /** "Sam", or "everyone". */
  who: string;
  /** The key this choice is saved under. */
  chosenBy: string;
  extras: Record<string, string[]>;
  /** The group they get your choice from unless they have their own. */
  group?: { key: string; name: string } | null;
  onSaved: () => Promise<unknown>;
  onError: (message: string) => void;
}) {
  const [all, setAll] = useState<Extra[] | null>(null);
  const [own, setOwn] = useState<string[] | null>(extras[chosenBy] ?? null);
  const [open, setOpen] = useState(false);
  const saving = useRef(Promise.resolve());
  const saveSeq = useRef(0);
  const lastSaved = useRef<string[] | null>(extras[chosenBy] ?? null);

  useEffect(() => {
    let gone = false;
    api.extras().then(
      (found) => !gone && setAll(found),
      (error: unknown) => !gone && onError(explain(error)),
    );
    return () => {
      gone = true;
    };
  }, []);

  if (!all) return null;
  const inherited = (group && extras[group.key]) || all.filter((one) => one.recommended).map((one) => one.id);
  const ids = own ?? inherited;
  const on = all.filter((one) => ids.includes(one.id));

  function save(next: string[] | null) {
    const seq = ++saveSeq.current;
    setOwn(next);
    // One at a time, so quick ticks are saved in the order they were made.
    saving.current = saving.current
      .then(() => api.setExtras(chosenBy, next))
      .then(async () => {
        lastSaved.current = next;
        await onSaved();
      })
      .catch((error: unknown) => {
        if (saveSeq.current === seq) setOwn(lastSaved.current);
        onError(explain(error));
      });
  }

  const skills = on.filter((one) => one.kind === "skill").length;
  const connectors = on.filter((one) => one.kind === "connector").map((one) => one.name);
  const summary = [skills ? plural(skills, "skill") : "", ...connectors].filter(Boolean).join(" and ") || "None";

  return (
    <>
      <h3>Your skills and connectors</h3>
      {!all.length ? (
        <p className="muted">You have no Claude skills to share yet. They'd show up here.</p>
      ) : (
        <>
          <button type="button" className="more mt-0!" aria-expanded={open} onClick={() => setOpen(!open)}>
            <ChevronRight size={15} aria-hidden="true" />
            {summary}{" "}
            <span className="muted font-normal">{own ? "" : group && extras[group.key] ? `Same as ${group.name}` : "Recommended"}</span>
          </button>
          {open && (
            <div className="mt-2">
              <Options
                label={`What ${who} can use`}
                value={own ? "own" : "same"}
                options={[
                  { value: "same", label: group ? `Same as ${group.name}` : "Recommended" },
                  { value: "own", label: group ? `Choose for ${who}` : "Choose" },
                ]}
                onChange={(value) => save(value === "own" ? (own ?? on.map((one) => one.id)) : null)}
              />
              <div className="rows checks mt-2">
                {all.map((one) => (
                  <label key={one.id}>
                    <input
                      type="checkbox"
                      checked={ids.includes(one.id)}
                      onChange={(event) => save(event.target.checked ? Array.from(new Set([...ids, one.id])) : ids.filter((id) => id !== one.id))}
                    />
                    <span className="grow">
                      <span className="block" style={{ fontWeight: 550 }}>
                        {one.name}
                      </span>
                      {one.description && <span className="muted block text-[13px]">{one.description}</span>}
                    </span>
                  </label>
                ))}
              </div>
              <p className="muted mt-2 text-[13px]">
                Only for Claude, from the next thread they open. Each one uses a little of your plan. Gmail, Drive and other connectors signed in as you
                are never shared.
              </p>
            </div>
          )}
        </>
      )}
    </>
  );
}
