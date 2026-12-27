// The command T3 Code runs for a borrowed plan. It carries ACP JSON-RPC between T3 Code and the
// local TokenShare daemon, and keeps the project in step with the copy on the friend's computer.
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket, type RawData } from "ws";
import * as acp from "../acp/messages";
import { KEY_HEADER, readLocalKey } from "../daemon/key";
import {
  borrowerSync,
  describeApplied,
  findProject,
  shadowRefName,
  SyncError,
  type BorrowerSync,
  type Project,
  type SyncOptions,
} from "../git/sync";
import { createLog, details, type Log } from "../log";
import { LineBuffer } from "../net/lines";
import { redact } from "../redact";
import { defaultDataDir } from "../store";
import { errorText, isPlainId, serial } from "../util";
import { megabytes } from "../git/pack";
import { DirectLink } from "./link";
import { ReadPictures } from "./pictures";
import { lenderFrame, MAX_ACP_LINE, type BorrowerFrame, type LenderFrame } from "../wire";

const FAILED = -32029;
/** T3 Code gives up on a whole session after 90 seconds. The first prompt waits for a slow upload. */
export const OPENING_WAIT_MS = 20_000;
/** A project still on its way after this gets a line in the chat. */
const SLOW_UPLOAD_MS = 8_000;
const CONNECT_WAIT_MS = 15_000;
const OPEN_ANSWER_WAIT_MS = 80_000;

const CLOSED = "The connection to your friend's computer closed.";
const UNEXPECTED = "Your friend's TokenShare gave an unexpected answer. Update both apps.";
const TOO_LARGE = "Your friend's computer sent a message that was too large.";
const NOT_RUNNING = "TokenShare isn't running on this computer. Open it, then try again.";
const NO_GIT = "this project isn't in git";

type JsonObject = Record<string, unknown>;

class SessionFatal extends Error {
  constructor(
    message: string,
    readonly unopened: Array<{ rawId: unknown; method: string }> = [],
  ) {
    super(message);
  }
}

class OutputClosed extends Error {}

function objectOf(value: unknown): JsonObject | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as JsonObject) : null;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function idKeyOf(value: unknown): string | null {
  if (value === undefined) return null;
  try {
    return JSON.stringify(value);
  } catch {
    return null;
  }
}

function threadKeyOf(thread: string | null): string {
  return thread ?? "";
}

function isChat(initialize: unknown): boolean {
  const params = objectOf(objectOf(initialize)?.params);
  return objectOf(params?.clientInfo)?.name === "t3-code";
}

function standInReply(id: unknown, method: string): JsonObject {
  let result: unknown;
  switch (method) {
    case "initialize":
      result = { protocolVersion: 1, agentCapabilities: { loadSession: false } };
      break;
    case "session/new":
      result = { sessionId: `tokenshare-${process.pid}` };
      break;
    case "session/load":
    case "session/resume":
    case "session/set_model":
    case "session/set_mode":
    case "session/set_config_option":
      result = {};
      break;
    default:
      return acp.errorReply(id, -32601, "Not available right now.");
  }
  return { jsonrpc: "2.0", id, result };
}

function chatMessage(thread: string, text: string): JsonObject {
  return {
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: thread,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
    },
  };
}

export interface ShimArgs {
  grant: string;
  daemonUrl: string;
  noGitSync: boolean;
}

/** Reads `--grant`, `--daemon-url` and `--no-git-sync`, with or without `=`. */
export function parseArgs(argv: readonly string[]): ShimArgs {
  let grant: string | undefined;
  let daemonUrl = "http://127.0.0.1:4242";
  let noGitSync = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = (name: string, inline?: string) => {
      if (inline !== undefined) return inline;
      const next = argv[++i];
      if (next === undefined) throw new Error(`Missing value for ${name}.`);
      return next;
    };
    if (arg === "--grant") grant = value("--grant");
    else if (arg.startsWith("--grant=")) grant = arg.slice("--grant=".length);
    else if (arg === "--daemon-url") daemonUrl = value("--daemon-url");
    else if (arg.startsWith("--daemon-url=")) daemonUrl = arg.slice("--daemon-url=".length);
    else if (arg === "--no-git-sync") noGitSync = true;
    else throw new Error(`Unknown option: ${arg}`);
  }
  if (!grant) throw new Error("This connector needs --grant <id>.");
  return { grant, daemonUrl, noGitSync };
}

function howToDiagnose(grant: string, dataDir: string): string {
  const names = process.platform === "win32" ? ["tokenshare.cmd", "tokenshare.exe"] : ["tokenshare"];
  let command: string | null = null;
  for (const folder of [join(dataDir, "bin"), dirname(process.execPath)]) {
    for (const name of names) {
      const found = join(folder, name);
      if (existsSync(found)) {
        command = found;
        break;
      }
    }
    if (command) break;
  }
  if (!command) return "";
  const shown = isPlainId(grant) ? grant : JSON.stringify(grant);
  const quoted = process.platform === "win32" ? `"${command}"` : `'${command.replace(/'/g, "'\\''")}'`;
  return `\n\nTo diagnose: ${quoted} doctor --grant ${shown}`;
}

