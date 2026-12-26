// Notices when a friend's running turn is unusual. A few plain rules, each of which can say in a sentence
// why it fired. It only ever warns: stopping a turn is up to the person.
import type { RunningTurn, TurnWarning } from "../../src/types";
import type { History } from "../history/store";
import type { Notice } from "../host";
import type { LiveTurns } from "./live";

type Kind = TurnWarning["kind"];

export const CHECK_EVERY_MS = 5_000;
const MINUTE = 60_000;
/** Money: this long back, at least this much, and this many times what is usual for them. */
const FAST_MS = 5 * MINUTE;
const FAST_USD = 2;
const FAST_TIMES = 3;
/** Without enough turns to know what is usual, only this much counts as fast. */
const FAST_USD_ANYONE = 5;
const USUAL_TURNS = 5;
const USUAL_MS = 10 * MINUTE;
const USUAL_DAYS_MS = 30 * 24 * 60 * MINUTE;
/** Points of the 5-hour limit in one turn. */
const LIMIT_POINTS = 15;
const STEPS_IN_A_ROW = 5;
const TURNS_IN_A_ROW = 3;
const TURNS_WITHIN_MS = 3 * 60 * MINUTE;

const dollars = (usd: number) => `$${usd.toFixed(2)}`;
const TITLES: Record<Kind, (name: string) => string> = {
  fast: (name) => `${name} is using your plan fast`,
  limit: (name) => `${name} has used a lot of your limit`,
  steps: (name) => `${name}'s turn keeps failing`,
  turns: (name) => `${name}'s turns keep failing`,
};

interface Watched {
  samples: { at: number; usd: number }[];
  warnings: Map<Kind, TurnWarning & { dismissed: boolean }>;
}

export interface WatchOptions {
  live: LiveTurns;
  history: History;
  now: () => number;
  notify: (notice: Notice) => void;
}

export class Watch {
  readonly #options: WatchOptions;
  readonly #turns = new Map<string, Watched>();

  constructor(options: WatchOptions) {
    this.#options = options;
  }

  /** Dollars a minute over their last month of turns with this tool, or null when that says too little. */
  #usual(who: string, providerId: string, now: number): number | null {
    let [turns, usd, ms] = [0, 0, 0];
    for (const turn of this.#options.history.data.turns.values()) {
      if (turn.who !== who || turn.providerId !== providerId || turn.end === "running" || !turn.ms || now - turn.at > USUAL_DAYS_MS) continue;
      turns += 1;
      usd += turn.usd;
      ms += turn.ms;
    }
    return turns >= USUAL_TURNS && ms >= USUAL_MS && usd > 0 ? usd / (ms / MINUTE) : null;
  }

  #fast({ who, name, providerId }: Pick<RunningTurn, "who" | "name"> & { providerId: string }, samples: Watched["samples"], now: number): string | null {
    const last = samples.at(-1)!;
    const spent = last.usd - samples[0].usd;
    if (spent < FAST_USD) return null;
    const minutes = Math.max(1, (last.at - samples[0].at) / MINUTE);
    const over = minutes < 1.5 ? "minute" : `${Math.round(minutes)} minutes`;
    const usual = this.#usual(who, providerId, now);
    if (usual !== null) {
      const times = spent / minutes / usual;
      return times < FAST_TIMES ? null : `It used ${dollars(spent)} in the last ${over}, about ${Math.round(times)} times as fast as ${name} usually does.`;
    }
    return spent < FAST_USD_ANYONE ? null : `It used ${dollars(spent)} in the last ${over}.`;
  }

  #failedTurns(who: string, before: number): string | null {
    const last = [...this.#options.history.data.turns.values()]
      .filter((turn) => turn.who === who && turn.end !== "running" && turn.at < before)
      .sort((a, b) => b.at - a.at)
      .slice(0, TURNS_IN_A_ROW);
    if (last.length < TURNS_IN_A_ROW || last.some((turn) => turn.end !== "failed" || before - turn.at > TURNS_WITHIN_MS)) return null;
    const usd = last.reduce((sum, turn) => sum + turn.usd, 0);
    return `The ${TURNS_IN_A_ROW} turns before this one all failed${usd >= 0.01 ? `, and cost ${dollars(usd)}` : ""}.`;
  }

  /** Looks at everything that is running. Run every few seconds. */
  check(): void {
    const now = this.#options.now();
    const running = this.#options.live.entries();
    const ids = new Set(running.map((turn) => turn.id));
    for (const id of this.#turns.keys()) if (!ids.has(id)) this.#turns.delete(id);
    for (const turn of running) {
      let watched = this.#turns.get(turn.id);
      if (!watched) this.#turns.set(turn.id, (watched = { samples: [{ at: turn.at, usd: 0 }], warnings: new Map() }));
      const { samples } = watched;
      samples.push({ at: now, usd: turn.usd });
      while (samples.length > 2 && samples[1].at <= now - FAST_MS) samples.shift();
      const points = this.#options.history.data.pointsSince(turn.providerId, turn.who, "session", turn.at, now);
      const found: [Kind, string | null][] = [
        ["fast", this.#fast(turn, samples, now)],
        ["limit", points >= LIMIT_POINTS ? `${turn.name} used about ${Math.round(points)}% of your 5-hour limit since it started.` : null],
        ["steps", turn.failedInARow >= STEPS_IN_A_ROW ? `Its last ${turn.failedInARow} steps all failed.` : null],
        ["turns", this.#failedTurns(turn.who, turn.at)],
      ];
      for (const [kind, text] of found) {
        if (!text) continue;
        const known = watched.warnings.get(kind);
        if (known) {
          known.text = text;
          continue;
        }
        watched.warnings.set(kind, { kind, text, at: now, dismissed: false });
        if (!turn.stopping) this.#options.notify({ title: TITLES[kind](turn.name), body: text, about: { kind: "turn", turnId: turn.id } });
      }
    }
  }

  of(turnId: string): TurnWarning[] {
    return [...(this.#turns.get(turnId)?.warnings.values() ?? [])].filter((one) => !one.dismissed).map(({ kind, text, at }) => ({ kind, text, at }));
  }

  /** For the rest of this turn. */
  dismiss(turnId: string, kind: Kind): void {
    const warning = this.#turns.get(turnId)?.warnings.get(kind);
    if (warning) warning.dismissed = true;
  }
}
