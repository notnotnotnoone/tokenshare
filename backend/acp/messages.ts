// Fits a borrower's ACP messages to the computer that runs them.
// T3 Code talks to the tool as if it were local. The tool really runs on the lender's computer,
// so folder paths, client-side file access and MCP commands from the borrower mean nothing there.

type JsonObject = Record<string, unknown>;

const objectOf = (value: unknown): JsonObject | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as JsonObject) : null;

/** Requests that open a session in a folder. */
export function opensSession(method: string): boolean {
  return method === "session/new" || method === "session/load" || method === "session/resume";
}

const SHARED_METHODS = new Set([
  "initialize",
  "session/prompt",
  "session/cancel",
  "session/close",
  "session/delete",
  "session/set_mode",
  "session/set_model",
  "session/set_config_option",
  "$/cancel_request",
]);

/**
 * What a borrower may ask the lender's tool to do. Everything else is refused, because it could
 * list the lender's own chats, change their setup, or sign them out.
 */
export function isShared(method: string): boolean {
  return opensSession(method) || SHARED_METHODS.has(method);
}

export function method(message: unknown): string | undefined {
  const value = objectOf(message)?.method;
  return typeof value === "string" ? value : undefined;
}

export function sessionId(message: unknown): string | undefined {
  const params = objectOf(objectOf(message)?.params);
  const id = params?.sessionId;
  return typeof id === "string" ? id : undefined;
}