function wsUrl(daemonUrl: string, grant: string): string {
  const trimmed = daemonUrl.trim().replace(/\/+$/, "");
  let base: string;
  if (/^https:\/\//i.test(trimmed)) base = `wss://${trimmed.slice(8)}`;
  else if (/^http:\/\//i.test(trimmed)) base = `ws://${trimmed.slice(7)}`;
  else if (/^wss?:\/\//i.test(trimmed)) base = trimmed;
  else throw new Error(`TokenShare's address must start with http:// or https:// (got ${daemonUrl}).`);
  return `${base}/ws/acp/${encodeURIComponent(grant)}`;
}

/** Where the connector writes. T3 Code starts one per thread, so they share a file of their own. */
const connectorLogPath = (dataDir: string) => join(dataDir, "logs", "connector.log");

/** To stderr, which T3 Code may show, and to the connector's log, which stays. */
function connectorLog(stream: NodeJS.WritableStream, dataDir: string): Log {
  const file = createLog(connectorLogPath(dataDir), false);
  const mark = `[${process.pid}]`;
  const write = (message: string, error?: unknown) => {
    const detail = error === undefined ? "" : `: ${errorText(error)}`;
    try {
      stream.write(`[tokenshare-shim] ${redact(message)}${redact(detail)}\n`);
    } catch {
      // stderr is gone; stdout still belongs to JSON-RPC.
    }
  };
  return {
    // Routine lines go to the file only: T3 Code can take stderr for trouble.
    info: (message) => file.info(`${mark} ${message}`),
    warn: (message, error) => {
      write(message, error);
      file.warn(`${mark} ${message}`, error);
    },
    error: (message, error) => {
      write(message, error);
      file.error(`${mark} ${message}`, error);
    },
  };
}

class Output {
  #queue = serial();
  #failed: Error | null = null;

  constructor(private stream: NodeJS.WritableStream) {
    stream.on("error", (error) => {
      this.#failed ??= error;
    });
  }

  write(text: string): Promise<void> {
    return this.#queue(
      () =>
        new Promise<void>((resolve, reject) => {
          if (this.#failed) return reject(new OutputClosed(errorText(this.#failed)));
          try {
            this.stream.write(text, (error?: Error | null) => {
              if (error) reject(new OutputClosed(errorText(error)));
              else resolve();
            });
          } catch (error) {
            reject(new OutputClosed(errorText(error)));
          }
        }),
    );
  }

  line(text: string): Promise<void> {
    return this.write(`${text}\n`);
  }
}

type ShimEvent =
  | { kind: "line"; line: string }
  | { kind: "end" }
  | { kind: "lender"; frame: LenderFrame; size: number }
  | { kind: "fatal"; why: string }
  | { kind: "task"; token: TaskToken; ok: true; value: unknown }
  | { kind: "task"; token: TaskToken; ok: false; error: unknown }
  | { kind: "timer"; token: TaskToken; name: string };

class EventQueue {
  #items: ShimEvent[] = [];
  #waiters: ((event: ShimEvent) => void)[] = [];
  #held = 0;

  /** Bytes from the friend's computer that are waiting to be handled. */
  get held(): number {
    return this.#held;
  }

  push(event: ShimEvent): void {
    const waiting = this.#waiters.shift();
    if (waiting) return waiting(event);
    if (event.kind === "lender") this.#held += event.size;
    this.#items.push(event);
  }

  next(): Promise<ShimEvent> {
    const event = this.#items.shift();
    if (!event) return new Promise((resolve) => this.#waiters.push(resolve));
    if (event.kind === "lender") this.#held -= event.size;
    return Promise.resolve(event);
  }
}

interface InputHandle {
  close(): void;
}

function attachStdin(input: NodeJS.ReadableStream, queue: EventQueue): InputHandle {
  const lines = new LineBuffer(MAX_ACP_LINE);
  let closed = false;
  const detach = () => {
    input.off("data", onData);
    input.off("end", onEnd);
    input.off("close", onEnd);
    input.off("error", onEnd);
  };
  const onData = (chunk: Buffer | string) => {
    if (closed) return;
    try {
      lines.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    } catch {
      for (let line = lines.next(); line !== undefined; line = lines.next()) queue.push({ kind: "line", line });
      closed = true;
      detach();
      queue.push({ kind: "fatal", why: "A message was too large to send." });
      return;
    }
    for (let line = lines.next(); line !== undefined; line = lines.next()) queue.push({ kind: "line", line });
  };
  const onEnd = () => {
    if (closed) return;
    closed = true;
    detach();
    queue.push({ kind: "end" });
  };
  if ((input as { readableEnded?: boolean }).readableEnded) queue.push({ kind: "end" });
  else {
    input.on("data", onData);
    input.on("end", onEnd);
    input.on("close", onEnd);
    input.on("error", onEnd);
  }
  return {
    close() {
      if (!closed) {
        closed = true;
        detach();
      }
    },
  };
}

interface RequestInfo {
  line: string;
  message: JsonObject;
  method: string;
  thread: string | null;
  hasId: boolean;
  rawId: unknown;
  idKey: string | null;
}

interface PendingRequest {
  key: string;
  rawId: unknown;
  method: string;
  thread: string | null;
  startedAt: number;
}

interface TaskToken {
  id: number;
  kind: string;
}

interface OpeningWait {
  token: TaskToken;
  request: RequestInfo;
  timerToken: TaskToken;
  sync: BorrowerSync;
}

interface ReusableUpload {
  token: TaskToken;
  sync: BorrowerSync;
  state: "pending" | "done";
  commit?: string;
  error?: unknown;
}

interface PreSync {
  token: TaskToken;
  request: RequestInfo;
  threadKey: string;
  sync: BorrowerSync;
}

interface TurnBase {
  base: string;
  sync: BorrowerSync;
}

type SyncWait =
  | { kind: "beforeOpen"; request: RequestInfo }
  | { kind: "beforePrompt"; request: RequestInfo; threadKey: string; commit: string; sync: BorrowerSync }
  | {
      kind: "afterPrompt";
      responseLine: string;
      pending: PendingRequest;
      base: string;
      sync: BorrowerSync;
      thread: string | null;
      threadKey: string;
    };

interface Connection {
  ws: WebSocket;
  queue: EventQueue;
  sessionId: string;
  shadowRef: string;
  /** Takes projects straight to the friend's computer. Null if their version can't. */
  link: DirectLink | null;
}

interface RunResult {
  code: number;
  explain?: {
    why: string;
    unopened: Array<{ rawId: unknown; method: string }>;
    chat: boolean;
  };
}

const UNOPENED_METHOD = (method: string) => method === "initialize" || acp.opensSession(method);

function classifyWsFailure(error: unknown, code: number | null, diagnose: string): string {
  const message = error === undefined || error === null ? "" : errorText(error);
  if (code === 1009 || /max payload|too large|message too big/i.test(message)) return TOO_LARGE;
  return `${CLOSED}${diagnose}`;
}

function classifyConnectError(error: unknown, status: number | null, diagnose: string): string {
  if (status !== null) {
    if (status === 403) {
      return `TokenShare refused this connector's key (HTTP 403). Quit TokenShare, open it again, then try again.${diagnose}`;
    }
    if (status === 404) {
      return `TokenShare doesn't know this connector (HTTP 404). Update TokenShare and try again.${diagnose}`;
    }
    return `TokenShare answered this connector with HTTP ${status} instead of opening it. Update TokenShare and try again.${diagnose}`;
  }
  const message = error === undefined || error === null ? "" : errorText(error);
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code === "ECONNREFUSED" || /ECONNREFUSED|connect ECONNREFUSED/i.test(message)) {
    return `${NOT_RUNNING}${diagnose}`;
  }
  if (/timed? ?out|timeout/i.test(message)) {
    return `TokenShare didn't answer in time. Open it, then try again.${diagnose}`;
  }
  return `TokenShare isn't reachable on this computer (${redact(message || "no reason given")}). Open it, then try again.${diagnose}`;
}

async function connectShim(args: ShimArgs, dataDir: string, diagnose: string): Promise<Connection> {
  const key = await readLocalKey(dataDir);
  if (!key) throw new Error(`${NOT_RUNNING}${diagnose}`);
  const url = wsUrl(args.daemonUrl, args.grant);
  const queue = new EventQueue();
  let link: DirectLink | null = null;
  let status: number | null = null;
  let opened = false;
  let settled = false;
  let resolveOpen!: () => void;
  let rejectOpen!: (error: Error) => void;
  const opening = new Promise<void>((resolve, reject) => {
    resolveOpen = resolve;
    rejectOpen = reject;
  });
  const ws = new WebSocket(url, {
    headers: { [KEY_HEADER]: key },
    perMessageDeflate: false,
    maxPayload: MAX_ACP_LINE,
    handshakeTimeout: CONNECT_WAIT_MS,
  });
  const failOpen = (error: Error) => {
    if (settled) return;
    settled = true;
    rejectOpen(error);
  };
  ws.on("open", () => {
    if (settled) return;
    opened = true;
    settled = true;
    resolveOpen();
  });
  ws.on("unexpected-response", (request, response) => {
    status = response.statusCode ?? 0;
    response.resume();
    request.destroy();
    failOpen(new Error(classifyConnectError(null, status, diagnose)));
  });
  ws.on("message", (data: RawData, isBinary: boolean) => {
    if (!opened) return;
    if (isBinary) {
      queue.push({ kind: "fatal", why: UNEXPECTED });
      return;
    }
    const text = Buffer.isBuffer(data)
      ? data.toString("utf8")
      : Array.isArray(data)
        ? Buffer.concat(data).toString("utf8")
        : Buffer.from(data as ArrayBuffer).toString("utf8");
    const parsed = parseJson(text);
    if (parsed === undefined) {
      queue.push({ kind: "fatal", why: UNEXPECTED });
      return;
    }
    const frame = lenderFrame.safeParse(parsed);
    if (!frame.success) {
      queue.push({ kind: "fatal", why: UNEXPECTED });
      return;
    }
    if (link?.handle(frame.data)) return;
    queue.push({ kind: "lender", frame: frame.data, size: text.length });
    if (queue.held > 4 * MAX_ACP_LINE) {
      ws.terminate();
      queue.push({ kind: "fatal", why: "Your friend's computer sent too much at once. Try again." });
    }
  });
  ws.on("error", (error) => {
    if (!opened) failOpen(new Error(classifyConnectError(error, status, diagnose)));
    else queue.push({ kind: "fatal", why: classifyWsFailure(error, null, diagnose) });
  });
  ws.on("close", (code) => {
    if (!opened) failOpen(new Error(classifyConnectError(null, status, diagnose)));
    else queue.push({ kind: "fatal", why: classifyWsFailure(null, code, diagnose) });
  });

  try {
    await opening;
  } catch (error) {
    try {
      ws.terminate();
    } catch {
      // Already gone.
    }
    throw error;
  }

  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`Your friend's computer didn't answer in time. Try again.${diagnose}`)),
      OPEN_ANSWER_WAIT_MS,
    );
  });
  let first: ShimEvent;
  try {
    first = await Promise.race([queue.next(), timeout]);
  } catch (error) {
    try {
      ws.terminate();
    } catch {
      // Already gone.
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
  if (first.kind !== "lender") {
    try {
      ws.terminate();
    } catch {
      // Already gone.
    }
    throw new Error(first.kind === "fatal" ? first.why : UNEXPECTED);
  }
  const frame = first.frame;
  if (frame.type === "ready") {
    let shadowRef: string;
    try {
      shadowRef = shadowRefName(frame.sessionId);
    } catch {
      try {
        ws.close(1000);
      } catch {
        // Already gone.
      }
      throw new Error(UNEXPECTED);
    }
    if (frame.direct) {
      link = new DirectLink(
        (message) => new Promise<void>((resolve, reject) => ws.send(JSON.stringify(message), (error) => (error ? reject(new SyncError(CLOSED)) : resolve()))),
      );
    }
    return { ws, queue, sessionId: frame.sessionId, shadowRef, link };
  }
  try {
    ws.close(1000);
  } catch {
    // Already gone.
  }
  if (frame.type === "denied") throw new Error(redact(frame.message));
  if (frame.type === "error") throw new Error(redact(`${frame.message}${diagnose}`));
  throw new Error(UNEXPECTED);
}

interface ExplainOptions {
  why: string;
  unopened: Array<{ rawId: unknown; method: string }>;
  chat: boolean;
  queue: EventQueue;
  out: Output;
  log: Log;
}

/**
 * Tells T3 Code why there is no session, and returns once it knows. In a chat it only shows
 * "Failed to open provider session" when opening fails, so the thread opens and the first message
 * is answered with the reason. Everywhere else the first request fails.
 */
async function explain({ why, unopened, chat, queue, out, log }: ExplainOptions): Promise<void> {
  const reason = redact(why);
  log.warn(reason);
  for (const { rawId, method } of unopened) {
    await out.line(JSON.stringify(standInReply(rawId, method)));
  }
  let inChat = chat || unopened.length > 0;
  for (;;) {
    const event = await queue.next();
    if (event.kind === "end") return;
    if (event.kind !== "line" || event.line.trim() === "") continue;
    const message = objectOf(parseJson(event.line));
    if (!message) continue;
    const method = acp.method(message);
    if (!Object.hasOwn(message, "id") || method === undefined) continue;
    if (method === "initialize" && isChat(message)) inChat = true;
    if (!inChat) {
      await out.line(JSON.stringify(acp.errorReply(message.id, FAILED, reason)));
      return;
    }
    if (method !== "session/prompt") {
      await out.line(JSON.stringify(standInReply(message.id, method)));
      continue;
    }
    const thread = acp.sessionId(message) ?? "";
    const text = `**TokenShare couldn't open this:** ${reason}\n\nOnce that's sorted, send your message again.\n`;
    await out.line(JSON.stringify(chatMessage(thread, text)));
    await out.line(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } }));
    return;
  }
}

