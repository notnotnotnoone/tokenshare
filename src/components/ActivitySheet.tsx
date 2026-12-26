import { useRef, useState } from "react";
import { BlockedList } from "../activity/BlockedList";
import { FilterBar } from "../activity/FilterBar";
import { Failed, Head, Loading } from "../activity/Frame";
import { OwnTurns } from "../activity/OwnTurns";
import { usePolled, useTicking } from "../activity/poll";
import { TurnList } from "../activity/TurnList";
import { addPage, mergeNewest, startFilters, toQuery, type Filters } from "../activity/turns";
import { Wasted } from "../activity/Wasted";
import { api, explain } from "../lib/api";
import { namesOf, type ActivityFilter } from "../lib/history";
import { plural } from "../lib/model";
import type { DashboardSnapshot, TurnPage } from "../types";
import { Options, Sheet } from "./ui";

const REFRESH_MS = 5000;
const BLOCKED_MS = 10_000;

const merge = (old: TurnPage, next: TurnPage): TurnPage => ({ ...next, turns: mergeNewest(old.turns, next.turns) });

/** Every turn friends ran here, what was wasted, and what was blocked. */
export function ActivitySheet({ data, now, filter, yours, onClose }: { data: DashboardSnapshot; now: number; filter: ActivityFilter; /** Start with your own turns. */ yours?: boolean; onClose: () => void }) {
  const [tab, setTab] = useState<"turns" | "yours" | "blocked">(yours ? "yours" : "turns");
  const [filters, setFilters] = useState<Filters>(() => startFilters(filter));
  const query = toQuery(filters, now);
  const key = JSON.stringify(query);
  const page = usePolled(key, () => api.turns(query), REFRESH_MS, merge);
  const blocked = usePolled("blocked", api.blocked, BLOCKED_MS);
  const [more, setMore] = useState<{ key: string; busy: boolean; error: string }>({ key: "", busy: false, error: "" });
  const scroller = useRef<HTMLDivElement>(null);

  const turns = page.value?.turns ?? [];
  const clock = useTicking(turns.some((turn) => turn.end === "running"), now);
  const names = namesOf(page.value?.people ?? []);
  const showTool = new Set(turns.map((turn) => turn.tool)).size > 1;
  const total = page.value ? (filters.wasted ? page.value.wasted.turns : page.value.all.turns) : 0;
  const planName = data.localProviders.find((one) => one.id === filters.providerId)?.displayName ?? "One tool";
  const tries = blocked.value?.reduce((sum, one) => sum + one.count, 0) ?? 0;
  const moreNow = more.key === key ? more : { busy: false, error: "" };
  const narrowed = filters.who !== null || filters.providerId !== null || filters.when.kind !== "all" || filters.wasted;

  const change = (next: Filters) => {
    setFilters(next);
    scroller.current?.scrollTo({ top: 0 });
  };

  async function showMore() {
    setMore({ key, busy: true, error: "" });
    try {
      const next = await api.turns(toQuery(filters, now, turns.length));
      page.update(key, (old) => ({ ...next, turns: addPage(old.turns, next.turns) }));
      setMore({ key, busy: false, error: "" });
    } catch (error) {
      setMore({ key, busy: false, error: explain(error) });
    }
  }

  return (
    <Sheet title="Activity" onClose={onClose}>
      <div className="look-back activity">
        <Head title="Activity" onClose={onClose}>
          <Options
            className="seg"
            label="What to show"
            value={tab}
            onChange={setTab}
            options={[
              { value: "turns", label: "Friends" },
              { value: "yours", label: "Yours" },
              { value: "blocked", label: tries ? `Blocked (${tries.toLocaleString("en-US")})` : "Blocked" },
            ]}
          />
        </Head>
        {tab === "turns" && <FilterBar filters={filters} names={names} planName={planName} now={now} onChange={change} />}
        <div className="back-scroll" ref={scroller} tabIndex={-1}>
          {tab === "yours" ? (
            <OwnTurns grantId={null} now={clock} />
          ) : tab === "blocked" ? (
            <>
              {blocked.error && <Failed error={blocked.error} onRetry={blocked.retry} />}
              {blocked.value ? <BlockedList tries={blocked.value} now={clock} /> : !blocked.error && <Loading rows={4} />}
            </>
          ) : (
            <>
              {page.error && <Failed error={page.value ? `${page.error} Showing what was loaded before.` : page.error} onRetry={page.retry} />}
              {page.value ? (
                <div className={page.stale ? "back-stale" : ""} aria-busy={page.stale && !page.error}>
                  <Wasted all={page.value.all} wasted={page.value.wasted} only={filters.wasted} onOnly={(wasted) => change({ ...filters, wasted })} />
                  <TurnList turns={turns} names={names} showTool={showTool} now={clock} />
                  {!turns.length && (
                    <p className="back-empty">
                      {!narrowed ? "No turns yet. When a friend uses your plan, each turn shows here." : filters.wasted && page.value.all.turns ? "No failed or stopped turns here." : "No turns match these filters."}
                    </p>
                  )}
                  {turns.length > 0 && turns.length < total && (
                    <div className="back-more">
                      <span className="muted" aria-live="polite">
                        Showing {turns.length.toLocaleString("en-US")} of {plural(total, "turn")}
                      </span>
                      <button type="button" className="btn" disabled={moreNow.busy || page.stale} onClick={() => void showMore()}>
                        {moreNow.busy ? "Loading..." : "Show more"}
                      </button>
                      {moreNow.error && <Failed error={moreNow.error} onRetry={() => void showMore()} />}
                    </div>
                  )}
                </div>
              ) : (
                !page.error && <Loading rows={6} />
              )}
            </>
          )}
        </div>
        <p className="back-foot muted">{tab === "yours" ? "What you used of friends' plans. Kept on this computer." : "Messages and steps aren't here, only in Friends' chats."} Costs are at API prices.</p>
      </div>
    </Sheet>
  );
}
