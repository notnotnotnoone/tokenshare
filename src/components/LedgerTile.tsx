import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { friendColor, signedUsd, usd, YOUR_COLOR } from "../lib/model";
import type { MemberScore } from "../types";
import { Avatar, Options } from "./ui";

type Sort = "netUsd" | "donatedUsd" | "consumedUsd";
const ROW = 35;
const CUE_MS = 1400;

export function LedgerTile({ members, nodeId }: { members: MemberScore[]; nodeId: string }) {
  const [sort, setSort] = useState<Sort>("netUsd");
  const order = [...members].sort((a, b) => b[sort] - a[sort] || a.displayName.localeCompare(b.displayName));
  const ids = order.map((m) => m.peerId);
  const climbed = useClimbers(ids);
  const rowRefs = useRef(new Map<string, HTMLLIElement>());
  const prevRanks = useRef(new Map<string, number>());
  const scrollRef = useRef<HTMLDivElement>(null);
  const [canScroll, setCanScroll] = useState(false);

  const nonZero = members
    .flatMap((m) => [m.donatedUsd, m.consumedUsd])
    .filter((v) => v > 0.004)
    .sort((a, b) => a - b);
  const top = Math.max(0.01, nonZero[nonZero.length - 1] ?? 0);
  const median = nonZero.length ? nonZero[Math.floor(nonZero.length / 2)] : 0;
  // Use square-root scaling when one outlier dwarfs the rest so normal rows stay legible.
  const useSqrt = median > 0 && top / median > 10;

  let nudge = "";
  if (members.length) {
    const minNet = Math.min(...members.map((m) => m.netUsd));
    if (minNet < -0.005) {
      const losers = members.filter((m) => m.netUsd <= minNet + 0.005);
      if (losers.length === 1) {
        nudge = losers[0].peerId === nodeId ? "Your round." : `${losers[0].displayName}, your round.`;
      } else if (losers.length === 2) {
        nudge = `${losers.map((m) => (m.peerId === nodeId ? "You" : m.displayName)).join(" & ")}, tied for last.`;
      } else {
        nudge = "Tied for last.";
      }
    }
  }

  const orderKey = ids.join("|");
  useLayoutEffect(() => {
    const prev = prevRanks.current;
    const next = new Map(ids.map((id, i) => [id, i]));
    if (prev.size > 0) {
      const moved: HTMLLIElement[] = [];
      for (const [id, rank] of next) {
        const before = prev.get(id);
        const el = rowRefs.current.get(id);
        if (el && before !== undefined && before !== rank) {
          el.style.transition = "none";
          el.style.transform = `translateY(${(before - rank) * ROW}px)`;
          moved.push(el);
        }
      }
      if (moved.length) {
        // Force layout before animating back to natural rank position.
        void moved[0].offsetHeight;
        for (const el of moved) {
          el.style.transition = "";
          el.style.transform = "";
        }
      }
    }
    prevRanks.current = next;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orderKey]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return setCanScroll(false);
    const check = () => setCanScroll(el.scrollHeight > el.clientHeight + 2);
    check();
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  }, [order.length]);

  const barStyle = (value: number): CSSProperties => {
    if (value <= 0.004) return { width: 0 };
    const ratio = useSqrt ? Math.sqrt(value / top) : value / top;
    return { width: `calc((100% - 58px) * ${Math.min(1, ratio)})` };
  };

  return (
    <section className="tile" style={{ gridArea: "ledger" }}>
      <div className="head">
        <h2>
          Squad ledger
          {nudge && <span className="muted ml-2 font-normal">{nudge}</span>}
        </h2>
        {members.length > 1 && (
          <Options
            className="seg -my-1 -mr-1"
            label="Sort the ledger by"
            value={sort}
            onChange={setSort}
            options={[
              { value: "netUsd", label: "Net" },
              { value: "donatedUsd", label: "Gave" },
              { value: "consumedUsd", label: "Took" },
            ]}
          />
        )}
      </div>
      {members.length ? (
        <>
          <div className="ledger-row ledger-cap" aria-hidden="true">
            <div className="versus">
              <div>Took</div>
              <div>Gave</div>
            </div>
          </div>
          <div ref={scrollRef} className={`ledger-scroll ${canScroll ? "can-scroll" : ""}`}>
            <ol className="ledger">
              {order.map((m, rank) => {
                const you = m.peerId === nodeId;
                const color = you ? YOUR_COLOR : friendColor(m.displayName);
                return (
                  <li
                    key={m.peerId}
                    ref={(node) => {
                      if (node) rowRefs.current.set(m.peerId, node);
                      else rowRefs.current.delete(m.peerId);
                    }}
                    className={`ledger-row ${climbed.has(m.peerId) ? "climbed" : ""}`}
                    style={color}
                  >
                    <span className="fig muted">{rank + 1}</span>
                    <Avatar name={m.displayName} color={color} />
                    <span className="truncate text-sm" style={{ fontWeight: 600 }}>
                      {you ? "You" : m.displayName}
                    </span>
                    <div className="versus">
                      <div>
                        <span>
                          <span className="sr-only">Took </span>
                          {usd(m.consumedUsd)}
                        </span>
                        <i className={m.consumedUsd <= 0.004 ? "zero" : ""} style={barStyle(m.consumedUsd)} />
                      </div>
                      <div>
                        <i className={m.donatedUsd <= 0.004 ? "zero" : ""} style={barStyle(m.donatedUsd)} />
                        <span>
                          <span className="sr-only">Gave </span>
                          {usd(m.donatedUsd)}
                        </span>
                      </div>
                    </div>
                    <span className="fig text-right text-[15px]">{sort === "netUsd" ? signedUsd(m.netUsd) : usd(m[sort])}</span>
                  </li>
                );
              })}
            </ol>
          </div>
        </>
      ) : (
        <div className="mt-2 flex flex-1 flex-col">
          <p style={{ fontWeight: 550 }}>No score yet</p>
          <p className="muted mt-1">It starts with the first shared turn.</p>
          <div className="ghost-rows" aria-hidden="true">
            {[64, 44, 54].map((width) => (
              <div key={width} style={{ "--w": `${width}px` } as CSSProperties}>
                <i />
                <i />
                <i style={{ width: `${width}%`, marginLeft: `${100 - width - 20}%` }} />
                <i />
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}

/** Rows that just moved up, so they can pass over the ones they overtook. */
function useClimbers(ids: string[]): Set<string> {
  const [climbed, setClimbed] = useState<Set<string>>(() => new Set());
  const previous = useRef<string[]>([]);
  const key = ids.join("|");

  useEffect(() => {
    const before = previous.current;
    previous.current = ids;
    const up = ids.filter((id, rank) => before.includes(id) && before.indexOf(id) > rank);
    if (!up.length) return;
    setClimbed(new Set(up));
    const timer = setTimeout(() => setClimbed(new Set()), CUE_MS);
    return () => clearTimeout(timer);
    // `key` stands in for the contents of `ids`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  return climbed;
}