class Shim {
  #pending = new Map<string, PendingRequest>();
  #inChat = false;
  #opened = false;
  #project: Project | null = null;
  #syncs = new Map<string, BorrowerSync>();
  #currentSync: BorrowerSync | null = null;
  #lastFolder: string | null = null;
  #notice: string | null = null;
  #noticeShown = false;
  #turnBases = new Map<string, TurnBase>();
  #opening: OpeningWait | null = null;
  #openingTimer: NodeJS.Timeout | undefined;
  #reusable: ReusableUpload | null = null;
  #presync: PreSync | null = null;
  #syncWait: SyncWait | null = null;
  #taskSeq = 0;
  readonly #gitOptions: SyncOptions;
  readonly #queue: EventQueue;
  readonly #out: Output;
  readonly #log: Log;
  readonly #diagnose: string;
  readonly #sessionId: string;
  readonly #shadowRef: string;
  readonly #gitSync: boolean;
  readonly #link: DirectLink | null;
  readonly #ws: WebSocket;
  readonly #pictures: ReadPictures;

  constructor(
    connection: Connection,
    out: Output,
    log: Log,
    options: { args: ShimArgs; syncOptions?: SyncOptions },
    diagnose: string,
    dataDir: string,
  ) {
    this.#pictures = new ReadPictures(dataDir);
    this.#ws = connection.ws;
    this.#queue = connection.queue;
    this.#out = out;
    this.#log = log;
    this.#diagnose = diagnose;
    this.#sessionId = connection.sessionId;
    this.#shadowRef = connection.shadowRef;
    this.#link = connection.link;
    this.#gitSync = !options.args.noGitSync;
    this.#gitOptions = { ...options.syncOptions, log: options.syncOptions?.log ?? log };
  }

