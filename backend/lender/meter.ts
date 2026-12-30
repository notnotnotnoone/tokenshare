// What each turn cost, from whatever the tool says about it.
import { extractUsage, ratesForModel, totalTokens, type TurnUsage } from "../acp/messages";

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
  /** Claude's calls to the model, by message id. */
  calls?: Map<string, Call>;
  /** The message being written, by the tool call of the subagent writing it. */
  writing?: Map<string, Call>;
}

/** How Claude's connector passes on what Claude Code itself said. */
export const RAW_MESSAGE = "_claude/sdkMessage";

interface Call {
  model: string;
  input: number;
  output: number;
  read: number;
  write: number;
  /** The part of `write` kept for an hour, which costs more. */
  hourWrite: number;
  /** Characters written so far. Claude only says how many tokens they were once the message is done. */
  streamed: number;
  said: number;
}

const countOf = (value: unknown) => (typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0);
const lengthOf = (value: unknown) => (typeof value === "string" ? value.length : 0);
const CHARS_PER_TOKEN = 4;

/** Every count a message reports only grows, so the highest seen is the latest. */
function takeUsage(call: Call, value: unknown): void {
  const usage = objectOf(value);
  if (!usage) return;
  call.input = Math.max(call.input, countOf(usage.input_tokens));
  call.output = Math.max(call.output, countOf(usage.output_tokens));
  call.read = Math.max(call.read, countOf(usage.cache_read_input_tokens));
  call.write = Math.max(call.write, countOf(usage.cache_creation_input_tokens));
  call.hourWrite = Math.max(call.hourWrite, countOf(objectOf(usage.cache_creation)?.ephemeral_1h_input_tokens));
}

function usageOfCalls(tally: Tally): TurnUsage | null {
  let sum: TurnUsage | null = null;
  for (const call of tally.calls?.values() ?? []) {
    const output = Math.max(call.output, Math.ceil(Math.max(call.streamed, call.said) / CHARS_PER_TOKEN));
    const price = ratesForModel(call.model);
    // The current Haiku costs five times as much for a long prompt.
    const long = /haiku-5-5/.test(call.model) && call.input + call.read + call.write > 100_000 ? 5 : 1;
    const hour = Math.min(call.hourWrite, call.write);
    const usd =
      call.input * price.inputPerMillion +
      output * price.outputPerMillion +
      call.read * price.cacheReadPerMillion +
      (call.write - hour) * price.cacheWritePerMillion +
      hour * price.inputPerMillion * 2;
    const usage = {
      inputTokens: call.input,
      outputTokens: output,
      cachedTokens: call.read,
      cachedWriteTokens: call.write,
      thoughtTokens: 0,
      estimatedUsd: (usd * long) / 1_000_000,
    };
    sum = sum ? add(sum, usage) : usage;
  }
  return sum;
}

