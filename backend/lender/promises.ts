// Says so on the desktop when your own use is about to run into what you promised friends. The board shows
// the same warning, so this uses its rules.
import type { DashboardSnapshot } from "../../src/types";
import { isQuotaStale } from "../../src/lib/model";
import { limitsNow, promiseWarning, type PromiseWarning } from "../../src/lib/promised";
import type { Notice } from "../host";

/** "over" is left out: that is about what you just promised, and the board says so right there. */
const RANK: Record<PromiseWarning["kind"], number> = { over: 0, pace: 1, near: 2, using: 3 };
const TITLE: Record<PromiseWarning["kind"], string> = {
  over: "",
  pace: "You'll soon use what you promised",
  near: "Almost at what you promised",
  using: "You're using what you promised",
};

export class PromiseWatch {
  readonly #notify: (notice: Notice) => void;
  /** The worst that was said about each limit, until it resets. */
  readonly #said = new Map<string, { rank: number; resetsAt: number | null }>();

  constructor(notify: (notice: Notice) => void) {
    this.#notify = notify;
  }

  check(data: DashboardSnapshot, now: number): void {
    for (const [key, { resetsAt }] of this.#said) if (resetsAt !== null && resetsAt <= now) this.#said.delete(key);
    for (const [providerId, quota] of Object.entries(data.providerQuotas)) {
      for (const { kind, left, resetsAt, promises, pace } of limitsNow(data, providerId, quota, isQuotaStale(quota, now), now)) {
        const warning = left === null ? null : promiseWarning({ window: kind, left, resetsAt, promises, pace }, now);
        const key = `${providerId}:${kind}`;
        if (!warning || RANK[warning.kind] <= (this.#said.get(key)?.rank ?? 0)) continue;
        this.#said.set(key, { rank: RANK[warning.kind], resetsAt });
        this.#notify({ title: TITLE[warning.kind], body: warning.text, about: { kind: "limits" } });
      }
    }
  }
}