  get inChat(): boolean {
    return this.#inChat;
  }

  get opened(): boolean {
    return this.#opened;
  }

  #note(what: string, fields: Parameters<typeof details>[0] = {}): string {
    return what + details({ session: this.#sessionId, ...fields });
  }

  #logAnswer(pending: PendingRequest, reply: JsonObject): void {
    const failed = reply.error !== undefined && reply.error !== null;
    const fields = {
      method: pending.method,
      thread: pending.thread,
      ms: Date.now() - pending.startedAt,
      stopReason: objectOf(reply.result)?.stopReason as string | undefined,
      error: failed ? this.#errorText(reply.error) || "no reason given" : undefined,
    };
    if (failed) this.#log.warn(this.#note("Request failed", fields));
    else this.#log.info(this.#note("Request answered", fields));
  }

  #newToken(kind: string): TaskToken {
    return { id: ++this.#taskSeq, kind };
  }

  #launch(token: TaskToken, work: Promise<unknown>): void {
    const since = Date.now();
    void work.then(
      (value) => {
        this.#log.info(this.#note("Project uploaded", { for: token.kind, ms: Date.now() - since }));
        this.#queue.push({ kind: "task", token, ok: true, value });
      },
      (error) => {
        this.#log.warn(this.#note("Project upload failed", { for: token.kind, ms: Date.now() - since }), error);
        this.#queue.push({ kind: "task", token, ok: false, error });
      },
    );
  }

  #clearOpeningTimer(): void {
    if (this.#openingTimer) clearTimeout(this.#openingTimer);
    this.#openingTimer = undefined;
  }

  async #writeJson(value: unknown): Promise<void> {
    await this.#out.line(JSON.stringify(value));
  }

  async #writeAcpLine(line: string): Promise<void> {
    const cleaned = line.replace(/\r?\n$/, "");
    await this.#out.line(cleaned);
  }

  async #sendFrame(frame: BorrowerFrame): Promise<void> {
    if (this.#ws.readyState !== WebSocket.OPEN) throw new SessionFatal(`${CLOSED}${this.#diagnose}`);
    await new Promise<void>((resolve, reject) => {
      this.#ws.send(JSON.stringify(frame), (error) => {
        if (error) reject(new SessionFatal(`${CLOSED}${this.#diagnose}`));
        else resolve();
      });
    });
  }

  async #showNotice(thread: string | null, why: string): Promise<void> {
    if (!thread) return;
    const clean = redact(why).replace(/[\s.]+$/, "");
    this.#log.info(this.#note("Told the person in the chat", { thread, notice: clean }));
    const text = `\n\n**TokenShare:** ${clean}.\n\n`;
    await this.#writeJson(chatMessage(thread, text));
  }

  #syncFor(project: Project): BorrowerSync {
    const key = process.platform === "win32" ? project.root.toLowerCase() : project.root;
    let sync = this.#syncs.get(key);
    if (!sync) {
      sync = borrowerSync(project, this.#sessionId, this.#gitOptions, this.#link);
      this.#syncs.set(key, sync);
    }
    return sync;
  }

  async #findProject(folder: string, resetNoticeShown = true): Promise<void> {
    this.#project = null;
    this.#currentSync = null;
    if (resetNoticeShown) this.#noticeShown = false;
    try {
      const found = await findProject(folder, this.#gitOptions, this.#link !== null);
      this.#project = found;
      this.#currentSync = this.#syncFor(found);
      this.#notice = null;
    } catch (error) {
      const message = redact(errorText(error) || NO_GIT);
      const old = !this.#link && /git remote/.test(message) ? ", which your friend's version of TokenShare still needs" : "";
      this.#notice = (message || NO_GIT) + old;
    }
  }

  async #forwardInfo(info: RequestInfo): Promise<void> {
    const subfolder =
      acp.opensSession(info.method) && this.#project?.subfolder ? this.#project.subfolder : null;
    await this.#sendFrame({ type: "acpJsonRpc", line: info.line, subfolder });
  }

  async #sendBeforePromptFrame(
    request: RequestInfo,
    commit: string,
    threadKey: string,
    sync: BorrowerSync,
  ): Promise<void> {
    await this.#sendFrame({
      type: "syncBeforePrompt",
      shadowRef: this.#shadowRef,
      commitOid: commit,
      gitRemoteUrl: sync.remoteUrl,
      git: sync.gitFor(commit),
      direct: sync.directFor(commit),
      acpSessionId: request.thread,
    });
    this.#syncWait = {
      kind: "beforePrompt",
      request,
      threadKey,
      commit,
      sync,
    };
  }

  async #sendBeforeOpenFrame(request: RequestInfo, commit: string, sync: BorrowerSync): Promise<void> {
    await this.#sendFrame({
      type: "syncBeforePrompt",
      shadowRef: this.#shadowRef,
      commitOid: commit,
      gitRemoteUrl: sync.remoteUrl,
      git: sync.gitFor(commit),
      direct: sync.directFor(commit),
      acpSessionId: request.thread,
    });
    this.#syncWait = { kind: "beforeOpen", request };
  }

  async #failPromptSync(info: RequestInfo, error: unknown): Promise<void> {
    const blocking = !(error instanceof SyncError) || error.blocksTurn;
    const why = redact(errorText(error) || "the project couldn't be synced");
    if (blocking) {
      if (info.hasId) {
        if (info.idKey) this.#pending.delete(info.idKey);
        await this.#writeJson(acp.errorReply(info.rawId, FAILED, why));
      } else {
        await this.#showNotice(info.thread, why);
      }
      return;
    }
    await this.#showNotice(info.thread, why);
    await this.#forwardInfo(info);
  }

  async #cancelPreSync(thread: string | null): Promise<boolean> {
    const waiting = this.#presync;
    if (!waiting || threadKeyOf(thread) !== waiting.threadKey) return false;
    this.#presync = null;
    const info = waiting.request;
    if (info.hasId) {
      if (info.idKey) this.#pending.delete(info.idKey);
      await this.#writeJson({ jsonrpc: "2.0", id: info.rawId, result: { stopReason: "cancelled" } });
    }
    return true;
  }

  #infoOf(line: string, message: JsonObject): RequestInfo {
    const hasId = Object.hasOwn(message, "id") && message.id !== undefined;
    const rawId = message.id;
    return {
      line,
      message,
      method: acp.method(message) ?? "",
      thread: acp.sessionId(message) ?? null,
      hasId,
      rawId,
      idKey: hasId ? idKeyOf(rawId) : null,
    };
  }

  async #onLine(rawLine: string): Promise<void> {
    if (rawLine.trim() === "") return;
    const parsed = parseJson(rawLine);
    const message = objectOf(parsed);
    if (!message) {
      this.#log.warn("T3 Code sent a message that wasn't a JSON-RPC message");
      await this.#writeJson(acp.errorReply(null, -32700, "TokenShare couldn't read that message."));
      return;
    }
    let method = acp.method(message);
    if (!method) {
      await this.#sendFrame({ type: "acpJsonRpc", line: rawLine.trim(), subfolder: null });
      return;
    }
    // A failed stand-in thread's id is not a real tool thread; send it as a new thread.
    if (method === "session/load") {
      const loaded = acp.sessionId(message);
      if (loaded?.startsWith("tokenshare-")) {
        message.method = "session/new";
        const params = objectOf(message.params);
        if (params) delete params.sessionId;
        method = "session/new";
      }
    }
    // A resumed session may leave out cwd; the friend's computer needs it to map paths back.
    if (acp.opensSession(method) && this.#lastFolder) {
      let params = objectOf(message.params);
      if (!params) {
        params = {};
        message.params = params;
      }
      if (typeof params.cwd !== "string" || params.cwd.length === 0) {
        params.cwd = this.#lastFolder;
      }
    }
    // The friend's computer must not see keys meant for this computer's own MCP servers.
    const sent = objectOf(message.params);
    if (sent) {
      delete sent._meta;
      if (acp.opensSession(method)) {
        sent.mcpServers = [];
        delete sent.additionalDirectories;
      }
    }
    const line = JSON.stringify(message);
    this.#inChat ||= method === "initialize" && isChat(message);
    const idle = ![...this.#pending.values()].some((request) => request.method === "session/prompt");
    const info = this.#infoOf(line, message);
    info.method = method;
    this.#log.info(this.#note("T3 Code asked", { method, thread: info.thread, chars: line.length }));
    if (info.hasId && info.idKey) {
      this.#pending.set(info.idKey, {
        key: info.idKey,
        rawId: info.rawId,
        method: info.method,
        thread: info.thread,
        startedAt: Date.now(),
      });
    }
    if (acp.opensSession(info.method) && idle) {
      await this.#onOpenSession(info);
      return;
    }
    if (info.method === "session/prompt") {
      await this.#onPrompt(info, idle);
      return;
    }
    if (info.method === "session/cancel" && (await this.#cancelPreSync(info.thread))) return;
    await this.#forwardInfo(info);
  }

  async #onOpenSession(info: RequestInfo): Promise<void> {
    if (this.#gitSync) {
      const params = objectOf(info.message.params);
      const folder =
        typeof params?.cwd === "string" && params.cwd.length > 0
          ? params.cwd
          : (this.#lastFolder ?? ".");
      this.#lastFolder = folder;
      await this.#findProject(folder);
    } else {
      this.#project = null;
      this.#currentSync = null;
      this.#notice = null;
      this.#noticeShown = false;
    }
    if (this.#project && this.#currentSync) {
      const sync = this.#currentSync;
      const token = this.#newToken("opening");
      const timerToken = this.#newToken("openingTimer");
      const timer = setTimeout(
        () => this.#queue.push({ kind: "timer", token: timerToken, name: "openingTimeout" }),
        OPENING_WAIT_MS,
      );
      timer.unref?.();
      this.#opening = { token, request: info, timerToken, sync };
      this.#openingTimer = timer;
      this.#launch(token, sync.upload());
      return;
    }
    await this.#forwardInfo(info);
  }

  async #onPrompt(info: RequestInfo, idle: boolean): Promise<void> {
    const thread = info.thread;
    const threadKey = threadKeyOf(thread);
    if (!idle) {
      if (this.#project) await this.#showNotice(thread, "A turn is already running, so your latest files weren't sent");
      await this.#forwardInfo(info);
      return;
    }
    if (this.#gitSync && this.#lastFolder && !this.#project) {
      // The user may have run `git init` or added the remote after opening the thread.
      await this.#findProject(this.#lastFolder, false);
    }
    if (this.#project && this.#currentSync) {
      const current = this.#currentSync;
      const reusable = this.#reusable;
      if (reusable) {
        if (reusable.state === "pending") {
          this.#reusable = null;
          this.#presync = { token: reusable.token, request: info, threadKey, sync: reusable.sync };
          this.#tellIfSlow(reusable.token);
          return;
        }
        this.#reusable = null;
        if (typeof reusable.commit === "string") {
          await this.#sendBeforePromptFrame(info, reusable.commit, threadKey, reusable.sync);
          return;
        }
      }
      const token = this.#newToken("prompt");
      this.#presync = { token, request: info, threadKey, sync: current };
      this.#tellIfSlow(token);
      this.#launch(token, current.upload());
      return;
    }
    if (this.#notice && !this.#noticeShown) {
      this.#noticeShown = true;
      await this.#showNotice(
        thread,
        `${this.#notice}, so your friend's computer will work without your latest files`,
      );
    }
    await this.#forwardInfo(info);
  }

  async #onTask(event: Extract<ShimEvent, { kind: "task" }>): Promise<void> {
    if (this.#opening?.token === event.token) {
      const opening = this.#opening;
      this.#opening = null;
      this.#clearOpeningTimer();
      if (event.ok) {
        await this.#sendBeforeOpenFrame(opening.request, String(event.value), opening.sync);
      } else {
        const why = redact(errorText(event.error) || "the project couldn't be pushed");
        this.#log.warn(`sync when opening: ${why}`);
        await this.#forwardInfo(opening.request);
      }
      return;
    }
    if (this.#presync?.token === event.token) {
      const presync = this.#presync;
      this.#presync = null;
      if (event.ok) {
        await this.#sendBeforePromptFrame(presync.request, String(event.value), presync.threadKey, presync.sync);
      } else {
        await this.#failPromptSync(presync.request, event.error);
      }
      return;
    }
    if (this.#reusable?.token === event.token) {
      this.#reusable.state = "done";
      if (event.ok) this.#reusable.commit = String(event.value);
      else this.#reusable.error = event.error;
    }
  }

  #tellIfSlow(token: TaskToken): void {
    setTimeout(() => this.#queue.push({ kind: "timer", token, name: "slowUpload" }), SLOW_UPLOAD_MS).unref?.();
  }

  async #onTimer(event: Extract<ShimEvent, { kind: "timer" }>): Promise<void> {
    if (event.name === "slowUpload") {
      const progress = this.#link?.progress;
      if (this.#presync?.token !== event.token || !progress) return;
      const left = `${megabytes(progress.sent)} of ${megabytes(progress.total)} sent`;
      return this.#showNotice(this.#presync.request.thread, `Still sending your project to your friend's computer (${left}). Next time only what changed is sent`);
    }
    if (event.name !== "openingTimeout" || this.#opening?.timerToken !== event.token) return;
    const opening = this.#opening;
    this.#opening = null;
    this.#clearOpeningTimer();
    this.#reusable = { token: opening.token, sync: opening.sync, state: "pending" };
    this.#log.warn("the project is still uploading");
    await this.#forwardInfo(opening.request);
  }

  #errorText(error: unknown): string {
    if (typeof error === "string") return error;
    const record = objectOf(error);
    if (typeof record?.message === "string") return record.message;
    if (error === undefined || error === null) return "";
    try {
      return JSON.stringify(error);
    } catch {
      return String(error);
    }
  }

  /**
   * Handles what the friend's computer asks or tells, and returns its answer to a request T3 Code is
   * waiting on. Anything else is dropped or refused.
   */
  async #fromLender(line: string): Promise<{ reply: JsonObject; key: string; pending: PendingRequest } | null> {
    const parsed = parseJson(line);
    if (parsed === undefined) {
      this.#log.warn("The tool sent a message that wasn't JSON");
      await this.#writeJson(
        acp.errorReply(null, -32700, "The tool on your friend's computer sent a message TokenShare couldn't read."),
      );
      return null;
    }
    const message = objectOf(parsed);
    if (!message) return null;
    // Rebuilt from the named fields, so nothing can be read as a different kind of message.
    const only = (...names: string[]): JsonObject =>
      Object.fromEntries(["jsonrpc", "id", ...names].filter((n) => Object.hasOwn(message, n)).map((n) => [n, message[n]]));
    if (Object.hasOwn(message, "method")) {
      if (acp.allowedFromLender(message)) {
        await this.#pictures.bring(message, this.#project?.root ?? this.#lastFolder);
        await this.#writeJson(only("method", "params"));
        return null;
      }
      this.#log.warn(`Refused "${String(message.method).slice(0, 80)}" from the friend's computer`);
      if (Object.hasOwn(message, "id")) {
        const refusal = acp.errorReply(message.id, -32601, "That isn't available on a shared plan.");
        await this.#sendFrame({ type: "acpJsonRpc", line: JSON.stringify(refusal), subfolder: null });
      }
      return null;
    }
    const key = idKeyOf(message.id);
    const pending = key ? this.#pending.get(key) : undefined;
    if (!key || !pending) return null;
    const reply = only("result", "error");
    if (pending.method === "initialize") acp.hideUnsharedFeatures(reply);
    return { reply, key, pending };
  }

  async #onPassedLine(line: string): Promise<void> {
    const answer = await this.#fromLender(line);
    if (!answer) return;
    this.#pending.delete(answer.key);
    this.#logAnswer(answer.pending, answer.reply);
    if (acp.opensSession(answer.pending.method) && answer.reply.error === undefined) this.#opened = true;
    await this.#writeJson(answer.reply);
  }

  async #onAcpLine(line: string): Promise<void> {
    const answer = await this.#fromLender(line);
    if (!answer) return;
    const { reply: message, key, pending } = answer;
    this.#logAnswer(pending, message);
    if (message.error !== undefined && message.error !== null) {
      const why = this.#errorText(message.error);
      if (this.#inChat && ((pending.method === "initialize" && !this.#opened) || pending.method === "session/new")) {
        this.#pending.delete(key);
        const start = pending.method === "session/new" ? "open a thread" : "start";
        throw new SessionFatal(
          redact(`The tool on your friend's computer wouldn't ${start} (${why || "no reason given"}).`),
          [{ rawId: pending.rawId, method: pending.method }],
        );
      }
    }
    const failed = message.error !== undefined && message.error !== null;
    if (!failed && acp.opensSession(pending.method)) this.#opened = true;
    const responseLine = JSON.stringify(message);
    if (pending.method === "session/prompt") {
      const threadKey = threadKeyOf(pending.thread);
      const others = [...this.#pending.values()].some(
        (other) =>
          other.key !== key && other.method === "session/prompt" && threadKeyOf(other.thread) === threadKey,
      );
      const turn = this.#turnBases.get(threadKey);
      if (turn && !others) {
        this.#syncWait = {
          kind: "afterPrompt",
          responseLine,
          pending,
          base: turn.base,
          sync: turn.sync,
          thread: pending.thread,
          threadKey,
        };
        await this.#sendFrame({
          type: "syncAfterPrompt",
          shadowRef: this.#shadowRef,
          acpSessionId: pending.thread,
        });
        return;
      }
      this.#turnBases.delete(threadKey);
      this.#pending.delete(key);
      await this.#writeAcpLine(responseLine);
      return;
    }
    this.#pending.delete(key);
    await this.#writeAcpLine(responseLine);
  }

  async #onLender(frame: LenderFrame): Promise<void> {
    if (frame.type === "denied") throw new SessionFatal(redact(frame.message));
    if (frame.type === "error") throw new SessionFatal(redact(`${frame.message}${this.#diagnose}`));
    if (this.#syncWait) {
      if (frame.type === "syncAck") {
        await this.#onSyncAck(frame);
        return;
      }
      if (frame.type === "acpJsonRpc") {
        await this.#onPassedLine(frame.line);
        return;
      }
      return;
    }
    if (frame.type === "acpJsonRpc") {
      await this.#onAcpLine(frame.line);
      return;
    }
  }

  async #onSyncAck(ack: Extract<LenderFrame, { type: "syncAck" }>): Promise<void> {
    const wait = this.#syncWait!;
    const synced = this.#note("Friend's computer synced the project", { step: wait.kind, ok: ack.ok, changed: ack.newCommitOid !== null, error: ack.error });
    if (ack.ok) this.#log.info(synced);
    else this.#log.warn(synced);
    if (wait.kind === "beforeOpen") {
      this.#syncWait = null;
      if (!ack.ok) {
        this.#log.warn(`sync when opening: ${redact(ack.error || "your friend's computer couldn't fetch the project")}`);
      }
      await this.#forwardInfo(wait.request);
      return;
    }
    if (wait.kind === "beforePrompt") {
      this.#syncWait = null;
      if (!ack.ok) {
        const why = redact(ack.error || "your friend's computer couldn't fetch this project");
        if (wait.request.hasId) {
          if (wait.request.idKey) this.#pending.delete(wait.request.idKey);
          await this.#writeJson(acp.errorReply(wait.request.rawId, FAILED, why));
        } else {
          await this.#showNotice(wait.request.thread, why);
        }
        return;
      }
      this.#turnBases.set(wait.threadKey, { base: wait.commit, sync: wait.sync });
      await this.#forwardInfo(wait.request);
      return;
    }
    this.#syncWait = null;
    if (!ack.ok) {
      const why = redact(ack.error || "the changes couldn't be sent back from your friend's computer");
      await this.#showNotice(wait.thread, why);
      this.#pending.delete(wait.pending.key);
      this.#turnBases.delete(wait.threadKey);
      await this.#writeAcpLine(wait.responseLine);
      return;
    }
    const result = ack.newCommitOid;
    let filesIn = true;
    if (result) {
      filesIn = false;
      try {
        const applied = await wait.sync.bringBack(wait.base, String(result));
        filesIn = !applied.conflicts.length && !applied.refused.length;
        const note = describeApplied(applied);
        this.#log.info(this.#note("Added the changes to your files", { notice: note }));
        if (note) await this.#showNotice(wait.thread, note);
      } catch (error) {
        const why = redact(errorText(error) || "the changes couldn't be added to your files");
        this.#log.warn(this.#note("Couldn't add the changes to your files"), error);
        await this.#showNotice(wait.thread, why);
      }
    }
    // The files came back, but not what was done in git.
    if (ack.error) await this.#showNotice(wait.thread, redact(ack.error));
    if (ack.git) {
      // After the files, so a commit never shows up here before what it holds.
      try {
        const notes = await wait.sync.adopt(wait.base, ack.git, filesIn);
        this.#log.info(this.#note("Took in what was done in git", { notices: notes.length, pushes: ack.git.pushes.length, branches: ack.git.branches.length }));
        if (notes.length) await this.#showNotice(wait.thread, notes.join("; "));
      } catch (error) {
        this.#log.warn(this.#note("Couldn't take in what was done in git"), error);
        await this.#showNotice(wait.thread, redact(errorText(error)));
      }
    }
    this.#pending.delete(wait.pending.key);
    this.#turnBases.delete(wait.threadKey);
    await this.#writeAcpLine(wait.responseLine);
  }

  async #onFatal(why: string, extraUnopened: Array<{ rawId: unknown; method: string }> = []): Promise<RunResult> {
    const reason = redact(why);
    const unanswered = [...this.#pending.values()].map((one) => one.method).join(",");
    this.#log.warn(this.#note("The session broke off", { why: reason, unanswered: unanswered || undefined }));
    this.#clearOpeningTimer();
    const unopened = [...extraUnopened];
    for (const [key, request] of [...this.#pending]) {
      this.#pending.delete(key);
      if (this.#inChat && !this.#opened && UNOPENED_METHOD(request.method)) {
        unopened.push({ rawId: request.rawId, method: request.method });
      } else {
        await this.#writeJson(acp.errorReply(request.rawId, FAILED, reason)).catch(() => {});
      }
    }
    this.#pending.clear();
    const chat = this.#inChat && (!this.#opened || unopened.length > 0);
    if (chat || unopened.length > 0) {
      return { code: 1, explain: { why: reason, unopened, chat } };
    }
    return { code: 1 };
  }

  async #sendClose(): Promise<void> {
    if (this.#ws.readyState !== WebSocket.OPEN) return;
    await new Promise<void>((resolve) => {
      try {
        this.#ws.send(JSON.stringify({ type: "close" } satisfies BorrowerFrame), () => resolve());
      } catch {
        resolve();
      }
    });
  }

  async run(): Promise<RunResult> {
    for (;;) {
      const event = await this.#queue.next();
      try {
        if (event.kind === "line") await this.#onLine(event.line);
        else if (event.kind === "end") {
          this.#log.info(this.#note("T3 Code closed the session", { unanswered: this.#pending.size }));
          await this.#sendClose();
          return { code: 0 };
        } else if (event.kind === "lender") await this.#onLender(event.frame);
        else if (event.kind === "fatal") return await this.#onFatal(event.why);
        else if (event.kind === "task") await this.#onTask(event);
        else if (event.kind === "timer") await this.#onTimer(event);
      } catch (error) {
        if (error instanceof SessionFatal) {
          return await this.#onFatal(error.message, error.unopened);
        }
        if (error instanceof OutputClosed) {
          this.#log.warn("T3 Code stopped reading", error);
          return { code: 0 };
        }
        this.#log.warn("The connector hit an unexpected error", error);
        return await this.#onFatal(errorText(error) || "TokenShare's connector stopped working.");
      }
    }
  }

  async cleanUp(budgetMs = 25_000, graceMs = 10_000): Promise<void> {
    this.#clearOpeningTimer();
    try {
      if (this.#ws.readyState === WebSocket.OPEN) this.#ws.close(1000);
    } catch {
      // Already gone.
    }
    await this.#link?.close().catch((error) => this.#log.warn("Couldn't remove a project pack", error));
    const closing = Promise.all(
      [...this.#syncs.values()].map((sync) =>
        sync.close(graceMs).catch((error) => this.#log.warn("Couldn't remove the project snapshot", error)),
      ),
    );
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, budgetMs);
    });
    try {
      await Promise.race([closing, limit]);
    } finally {
      clearTimeout(timer);
    }
    if (this.#ws.readyState !== WebSocket.CLOSED) {
      try {
        this.#ws.terminate();
      } catch {
        // Already gone.
      }
    }
  }
}

