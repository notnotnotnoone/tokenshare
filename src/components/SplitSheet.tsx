import type { CSSProperties } from "react";
import { ChevronRight } from "lucide-react";
import { agoText } from "../activity/dates";
import { Failed, Head, Loading } from "../activity/Frame";
import { usePolled } from "../activity/poll";
import { splitBars } from "../activity/split";
import { api } from "../lib/api";
import { isFriend, namesOf, pointsText, whoColor, type ActivityFilter } from "../lib/history";
import { countdown, planWindow, plural, STALE_QUOTA_MS, usd, windowName } from "../lib/model";
import type { DashboardSnapshot, LimitSplit, PlanWindow, SplitPart, Who } from "../types";
import { Avatar, Sheet } from "./ui";

const REFRESH_MS = 5000;
const WINDOWS: PlanWindow[] = ["session", "weekly"];

/** Where the 5-hour and weekly limits of one plan went, by person. */
export function SplitSheet({
  data,
  now,
  providerId,
  onTurns,
  onClose,
}: {
  data: DashboardSnapshot;
  now: number;
  providerId: string;
  /** Shows the turns behind one person's part. */
  onTurns: (filter: ActivityFilter) => void;
  onClose: () => void;
}) {
  const { value, error, retry } = usePolled(providerId, () => api.split(providerId), REFRESH_MS);
  const tool = data.localProviders.find((one) => one.id === providerId)?.displayName ?? providerId;
  const quota = data.providerQuotas[providerId];

  return (
    <Sheet title="Where did my limit go?" onClose={onClose}>
      <div className="look-back split-limits">
        <Head title="Where did my limit go?" note={`${tool}, since each limit last reset`} onClose={onClose} />
        <div className="back-scroll">
          {error && <Failed error={error} onRetry={retry} />}
          {!value ? (
            !error && <Loading rows={7} />
          ) : !quota && !value.length ? (
            <p className="back-empty">TokenShare can't read the limits of this plan, so it can't say where they went.</p>
          ) : (
            WINDOWS.map((window) => {
              const split = value.find((one) => one.window === window);
              return (
                <section key={window} aria-label={windowName(window)}>
                  <div className="limit-head">
                    <h3>{window === "session" ? "5-hour limit" : "Weekly limit"}</h3>
                    {split && <span className="fig">{pointsText(split.used)} used</span>}
                  </div>
                  {split ? (
                    <Limit split={split} now={now} onTurns={(who) => onTurns({ who, providerId, from: split.from, to: null })} />
                  ) : (
                    <p className="muted">
                      {planWindow(quota, window)
                        ? "This limit has reset since the last reading. The next reading shows what has been used since."
                        : `TokenShare can't read a ${windowName(window)} for this plan.`}
                    </p>
                  )}
                </section>
              );
            })
          )}
        </div>
        <p className="back-foot muted">Costs are at API prices.</p>
      </div>
    </Sheet>
  );
}

function Limit({ split, now, onTurns }: { split: LimitSplit; now: number; onTurns: (who: Who) => void }) {
  const names = namesOf(split.parts);
  const parts = split.parts.map((part) => ({ ...part, name: names.get(part.who) ?? part.name, color: whoColor(part) }));
  const colors = new Map(parts.map((part) => [part.who, part.color]));
  const old = now - split.readAt > STALE_QUOTA_MS;
  return (
    <>
      <p className="muted">
        {split.resetsAt !== null && `Resets in ${countdown(split.resetsAt - now)}. `}
        Read {agoText(now - split.readAt)}.{old && " This reading is old, so more may have been used."}
      </p>
      <div className="limit-bar" role="img" aria-label={`${pointsText(split.used)} used, ${pointsText(Math.max(0, 100 - split.used))} left. The list below says who used it.`}>
        {splitBars(split.parts).map((spans, i) => (
          <i key={i}>
            {spans.map(({ who, from, to }) => (
              <b
                key={who}
                className={who === "closed" ? "closed" : ""}
                style={{ ...colors.get(who), left: `${from}%`, width: `${to - from}%` } as CSSProperties}
              />
            ))}
          </i>
        ))}
      </div>
      {split.used <= 0 && <p className="back-note">Nothing used since it reset.</p>}
      <ul className="limit-rows">
        {parts.map((part) => (
          <li key={part.who}>
            {isFriend(part.who) ? (
              <button type="button" onClick={() => onTurns(part.who)} title={`Show ${part.name}'s turns`}>
                <Part part={part} />
                <ChevronRight size={16} className="muted flex-none" aria-hidden="true" />
              </button>
            ) : (
              <div>
                <Part part={part} />
                <span className="limit-gap" />
              </div>
            )}
          </li>
        ))}
        <li>
          <div>
            <span className="limit-empty" aria-hidden="true" />
            <span className="grow">Left</span>
            <span className="fig limit-share">{pointsText(Math.max(0, 100 - split.used))}</span>
            <span className="limit-cost" />
            <span className="limit-gap" />
          </div>
        </li>
      </ul>
    </>
  );
}

function Part({ part }: { part: SplitPart & { color: CSSProperties } }) {
  const { who, name, points, turns, usd: cost, color } = part;
  return (
    <>
      <Avatar name={name} color={color} />
      <span className="grow">
        <span className="limit-name" title={name}>
          {who === "you" ? "You, an estimate" : name}
        </span>
        {who === "you" && <span className="muted">The total minus your friends.</span>}
        {who === "closed" && <span className="muted">Used while TokenShare was closed or before it kept a record, so nobody can tell who.</span>}
        {isFriend(who) && <span className="muted">{plural(turns, "turn")}</span>}
      </span>
      <span className="fig limit-share">{pointsText(points)}</span>
      <span className="fig limit-cost">{isFriend(who) ? usd(cost) : ""}</span>
    </>
  );
}
