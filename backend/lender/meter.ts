// What each turn cost, from whatever the tool says about it.
import { extractUsage, type TurnUsage } from "../acp/messages";

type Json = Record<string, unknown>;

const objectOf = (value: unknown): Json | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : null;

/** What one turn is charged, in the three counts the ledger keeps. */
export interface Charge {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  estimatedUsd: number;
}

export interface Tally {
  /** Usage sent while the turn ran, for a turn that ends without a total. */
  streamed: TurnUsage | null;
}

function add(a: TurnUsage, b: TurnUsage): TurnUsage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cachedTokens: a.cachedTokens + b.cachedTokens,
    cachedWriteTokens: a.cachedWriteTokens + b.cachedWriteTokens,
    thoughtTokens: a.thoughtTokens + b.thoughtTokens,
    estimatedUsd: a.estimatedUsd + b.estimatedUsd,
  };
}

function cumulativeUsd(update: Json): number | null {
  const cost = objectOf(update.cost);
  const amount = cost?.amount;
  const currency = typeof cost?.currency === "string" ? cost.currency.toUpperCase() : "USD";
  return currency === "USD" && typeof amount === "number" && Number.isFinite(amount) && amount >= 0 ? amount : null;
}

/** One per tool process. */
export class Meter {
  /** ACP's `usage_update` cost counts from the start of the thread, not of the turn. */
  #total = new Map<string, number>();
  #billed = new Map<string, number>();
  #models = new Map<string, string>();

  newThread(thread: string): void {
    this.#billed.set(thread, 0);
  }

  setModel(thread: string, model: unknown): void {
    // Only names that say their price tier; "default" would hide what the usage itself reports.
    if (typeof model === "string" && /opus|sonnet|haiku/i.test(model)) this.#models.set(thread, model);
    else this.#models.delete(thread);
  }

  /** Notes the model from the reply that opened a thread. */
  readModel(thread: string, result: unknown): void {
    const record = objectOf(result);
    const options = Array.isArray(record?.configOptions) ? record.configOptions.map(objectOf) : [];
    const option = options.find((one) => one?.category === "model" || one?.id === "model");
    this.setModel(thread, objectOf(record?.models)?.currentModelId ?? option?.currentValue);
  }

  /** Takes in a notification about `thread`. `running` is the turn under way there, if any. */
  observe(thread: string, message: unknown, running: Tally | null): void {
    const update = objectOf(objectOf(objectOf(message)?.params)?.update);
    if (update?.sessionUpdate === "usage_update") {
      const total = cumulativeUsd(update);
      if (total === null) return;
      this.#total.set(thread, total);
      // Said before any turn, it is what a reloaded thread had already cost.
      if (!running && !this.#billed.has(thread)) this.#billed.set(thread, total);
      return;
    }
    if (!running) return;
    const usage = extractUsage(message, { model: this.#models.get(thread) });
    if (usage) running.streamed = running.streamed ? add(running.streamed, usage) : usage;
  }

  /** What a finished turn is charged. `response` is null when the tool never answered. */
  settle(thread: string, tally: Tally, response: unknown): Charge | null {
    const answered = response === null ? null : extractUsage(response, { model: this.#models.get(thread) });
    const usage = answered ?? tally.streamed;
    const estimatedUsd = this.#costSinceBilled(thread, usage?.estimatedUsd ?? 0);
    if (!usage && estimatedUsd === 0) return null;
    return {
      inputTokens: usage?.inputTokens ?? 0,
      outputTokens: (usage?.outputTokens ?? 0) + (usage?.thoughtTokens ?? 0),
      cachedTokens: (usage?.cachedTokens ?? 0) + (usage?.cachedWriteTokens ?? 0),
      estimatedUsd,
    };
  }

  #costSinceBilled(thread: string, estimate: number): number {
    const total = this.#total.get(thread);
    if (total === undefined) return estimate;
    const billed = this.#billed.get(thread);
    this.#billed.set(thread, total);
    // A reloaded thread's total may include old turns, so the estimate is preferred just once.
    if (billed === undefined) return estimate > 0 ? estimate : total;
    const since = total >= billed ? total - billed : total;
    return since > 0 ? since : estimate;
  }
}