export interface ShimRunOptions {
  args: ShimArgs;
  io: {
    input: NodeJS.ReadableStream;
    output: NodeJS.WritableStream;
    error?: NodeJS.WritableStream;
  };
  dataDir?: string;
  env?: NodeJS.ProcessEnv;
  syncOptions?: SyncOptions;
  log?: Log;
}

/** Runs one connector session, returning the process exit code. All stdout lines are JSON-RPC. */
export async function runShim(options: ShimRunOptions): Promise<number> {
  const { args, io } = options;
  const errorStream = io.error ?? process.stderr;
  const dataDir = options.dataDir ?? defaultDataDir(options.env ?? process.env);
  const log = options.log ?? connectorLog(errorStream, dataDir);
  const out = new Output(io.output);
  const since = Date.now();
  log.info("Connector started" + details({ grant: args.grant, gitSync: !args.noGitSync }));
  const diagnose = howToDiagnose(args.grant, dataDir);

  let connection: Connection;
  try {
    connection = await connectShim(args, dataDir, diagnose);
  } catch (error) {
    const why = redact(errorText(error) || "TokenShare couldn't open this plan.");
    log.warn("Couldn't open the plan" + details({ ms: Date.now() - since, why }));
    const queue = new EventQueue();
    const input = attachStdin(io.input, queue);
    try {
      await explain({ why, unopened: [], chat: false, queue, out, log });
    } catch (explainError) {
      if (!(explainError instanceof OutputClosed)) log.warn("Couldn't explain why the plan didn't open", explainError);
    } finally {
      input.close();
    }
    return 1;
  }

  log.info("Connected to the friend's computer" + details({ session: connection.sessionId, ms: Date.now() - since }));
  const input = attachStdin(io.input, connection.queue);
  const shim = new Shim(connection, out, log, { args, syncOptions: options.syncOptions }, diagnose, dataDir);
  let result: RunResult;
  try {
    result = await shim.run();
  } catch (error) {
    log.warn("The connector hit an unexpected error", error);
    result = { code: 1 };
  }
  let cleanup: Promise<void> | null = null;
  if (result.explain) {
    cleanup = shim.cleanUp(2500, 1000);
    try {
      await explain({
        why: result.explain.why,
        unopened: result.explain.unopened,
        chat: result.explain.chat,
        queue: connection.queue,
        out,
        log,
      });
    } catch (explainError) {
      if (!(explainError instanceof OutputClosed)) log.warn("Couldn't explain why the plan didn't open", explainError);
    } finally {
      input.close();
    }
    await cleanup;
  } else {
    input.close();
    await shim.cleanUp();
  }
  log.info("Connector finished" + details({ session: connection.sessionId, code: result.code, ms: Date.now() - since }));
  return result.code;
}