/** A reply that fails a request with a message the borrower will see. */
export function errorReply(id: unknown, code: number, message: string): JsonObject {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

const LENDER_REQUESTS = new Set([
  "session/request_permission",
  "elicitation/create",
  "session/elicitation",
  "_session/elicitation",
]);
const LENDER_NOTIFICATIONS = new Set(["session/update", "$/cancel_request"]);

/**
 * Whether a friend's computer may send this to the borrower's T3 Code. It is not trusted: T3 Code
 * also answers requests that reach into its own computer (its tools, files and terminals).
 */
export function allowedFromLender(message: unknown): boolean {
  const name = method(message);
  if (name === undefined) return false;
  if (!Object.hasOwn(message as JsonObject, "id")) return LENDER_NOTIFICATIONS.has(name);
  // A "url" question would have T3 Code open whatever address the friend's computer names.
  return LENDER_REQUESTS.has(name) && objectOf((message as JsonObject).params)?.mode !== "url";
}

const WORK = new Set(["agent_message_chunk", "agent_thought_chunk", "tool_call", "plan"]);

/** Whether a message from the tool means it is working on what it was sent. */
export function showsWork(message: unknown): boolean {
  if (Object.hasOwn(message as JsonObject, "id")) return true;
  return WORK.has(String(objectOf(objectOf(objectOf(message)?.params)?.update)?.sessionUpdate));
}

/** Stops the tool's hello from offering features a shared plan doesn't have. */
export function hideUnsharedFeatures(message: unknown): void {
  const result = objectOf(objectOf(message)?.result);
  if (!result) return;
  const caps = objectOf(result.agentCapabilities);
  if (!caps && !result.authMethods) return;
  // Signing in happens on the lender's computer, and a sign-in method can name a command to run.
  if (result.authMethods) result.authMethods = [];
  delete result._meta;
  if (!caps) return;
  delete caps.providers;
  delete caps.auth;
  delete caps.mcpCapabilities;
  const session = objectOf(caps.sessionCapabilities);
  if (!session) return;
  for (const feature of ["list", "fork", "additionalDirectories"]) delete session[feature];
}

// ---------------------------------------------------------------------------
// Path rewriting

interface PathPair {
  from: string;
  to: string;
}

interface PathMapOptions {
  /** The project copy's root, so edits to sibling folders in a monorepo still map. */
  lenderRoot?: string;
  /** The borrower's folder, when a resumed session doesn't send `cwd` again. */
  borrower?: string;
}

function trimBorrower(path: string): string | null {
  const trimmed = path.replace(/[\\/]+$/, "");
  // A root folder has no safe prefix to replace: mapping "" would rewrite every string.
  return trimmed ? trimmed : null;
}

function normalizeLender(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  if (trimmed) return trimmed;
  return path.startsWith("/") || path.startsWith("\\") ? path.slice(0, 1) : path;
}

const slash = (path: string) => path.replace(/\\/g, "/");
const isWindowsPath = (path: string) => /^[A-Za-z]:[\\/]?/.test(path) || path.startsWith("\\\\") || path.includes("\\");

function trimCompare(path: string): string {
  return slash(path).replace(/\/+$/, "");
}

function samePath(a: string, b: string, caseInsensitive: boolean): boolean {
  return caseInsensitive ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Matches either separator style and split forms like C:/x vs C:\x. */
function pathPattern(path: string): string {
  return path.split(/[\\/]+/).map(escapeRegex).join("[\\\\/]+");
}

function encodeUriPath(path: string): string {
  return path
    .split("/")
    .map((segment, index) => {
      if (index === 0 && /^[A-Za-z]:$/.test(segment)) return segment;
      return encodeURIComponent(segment);
    })
    .join("/");
}

function mapFileUri(uri: string, pair: PathPair): string {
  let end = uri.length;
  for (const mark of ["?", "#"]) {
    const at = uri.indexOf(mark);
    if (at >= 0 && at < end) end = at;
  }
  const base = uri.slice(0, end);
  const tail = uri.slice(end);
  if (!/^file:\/\//i.test(base)) return uri;

  let rest = base.slice("file://".length);
  let authority = "";
  if (/^[A-Za-z]:[\\/]/.test(rest)) {
    // Not strictly valid, but some tools write file://C:/path.
  } else if (!rest.startsWith("/")) {
    const next = rest.indexOf("/");
    if (next < 0) return uri;
    authority = rest.slice(0, next);
    if (authority.toLowerCase() !== "localhost") return uri;
    rest = rest.slice(next);
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(rest);
  } catch {
    decoded = rest;
  }
  let candidate = slash(decoded);
  // /C:/path is how a Windows path appears in a file URI.
  if (/^\/[A-Za-z]:(?:\/|$)/.test(candidate)) candidate = candidate.slice(1);
  // A Unix path of //foo is the same folder as /foo.
  if (candidate.startsWith("//") && !pair.from.startsWith("//") && pair.from.startsWith("/")) {
    candidate = candidate.replace(/^\/+/, "/");
  }

  const from = trimCompare(pair.from);
  if (!from) return uri;
  const caseInsensitive = isWindowsPath(pair.from) || isWindowsPath(candidate);
  let remainder: string | null = null;
  if (samePath(candidate, from, caseInsensitive)) remainder = "";
  else if (
    candidate.length > from.length &&
    candidate[from.length] === "/" &&
    samePath(candidate.slice(0, from.length), from, caseInsensitive)
  ) {
    remainder = candidate.slice(from.length);
  }
  if (remainder === null) return uri;

  const target = trimCompare(pair.to);
  if (!target) return uri;
  const mapped = target + remainder;
  const encoded = encodeUriPath(mapped);
  const pathPart = /^[A-Za-z]:/.test(mapped) || !mapped.startsWith("/") ? "/" + encoded : encoded;
  return `file://${authority}${pathPart}${tail}`;
}

const URI_PATTERN = /file:\/\/[^\s"'`<>)\]}]+/gi;

function mapPlainPaths(text: string, pair: PathPair): string {
  const from = pair.from;
  if (!from) return text;
  const to = pair.to;
  const targetWindows = isWindowsPath(to);
  const separator = targetWindows ? "\\" : "/";
  const caseInsensitive = isWindowsPath(from);
  const pattern =
    "(?<![\\p{L}\\p{N}_./\\\\-])" +
    "(?:" + pathPattern(from) + ")" +
    "([\\\\/][^\\s\"'`<>()\\[\\]{},;|]*)?" +
    "(?![\\p{L}\\p{N}_.-])";
  const regex = new RegExp(pattern, caseInsensitive ? "giu" : "gu");
  return text.replace(regex, (_whole, rest: string | undefined) => {
    const tail = rest ? rest.replace(/[\\/]+/g, separator) : "";
    return to + tail;
  });
}

function mapText(text: string, pair: PathPair): string {
  let out = "";
  let last = 0;
  URI_PATTERN.lastIndex = 0;
  for (const match of text.matchAll(URI_PATTERN)) {
    const start = match.index ?? 0;
    out += mapPlainPaths(text.slice(last, start), pair);
    out += mapFileUri(match[0], pair);
    last = start + match[0].length;
  }
  out += mapPlainPaths(text.slice(last), pair);
  return out;
}

function mapStrings(value: unknown, map: (text: string) => string): unknown {
  if (typeof value === "string") return map(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) value[i] = mapStrings(value[i], map);
    return value;
  }
  const record = objectOf(value);
  if (!record) return value;
  for (const key of Object.keys(record)) {
    const inner = mapStrings(record[key], map);
    const newKey = map(key);
    if (newKey === key) {
      record[key] = inner;
    } else {
      delete record[key];
      record[newKey] = inner;
    }
  }
  return value;
}

/**
 * Asks a tool for the first version of the protocol. Newer ones answer a prompt as soon as they have
 * read it, and TokenShare counts a turn as over once its prompt is answered.
 */
export function useFirstProtocol(params: JsonObject): void {
  if (typeof params.protocolVersion === "number" && params.protocolVersion > 1) params.protocolVersion = 1;
}

/** Swaps the borrower's project folder for the lender's copy of it, and back. */
export class PathMap {
  readonly lender: string;
  #lenderRoot: string;
  #borrower: string | null = null;
  #borrowerRoot: string | null = null;

  constructor(lenderFolder: string, options: PathMapOptions = {}) {
    this.lender = normalizeLender(lenderFolder);
    this.#lenderRoot = options.lenderRoot ? normalizeLender(options.lenderRoot) : this.lender;
    if (options.borrower) this.#setBorrower(options.borrower);
  }

  /** The borrower's project folder, as last sent by `cwd`. */
  get borrower(): string | null {
    return this.#borrower;
  }

  #setBorrower(cwd: string): void {
    const next = trimBorrower(cwd);
    if (!next) {
      this.#borrower = null;
      this.#borrowerRoot = null;
      return;
    }
    this.#borrower = next;
    this.#borrowerRoot = null;
    if (this.#lenderRoot === this.lender) return;
    const lenderRoot = trimCompare(this.#lenderRoot);
    const lenderFolder = trimCompare(this.lender);
    if (!lenderRoot || lenderFolder.length <= lenderRoot.length) return;
    if (lenderFolder[lenderRoot.length] !== "/") return;
    const subfolder = lenderFolder.slice(lenderRoot.length);
    const cwdSlash = trimCompare(next);
    const caseInsensitive = isWindowsPath(next) || isWindowsPath(this.lender);
    if (cwdSlash.length <= subfolder.length) return;
    if (!samePath(cwdSlash.slice(cwdSlash.length - subfolder.length), subfolder, caseInsensitive)) return;
    const root = trimBorrower(next.slice(0, next.length - subfolder.length));
    if (root) this.#borrowerRoot = root;
  }

  #pair(direction: "toLender" | "toBorrower"): PathPair | null {
    if (!this.#borrower) return null;
    if (this.#borrowerRoot) {
      return direction === "toLender"
        ? { from: this.#borrowerRoot, to: this.#lenderRoot }
        : { from: this.#lenderRoot, to: this.#borrowerRoot };
    }
    return direction === "toLender"
      ? { from: this.#borrower, to: this.lender }
      : { from: this.lender, to: this.#borrower };
  }

  /** Rewrites a message from T3 Code so the lender's tool can act on it. */
  toLender(message: unknown): void {
    const msg = objectOf(message);
    if (!msg) return;
    const name = method(msg) ?? "";
    const params = objectOf(msg.params);
    if (params) {
      if (name) delete params._meta;
      if (name === "initialize") {
        useFirstProtocol(params);
        // The tool must use the lender's copy, not ask the borrower's computer to read files.
        const caps = objectOf(params.clientCapabilities);
        if (caps) {
          delete caps.fs;
          delete caps.terminal;
        }
      } else if (opensSession(name)) {
        const cwd = params.cwd;
        if (typeof cwd === "string") this.#setBorrower(cwd);
        params.cwd = this.lender;
        // These would start programs from the borrower's setup on the lender's computer.
        params.mcpServers = [];
        delete params.additionalDirectories;
        delete params._meta;
      }
    }
    const pair = this.#pair("toLender");
    if (pair) mapStrings(msg, (text) => mapText(text, pair));
  }

  /** Rewrites a message from the lender's tool so its paths point into the borrower's project. */
  toBorrower(message: unknown): void {
    const pair = this.#pair("toBorrower");
    if (!pair) return;
    mapStrings(message, (text) => mapText(text, pair));
  }
}

// ---------------------------------------------------------------------------
// Usage and cost

/** Usage extracted from an ACP response or update. */
export interface TurnUsage {
  inputTokens: number;
  outputTokens: number;
  /** Cache reads. */
  cachedTokens: number;
  /** Cache writes, which cost more than uncached input. */
  cachedWriteTokens: number;
  /** Reasoning tokens that some tools report separately. */
  thoughtTokens: number;
  estimatedUsd: number;
}

export interface UsageOptions {
  /** The model the turn ran on, when the tool or session said. */
  model?: string | null;
}

export interface UsageRates {
  inputPerMillion: number;
  outputPerMillion: number;
  cacheReadPerMillion: number;
  cacheWritePerMillion: number;
}

/** Input and output prices, and what a cache read costs next to input. A 5-minute cache write is always 1.25 times input. */
const rates = (input: number, output: number, read = 0.1): UsageRates => ({
  inputPerMillion: input,
  outputPerMillion: output,
  cacheReadPerMillion: input * read,
  cacheWritePerMillion: input * 1.25,
});

/** Anthropic's published prices as of November 2026. A model that isn't known costs what Sonnet 4.6 did. */
export function ratesForModel(model?: string | null): UsageRates {
  const name = (model ?? "").toLowerCase();
  const family = /fable|mythos|opus|sonnet|haiku/.exec(name)?.[0];
  if (/haiku[-_. ]?3[.-]5|3[.-]5[-_. ]haiku/.test(name)) return rates(0.8, 4);
  const found = /(?:fable|mythos|opus|sonnet|haiku)[-_. ]?(\d)(?:[-.](\d)(?!\d))?/.exec(name);
  // Without a version it is an alias, which means the current one.
  const version = found ? Number(found[1]) + Number(found[2] ?? 0) / 10 : Infinity;
  if (family === "fable" || family === "mythos") {
    if (version >= 5.2) return rates(8, 40, 0.025);
    return rates(10, 50, version >= 5.1 ? 0.025 : 0.1);
  }
  if (family === "opus") {
    if (version >= 5.5) return rates(4, 20, 0.05);
    return version >= 4.5 ? rates(5, 25) : rates(15, 75);
  }
  if (family === "haiku") return version >= 5.5 ? rates(0.1, 0.5) : rates(1, 5);
  if (family === "sonnet" && version >= 5) return rates(2, 10, version >= 5.5 ? 0.05 : 0.1);
  return rates(3, 15);
}

const INPUT_KEYS = ["inputTokens", "input_tokens"];
const OUTPUT_KEYS = ["outputTokens", "output_tokens"];
const CACHED_KEYS = ["cachedReadTokens", "cached_tokens", "cacheReadInputTokens", "cache_read_input_tokens"];
const CACHED_WRITE_KEYS = ["cachedWriteTokens", "cacheWriteTokens", "cacheCreationInputTokens", "cache_creation_input_tokens"];
const THOUGHT_KEYS = ["thoughtTokens", "thought_tokens", "reasoningTokens", "reasoning_tokens"];
const COST_KEYS = ["costUsd", "cost_usd"];

function countAt(usage: JsonObject, keys: string[]): number {
  for (const key of keys) {
    const value = usage[key];
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
  }
  return 0;
}

function costAt(usage: JsonObject, keys: string[]): number | undefined {
  for (const key of keys) {
    const value = usage[key];
    // A NaN or negative cost would poison every later budget comparison.
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  }
  return undefined;
}

interface TokenCounts {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cachedWriteTokens: number;
  thoughtTokens: number;
}

function tokensOf(usage: JsonObject): TokenCounts {
  return {
    inputTokens: countAt(usage, INPUT_KEYS),
    outputTokens: countAt(usage, OUTPUT_KEYS),
    cachedTokens: countAt(usage, CACHED_KEYS),
    cachedWriteTokens: countAt(usage, CACHED_WRITE_KEYS),
    thoughtTokens: countAt(usage, THOUGHT_KEYS),
  };
}

function hasAnyKey(usage: JsonObject, keys: string[]): boolean {
  return keys.some((key) => key in usage);
}

function hasUsageFields(usage: JsonObject): boolean {
  return (
    hasAnyKey(usage, INPUT_KEYS) ||
    hasAnyKey(usage, OUTPUT_KEYS) ||
    hasAnyKey(usage, CACHED_KEYS) ||
    hasAnyKey(usage, CACHED_WRITE_KEYS) ||
    hasAnyKey(usage, THOUGHT_KEYS) ||
    hasAnyKey(usage, COST_KEYS) ||
    hasAnyKey(usage, ["modelUsage", "model_usage"])
  );
}

function addCounts(a: TokenCounts, b: TokenCounts): TokenCounts {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cachedTokens: a.cachedTokens + b.cachedTokens,
    cachedWriteTokens: a.cachedWriteTokens + b.cachedWriteTokens,
    thoughtTokens: a.thoughtTokens + b.thoughtTokens,
  };
}

const emptyCounts = (): TokenCounts => ({
  inputTokens: 0,
  outputTokens: 0,
  cachedTokens: 0,
  cachedWriteTokens: 0,
  thoughtTokens: 0,
});

export function totalTokens(usage: Pick<TurnUsage, "inputTokens" | "outputTokens" | "cachedTokens" | "cachedWriteTokens" | "thoughtTokens">): number {
  return usage.inputTokens + usage.outputTokens + usage.cachedTokens + usage.cachedWriteTokens + usage.thoughtTokens;
}

function estimateCost(tokens: TokenCounts, model?: string | null): number {
  const rates = ratesForModel(model);
  return (
    (tokens.inputTokens * rates.inputPerMillion +
      tokens.outputTokens * rates.outputPerMillion +
      tokens.cachedTokens * rates.cacheReadPerMillion +
      tokens.cachedWriteTokens * rates.cacheWritePerMillion) /
    1_000_000
  );
}

function stringAt(record: JsonObject | null, keys: string[]): string | undefined {
  if (!record) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value) return value;
  }
  return undefined;
}

function modelBreakdowns(records: (JsonObject | null)[]): Record<string, JsonObject> | null {
  for (const record of records) {
    if (!record) continue;
    for (const key of ["modelUsage", "model_usage"]) {
      const map = objectOf(record[key]);
      if (!map) continue;
      const out: Record<string, JsonObject> = {};
      for (const [model, entry] of Object.entries(map)) {
        const usage = objectOf(entry);
        if (usage && hasUsageFields(usage)) out[model] = usage;
      }
      if (Object.keys(out).length) return out;
    }
  }
  return null;
}

function parseLocated(
  usage: JsonObject,
  parent: JsonObject | null,
  meta: JsonObject | null,
  options: UsageOptions,
): TurnUsage | null {
  let tokens = tokensOf(usage);
  const models = modelBreakdowns([usage, parent, meta]);

  if (models && totalTokens(tokens) === 0) {
    for (const entry of Object.values(models)) tokens = addCounts(tokens, tokensOf(entry));
  }

  const reported = costAt(usage, COST_KEYS);
  const model = options.model ?? stringAt(usage, ["model", "modelId", "model_id"]) ?? stringAt(parent, ["model", "modelId", "model_id"]) ?? stringAt(meta, ["model", "modelId", "model_id"]);

  let estimatedUsd: number;
  if (reported !== undefined) {
    estimatedUsd = reported;
  } else if (models) {
    estimatedUsd = 0;
    for (const [name, entry] of Object.entries(models)) {
      const entryCost = costAt(entry, COST_KEYS);
      estimatedUsd += entryCost ?? estimateCost(tokensOf(entry), name);
    }
  } else {
    estimatedUsd = estimateCost(tokens, model);
  }
  if (!Number.isFinite(estimatedUsd) || estimatedUsd < 0) estimatedUsd = 0;

  if (totalTokens(tokens) === 0 && estimatedUsd === 0) return null;
  return { ...tokens, estimatedUsd };
}

function locateUsage(message: JsonObject, options: UsageOptions): TurnUsage | null {
  const result = objectOf(message.result);
  const resultMeta = objectOf(result?._meta);
  const params = objectOf(message.params);
  const update = objectOf(params?.update);
  const paramsMeta = objectOf(params?._meta);

  const candidates: { usage: JsonObject; parent: JsonObject | null; meta: JsonObject | null }[] = [];
  const add = (usage: unknown, parent: JsonObject | null, meta: JsonObject | null) => {
    const record = objectOf(usage);
    if (record && hasUsageFields(record)) candidates.push({ usage: record, parent, meta });
  };
  if (result) {
    add(result.usage, result, resultMeta);
    if (resultMeta) add(resultMeta.usage, resultMeta, resultMeta);
    add(result, result, resultMeta);
  }
  if (params) {
    add(params.usage, params, paramsMeta);
    if (update) {
      add(update.usage, update, objectOf(update._meta));
      add(update, update, objectOf(update._meta));
    }
    if (paramsMeta) add(paramsMeta.usage, paramsMeta, paramsMeta);
  }
  add(message.usage, message, null);

  for (const candidate of candidates) {
    const usage = parseLocated(candidate.usage, candidate.parent, candidate.meta, options);
    if (usage) return usage;
  }

  // ACP session/update usage_update can carry only a dollar cost.
  if (update?.sessionUpdate === "usage_update") {
    const cost = objectOf(update.cost);
    const amount = cost?.amount;
    const currency = typeof cost?.currency === "string" ? cost.currency.toUpperCase() : "USD";
    if (currency === "USD" && typeof amount === "number" && Number.isFinite(amount) && amount > 0) {
      return { ...emptyCounts(), estimatedUsd: amount };
    }
  }
  return null;
}

/** Extracts token and cost usage from a parsed ACP message, or a raw JSON line. */
export function extractUsage(message: unknown, options: UsageOptions = {}): TurnUsage | null {
  let value = message;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  const record = objectOf(value);
  if (!record) return null;
  return locateUsage(record, options);
}

/** Extracts usage from one ACP JSON-RPC line. */
export function extractUsageFromLine(line: string, options: UsageOptions = {}): TurnUsage | null {
  return extractUsage(line, options);
}