/** A turn that was stopped or failed. Its answer can leave out the call that was under way. */
function cutShort(response: unknown): boolean {
  const answer = objectOf(response);
  return !answer || objectOf(answer.error) !== null || objectOf(answer.result)?.stopReason === "cancelled";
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
  /** Charged from our own count, before the thread's total had it in. */
  #ahead = new Map<string, number>();

  newThread(thread: string): void {
    this.#billed.set(thread, 0);
  }

  modelOf(thread: string): string | undefined {
    return this.#models.get(thread);
  }

  setModel(thread: string, model: unknown): void {
    // Only names that say their price tier; "default" would hide what the usage itself reports.
    if (typeof model === "string" && /fable|mythos|opus|sonnet|haiku/i.test(model)) this.#models.set(thread, model);
    else this.#models.delete(thread);
  }

  /** Notes the model from the reply that opened a thread or switched its model. Ignores replies that omit model info. */
  readModel(thread: string, result: unknown): void {
    const record = objectOf(result);
    const options = Array.isArray(record?.configOptions) ? record.configOptions.map(objectOf) : [];
    const option = options.find((one) => one?.category === "model" || one?.id === "model");
    const found = objectOf(record?.models)?.currentModelId ?? option?.currentValue;
    if (found !== undefined) this.setModel(thread, found);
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

  /** Takes in one of Claude Code's own messages. Only used for a turn that ends without its full total. */
  observeCall(message: unknown, running: Tally | null): void {
    const raw = objectOf(message);
    if (!running || !raw) return;
    const calls = (running.calls ??= new Map());
    const writing = (running.writing ??= new Map());
    const writer = typeof raw.parent_tool_use_id === "string" ? raw.parent_tool_use_id : "";
    const callOf = (value: unknown): Call | null => {
      const started = objectOf(value);
      const id = started?.id;
      // Claude Code writes some messages itself, without calling a model.
      if (!started || typeof id !== "string" || typeof started.model !== "string" || started.model === "<synthetic>") return null;
      let call = calls.get(id);
      if (!call) calls.set(id, (call = { model: started.model, input: 0, output: 0, read: 0, write: 0, hourWrite: 0, streamed: 0, said: 0 }));
      takeUsage(call, started.usage);
      return call;
    };
    if (raw.type === "assistant") {
      const call = callOf(raw.message);
      const content = objectOf(raw.message)?.content;
      if (!call || !Array.isArray(content)) return;
      for (const block of content.map(objectOf)) {
        call.said += lengthOf(block?.text) + lengthOf(block?.thinking) + (block?.input ? JSON.stringify(block.input).length : 0);
      }
      return;
    }
    const event = objectOf(raw.event);
    if (raw.type !== "stream_event" || !event) return;
    if (event.type === "message_start") {
      const call = callOf(event.message);
      if (call) writing.set(writer, call);
      else writing.delete(writer);
      return;
    }
    const call = writing.get(writer);
    if (!call) return;
    const delta = objectOf(event.delta);
    if (event.type === "content_block_delta") call.streamed += lengthOf(delta?.text) + lengthOf(delta?.thinking) + lengthOf(delta?.partial_json);
    if (event.type === "message_delta") {
      takeUsage(call, event.usage);
      // Only discard the streamed char estimate once a real output_tokens count arrives.
      if (typeof delta?.stop_reason === "string" && countOf(objectOf(event.usage)?.output_tokens) > 0) {
        call.streamed = call.said = -Infinity;
      }
    }
  }

  /** What a running turn comes to so far. Zero for a tool that only says so at the end. */
  soFar(thread: string, tally: Tally): { usd: number; tokens: number } {
    const usage = usageOfCalls(tally) ?? tally.streamed;
    const [total, billed] = [this.#total.get(thread), this.#billed.get(thread)];
    const ahead = this.#ahead.get(thread) ?? 0;
    const rise =
      total === undefined || billed === undefined
        ? 0
        : total >= billed
          ? Math.max(0, total - billed - ahead)
          : total;
    return { usd: usage?.estimatedUsd || rise, tokens: usage ? totalTokens(usage) : 0 };
  }

  /** What a finished turn is charged. `response` is null when the tool never answered. */
  settle(thread: string, tally: Tally, response: unknown): Charge | null {
    const answered = response === null ? null : extractUsage(response, { model: this.#models.get(thread) });
    let usage = answered ?? tally.streamed;
    // Use per-call counts on cut-short turns, or whenever the final reply omitted usage entirely.
    const counted = cutShort(response) || !usage ? usageOfCalls(tally) : null;
    if (counted && (!usage || totalTokens(counted) > totalTokens(usage))) usage = counted;
    const estimate = usage?.estimatedUsd ?? 0;
    const hadTotal = this.#total.has(thread);
    const hadBilled = this.#billed.has(thread);
    const rise = this.#riseSinceBilled(thread);
    // Read after #riseSinceBilled so a cumulative counter reset clears stale ahead cost first.
    const ahead = this.#ahead.get(thread) ?? 0;
    const estimatedUsd = rise === null ? estimate : Math.max(0, rise - ahead);
    if (rise !== null) {
      const left = ahead - rise;
      if (left > 0) this.#ahead.set(thread, left);
      else this.#ahead.delete(thread);
    } else if (counted && usage === counted && (!hadTotal || hadBilled)) {
      // Only carry fallback cost forward when no cumulative total already absorbed this turn.
      this.#ahead.set(thread, ahead + estimate);
    }
    if (!usage && estimatedUsd === 0) return null;
    return {
      inputTokens: usage?.inputTokens ?? 0,
      outputTokens: (usage?.outputTokens ?? 0) + (usage?.thoughtTokens ?? 0),
      cachedTokens: (usage?.cachedTokens ?? 0) + (usage?.cachedWriteTokens ?? 0),
      estimatedUsd,
    };
  }

  /** How much the thread's own total went up, or null if it doesn't say. */
  #riseSinceBilled(thread: string): number | null {
    const total = this.#total.get(thread);
    if (total === undefined) return null;
    const billed = this.#billed.get(thread);
    this.#billed.set(thread, total);
    // On a reloaded thread without a prior baseline, the cumulative total may include old sessions.
    if (billed === undefined) return null;
    if (total < billed) {
      // The cumulative counter reset; discard any fallback cost carried from the old counter.
      this.#ahead.delete(thread);
      return total > 0 ? total : null;
    }
    const since = total - billed;
    return since > 0 ? since : null;
  }
}