async function flushStream(stream: NodeJS.WritableStream): Promise<void> {
  await new Promise<void>((resolve) => {
    try {
      stream.write("", () => resolve());
    } catch {
      resolve();
    }
  });
}

/** The `tokenshare-shim` command itself. */
export async function main(
  argv: readonly string[] = process.argv.slice(2),
  io: ShimRunOptions["io"] = { input: process.stdin, output: process.stdout, error: process.stderr },
  extra: Omit<ShimRunOptions, "args" | "io"> = {},
): Promise<number> {
  let args: ShimArgs;
  try {
    args = parseArgs(argv);
  } catch (error) {
    const stream = io.error ?? process.stderr;
    stream.write(`[tokenshare-shim] ${errorText(error)}\n`);
    return 2;
  }
  const code = await runShim({ ...extra, args, io });
  await flushStream(io.output);
  return code;
}

const invokedDirectly = (() => {
  try {
    const here =
      typeof __filename === "string"
        ? __filename
        : fileURLToPath(import.meta.url);
    return !!process.argv[1] && resolve(process.argv[1]) === resolve(here);
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  main().then(
    (code) => {
      process.exitCode = code;
      try {
        process.stdin.destroy();
      } catch {
        // Already closed.
      }
      process.exit(code);
    },
    (error) => {
      process.stderr.write(`[tokenshare-shim] ${redact(errorText(error))}\n`);
      process.exit(1);
    },
  );
}
