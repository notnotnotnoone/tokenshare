import { useEffect, useRef, useState, type CSSProperties } from "react";
import { friendColor, signedUsd, usd, YOUR_COLOR } from "../lib/model";
import type { MemberScore } from "../types";
import { Avatar, Options } from "./ui";
import { Glass } from "./Glass";

type Sort = "netUsd" | "donatedUsd" | "consumedUsd";
const ROW = 35;
const CUE_MS = 1400;

export function LedgerTile({ members, nodeId }: { members: MemberScore[]; nodeId: string }) {
  const [sort, setSort] = useState<Sort>("netUsd");
  const order = [...members].sort((a, b) => b[sort] - a[sort] || a.displayName.localeCompare(b.displayName));
  const climbed = useClimbers(order.map((m) => m.peerId));
  const top = Math.max(0.01, ...members.map((m) => Math.max(m.donatedUsd, m.consumedUsd)));

  const last = members.reduce<MemberScore | null>((low, m) => (!low || m.netUsd < low.netUsd ? m : low), null);
  const nudge = last && last.netUsd < -0.005 ? (last.peerId === nodeId ? "Your round." : `${last.displayName}, your round.`) : "";

  return (
    <section className="tile" style={{ gridArea: "ledger" }}>
      <Glass kind="tile" />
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
          <div className="ledger-scroll">
            {/* Stable DOM order, moved with transforms, so rows glide past each other. */}
            <ol className="ledger" style={{ height: order.length * ROW }}>
              {members
                .map((m) => ({ m, rank: order.indexOf(m) }))
                .sort((a, b) => a.m.peerId.localeCompare(b.m.peerId))
                .map(({ m, rank }) => {
                  const you = m.peerId === nodeId;
                  const color = you ? YOUR_COLOR : friendColor(m.displayName);
                  const bar = (value: number) => ({ width: `calc((100% - 58px) * ${value / top})` });
                  return (
                    <li
                      key={m.peerId}
                      className={`ledger-row ${climbed.has(m.peerId) ? "climbed" : ""}`}
                      style={{ ...color, transform: `translateY(${rank * ROW}px)` } as CSSProperties}
                    >
                      <span className="fig muted">{rank + 1}</span>
                      <Avatar name={m.displayName} color={color} />
                      <span className="truncate" style={{ fontWeight: 600 }}>
                        {you ? "You" : m.displayName}
                      </span>
                      <div className="versus">
                        <div>
                          <span>
                            <span className="sr-only">Took </span>
                            {usd(m.consumedUsd)}
                          </span>
                          <i style={bar(m.consumedUsd)} />
                        </div>
                        <div>
                          <i style={bar(m.donatedUsd)} />
                          <span>
                            <span className="sr-only">Gave </span>
                            {usd(m.donatedUsd)}
                          </span>
                        </div>
                      </div>
                      <span className="fig text-right text-(length:--read)">{sort === "netUsd" ? signedUsd(m.netUsd) : usd(m[sort])}</span>
                    </li>
                  );
                })}
            </ol>
          </div>
        </>
      ) : (
        <div className="mt-2 flex flex-1 flex-col">
          <p style={{ fontWeight: 500 }}>No score yet</p>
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
