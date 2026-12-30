// One friend's ACP session on the lender's computer: admit it, run the lender's tool in parallel
// worktrees, check the grant before every prompt, sync the project and record what it cost.
import { promises as fs } from "node:fs";
import { join } from "node:path";
import {
  errorReply,
  hideUnsharedFeatures,
  isShared,
  method as acpMethod,
  opensSession,
  PathMap,
  sessionId as acpSessionId,
} from "../acp/messages";
import { PICTURE_META, PictureReads, readPictureInside, type Picture } from "../acp/pictures";
import { AcpChildHandle } from "../acp/runner";
import type { Chats } from "../chats/store";
import type { ChatTurn } from "../chats/turn";
import { recipientOf } from "../domain/direct";
import { denyMessage, isLive, recordTurn } from "../domain/grant";
import { insertRecord, newUsageRecord } from "../domain/scoreboard";
import {
  chunksOf,
  copiesDir,
  isSessionId,
  lenderCopies,
  objectsOf,
  PackInbox,
  shadowRefName,
  SyncError,
  type GitChange,
  type LenderCopies,
} from "../git/sync";
import { details, silentLog, type Log } from "../log";
import type { History } from "../history/store";
import type { Channel, Network } from "../net/channel";
import type { Turns } from "../quota/turns";
import type { Store } from "../store";
import { findProgram, findTool } from "../tools";
import type { ActiveSession, BorrowedQuota, Grant, LocalProvider, SharedThread } from "../types";
import type { BlockedTry } from "../../src/types";
import { errorText, newSecret, randomHex, shortName, sleep, withTimeout } from "../util";
import {
  acpHello,
  borrowerFrame,
  MAX_ACP_LINE,
  MAX_HELLO_LINE,
  type AcpHello,
  type BorrowerFrame,
  type LenderFrame,
  type TurnTold,
} from "../wire";
import { admit, judgeNow, shareEnded, stopReason } from "./admit";
import { blockedFile, boxDir, boxEnv, claudeMeta, guardPrompt, guardWorks, hideCommands, makeBox, removeBox, stopOwnServer, type Guard } from "./box";
import { stopProcessesIn } from "../git/run";
import { chosenExtras, NO_EXTRAS, prepareExtras, type SessionExtras } from "./extras";
import type { LiveTurns } from "./live";
import { Meter, RAW_MESSAGE, type Charge, type Tally } from "./meter";
import { howItEnded, projectName, type Ending } from "./outcome";
import { TurnTrace } from "./trace";

const NOT_FOUND = -32601;
const REFUSED = -32029;
const PARSE_ERROR = -32700;
const INVALID_PARAMS = -32602;

/** Longer than it takes to notice that a friend's previous connection has dropped. */
const FOLDER_WAIT_MS = 40_000;
/** T3 Code gives up on opening a thread after 90 seconds; the first prompt waits for the rest. */
const OPENING_WAIT_MS = 20_000;
const DELETE_WAIT_MS = 5_000;
const HANDSHAKE_TIMEOUT_MS = 8_000;
/** A loaded page could otherwise leave many tool processes running from one friend. */
export const MAX_SESSIONS_PER_PEER = 8;
/** A friend who makes new identities would otherwise get the per-friend limit again each time. */
export const MAX_SESSIONS_PER_GRANT = 32;
const REVOKE_CHECK_MS = 500;
/** How often a running turn's cost goes into the history. */
const PROGRESS_MS = 1_000;
/** How long a tool gets to end a turn you stopped, before it is closed. */
const STOP_WAIT_MS = 8_000;
const STOPPED = "Your friend stopped this turn from their computer";
/** A message that takes longer than this to reach a friend is worth a line in the log. */
const SLOW_SEND_MS = 2_000;
/** How much a friend's computer may have waiting here before its session is closed. */
const MAX_HELD = 2 * MAX_ACP_LINE;
/** One running prompt per grant, so parallel prompts cannot spend past a tight budget at once. */
export const MAX_PROMPTS_PER_GRANT = 1;

type Json = Record<string, unknown>;

const objectOf = (value: unknown): Json | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : null;

function idKey(id: unknown): string | null {
  if (typeof id === "string") return `s:${id}`;
  if (typeof id === "number" && Number.isFinite(id)) return `n:${id}`;
  return null;
}

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const safeThreadKey = (id: string) => id.length > 0 && id.length <= 512 && !UNSAFE_KEYS.has(id);

const safeCount = (value: number): number =>
  Number.isFinite(value) && value > 0 ? Math.min(Math.floor(value), Number.MAX_SAFE_INTEGER) : 0;
const safeUsd = (value: number): number =>
  Number.isFinite(value) && value > 0 ? Math.min(value, 1_000_000) : 0;

/** How many prompts are running on each grant, shared by all connections to this lender. */
const promptSlots = new WeakMap<Store, Map<string, number>>();

function tryTakePromptSlot(store: Store, grantId: string): boolean {
  let grants = promptSlots.get(store);
  if (!grants) promptSlots.set(store, (grants = new Map()));
  const running = grants.get(grantId) ?? 0;
  if (running >= MAX_PROMPTS_PER_GRANT) return false;
  grants.set(grantId, running + 1);
  return true;
}

function releasePromptSlot(store: Store, grantId: string): void {
  const grants = promptSlots.get(store);
  if (!grants) return;
  const running = (grants.get(grantId) ?? 0) - 1;
  if (running > 0) grants.set(grantId, running);
  else grants.delete(grantId);
}

/** Sessions that are open, and when each has stopped its tool and charged its turns. */
const openSessions = new WeakMap<Store, Map<LenderSession, Promise<void>>>();

/** Ends every session before the app closes. A turn that is cut off still has to be charged. */
export async function closeSessions(store: Store, ms = 10_000): Promise<void> {
  const open = openSessions.get(store);
  if (!open?.size) return;
  for (const session of open.keys()) session.quit();
  await within(Promise.all(open.values()), ms, "Friends' sessions took too long to close");
}

/** Remembers the borrower's folder for a thread, so a later session/resume without `cwd` can map paths. */
const borrowerFolders = new WeakMap<Store, Map<string, string>>();

function rememberedBorrower(store: Store, name: string): string | undefined {
  return borrowerFolders.get(store)?.get(name);
}

function rememberBorrower(store: Store, name: string, folder: string | null): void {
  if (!folder) return;
  let folders = borrowerFolders.get(store);
  if (!folders) borrowerFolders.set(store, (folders = new Map()));
  folders.set(name, folder);
}

export interface LenderContext {
  store: Store;
  turns: Turns;
  /** This computer's id. Either this or `network` is needed. */
  me?: string;
  /** Used for this computer's id when `me` is not given. */
  network?: Network;
  log?: Log;
  /** The clock in milliseconds, for tests. */
  now?: () => number;
  /** Environment for finding and starting the tool and running git. */
  env?: NodeJS.ProcessEnv;
  /** The script that checks a friend's Claude before each tool call. Claude isn't lent without it. */
  guardScript?: string;
  /** For tests only: accept local and file remotes in project sync. */
  allowLocalRemotes?: boolean;
  openingWaitMs?: number;
  folderWaitMs?: number;
  deleteWaitMs?: number;
  handshakeTimeoutMs?: number;
  /** Asks the plan reader to check again soon, after a plan-share turn. */
  refreshSoon?: () => void;
  /** Told when a session starts or ends, so squad views can update. */
  sessionsChanged?: (grantId: string) => void | Promise<void>;
  stopWaitMs?: number;
  /** Keeps what happened for the lender to look back on. */
  history?: History;
  /** Keeps the chats of friends who share them. */
  chats?: Chats;
  /** The turns running now, so the lender can stop one. */
  live?: LiveTurns;
}

interface Opening {
  key: string;
  name: string;
}

interface Prompt {
  key: string;
  turnId: number;
  thread: string;
  name: string;
  tally: Tally;
  trace: TurnTrace;
  done: boolean;
  /** Its turn in the history. */
  past: string | null;
  /** Its turn in the chat, when they share it. */
  chat: ChatTurn | null;
  /** Its id among the running turns. */
  live: string;
  offLive: (() => void) | undefined;
  stoppedByYou: boolean;
  toldAt: number;
}

interface Pending {
  key: string;
  method: string;
  thread: string | null;
  name: string | null;
  startedAt: number;
  prompt?: Prompt;
}

class OpeningTimeout extends Error {}

async function within<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const expiry = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new OpeningTimeout(message)), ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([work, expiry]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

type AcpMessage = Json;

class LenderSession {
  readonly #store: Store;
  readonly #turns: Turns;
  readonly #me: string;
  readonly #log: Log;
  readonly #clock: () => number;
  readonly #context: LenderContext;
  readonly #channel: Channel;
  readonly #hello: AcpHello;
  readonly #grantId: string;
  readonly #provider: LocalProvider;
  readonly #peerId: string;
  readonly #borrowerName: string;
  readonly #initialQuota: BorrowedQuota;
  readonly #planShare: boolean;
  readonly #copiesApi: LenderCopies;
  /** The project being sent straight here: which one, and what has arrived of it. */
  #incoming: { id: number; project: string; sha256: boolean; inbox: PackInbox } | null = null;
  #packs: Promise<void> = Promise.resolve();
  #packsHeld = 0;
  readonly #copies = new Map<string, PathMap>();
  readonly #ownedNames = new Set<string>();
  readonly #opening: Opening[] = [];
  readonly #pending = new Map<string, Pending>();
  readonly #toolRequests = new Map<string, { name: string | null }>();
  readonly #promptByThread = new Map<string, Prompt>();
  readonly #synced = new Set<string>();
  /** What the friend calls each project, by copy. */
  readonly #projects = new Map<string, string | null>();
  /** Finished turns whose changes haven't gone back yet, by copy. */
  readonly #unreturned = new Map<string, string>();
  readonly #reads = new PictureReads();
  #stopTimer: NodeJS.Timeout | undefined;
  #blockedRead = 0;
  #readingBlocked: Promise<void> = Promise.resolve();
  readonly #newNames: string[] = [];
  readonly #meter = new Meter();
  readonly #box: string;
  #guard: Guard | null = null;
  #extras: SessionExtras = NO_EXTRAS;
  /** Their version takes back commits and pushes, not only files. */
  #gitWorks = false;
  #stopServer: (() => Promise<void>) | null = null;
  #newNameSeq = 0;
  #child: AcpChildHandle | null = null;
  #pump: Promise<void> | null = null;
  #work: Promise<void> = Promise.resolve();
  #sendChain: Promise<void> = Promise.resolve();
  #wakeLoop: (() => void) | null = null;
  #revokeCheck: NodeJS.Timeout | undefined;
  #held = 0;
  #loopStopped = false;
  #closing = false;
  #cleanupStarted = false;
  /** Why the session is over, for the log. The first reason is the real one. */
  #ending: string | null = null;
  #endedBy: Ending = "tool";
  #unsent = 0;
  #turnCount = 0;
  #charged = 0;
  readonly #openedAt = Date.now();

  constructor(
    channel: Channel,
    context: LenderContext,
    me: string,
    values: {
      hello: AcpHello;
      grantId: string;
      provider: LocalProvider;
      quota: BorrowedQuota;
      planShare: boolean;
      borrowerName: string;
    },
  ) {
    this.#channel = channel;
    this.#context = context;
    this.#store = context.store;
    this.#turns = context.turns;
    this.#me = me;
    this.#log = context.log ?? silentLog;
    this.#clock = context.now ?? Date.now;
    this.#hello = values.hello;
    this.#grantId = values.grantId;
    this.#provider = values.provider;
    this.#peerId = channel.peerId;
    this.#borrowerName = values.borrowerName;
    this.#initialQuota = values.quota;
    this.#planShare = values.planShare;
    this.#box = boxDir(this.#store.dataDir, this.#hello.sessionId);
    this.#copiesApi = lenderCopies(this.#store.dataDir, this.#hello.sessionId, {
      log: this.#log,
      env: context.env,
      allowLocalRemotes: context.allowLocalRemotes,
      peer: this.#peerId,
    });
  }

  #note(what: string, fields: Parameters<typeof details>[0] = {}): string {
    return what + details({ session: this.#hello.sessionId, ...fields });
  }

  #endBecause(why: string, by: Ending = "tool"): void {
    if (this.#ending !== null) return;
    this.#ending = why;
    this.#endedBy = by;
  }

  /** What the history says about a turn in this copy. */
  #aboutTurn(name: string, model: string | null) {
    const grant = this.#liveGrant();
    return {
      at: this.#clock(),
      who: this.#peerId,
      name: (grant && !grant.direct && grant.borrowerName) || this.#borrowerName,
      grantId: this.#grantId,
      providerId: this.#provider.id,
      tool: this.#provider.displayName,
      project: this.#projects.get(name) ?? null,
      model,
    };
  }

  #noteBlocked(name: string, kind: BlockedTry["kind"], count: number): void {
    const { at, who, name: friend, tool, project } = this.#aboutTurn(name, null);
    if (count > 0) this.#context.history?.blocked({ at, who, name: friend, tool, project, kind, count });
  }

  /** Takes in what the guard has blocked since last time. */
  #readBlocked(name: string): Promise<void> {
    if (!this.#guard || !this.#context.history) return Promise.resolve();
    return (this.#readingBlocked = this.#readingBlocked.then(async () => {
      const raw = await fs.readFile(blockedFile(this.#box), "utf8").catch(() => "");
      const lines = raw.slice(this.#blockedRead).split("\n").slice(0, -1);
      this.#blockedRead += lines.reduce((sum, line) => sum + line.length + 1, 0);
      const counts = new Map<BlockedTry["kind"], number>();
      for (const line of lines) {
        const kind = /"kind":"(file|command|mention|tool|unreadable)"/.exec(line)?.[1] as BlockedTry["kind"] | undefined;
        if (kind) counts.set(kind, (counts.get(kind) ?? 0) + 1);
      }
      for (const [kind, count] of counts) this.#noteBlocked(name, kind, count);
    }));
  }

  async run(): Promise<void> {
    const startFolder = copiesDir(this.#store.dataDir);
    try {
      await fs.mkdir(startFolder, { recursive: true });
    } catch (error) {
      this.#endBecause("the project copy folder couldn't be made");
      this.#log.error("Couldn't make the project copy folder", error);
      await this.#send(this.#toolProblem("wouldn't start")).catch(() => {});
      return;
    }
    const launch = findTool(this.#provider, {
      dataDir: this.#store.dataDir,
      env: this.#context.env,
      log: this.#log,
    });
    if (!launch) {
      this.#endBecause("the tool isn't set up");
      this.#log.warn(this.#note(`${this.#provider.displayName} isn't set up`));
      await this.#send(this.#toolProblem("isn't set up")).catch(() => {});
      return;
    }
    const { kind } = this.#provider;
    if (kind === "claudeCode") {
      const node = findProgram("node", { env: this.#context.env });
      const guard = node && this.#context.guardScript ? { node, script: this.#context.guardScript } : null;
      if (!guardWorks(guard)) {
        this.#endBecause("nothing could keep the session inside the project");
        this.#log.error(this.#note("Claude isn't lent without its guard", { node, script: this.#context.guardScript }));
        await this.#send(this.#toolProblem("can't be kept to your project")).catch(() => {});
        return;
      }
      this.#guard = guard;
    }
    try {
      await makeBox(this.#box, this.#borrowerName, this.#context.env ?? process.env);
      const env = boxEnv(this.#context.env ?? process.env, this.#box, kind);
      if (this.#guard) {
        // Going without them is better than not starting.
        this.#extras = await prepareExtras(this.#context.env ?? process.env, chosenExtras(this.#store.state, this.#liveGrant(), this.#peerId), this.#box).catch(
          (error) => {
            this.#log.warn(this.#note("Couldn't share skills with this session"), error);
            return NO_EXTRAS;
          },
        );
        this.#log.info(this.#note("Shared skills and connectors", { names: this.#extras.names.join(", ") || "none" }));
      }
      if (kind === "openCode") this.#stopServer = () => stopOwnServer(launch, this.#box, env);
      this.#child = await AcpChildHandle.spawn(launch, startFolder, {
        log: this.#log,
        env,
      });
    } catch (error) {
      this.#endBecause("the tool wouldn't start");
      this.#log.error(`Couldn't start ${this.#provider.displayName}`, error);
      await this.#send(this.#toolProblem("wouldn't start")).catch(() => {});
      return;
    }
    this.#log.info(
      `Started session ${this.#hello.sessionId} for '${this.#borrowerName}' on '${this.#provider.displayName}'` +
        details({ grant: this.#grantId, peer: this.#peerId.slice(0, 10), pid: this.#child.pid, relayed: this.#channel.isRelayed() }),
    );
    await this.#send({ type: "ready", sessionId: this.#hello.sessionId, quota: this.#initialQuota, direct: true });
    this.#pump = this.#pumpChild();
    this.#revokeCheck = setInterval(() => this.#stopIfRevoked(), REVOKE_CHECK_MS);
    this.#revokeCheck.unref?.();
    await this.#readBorrower();
  }

  /**
   * Revoking a code, pausing sharing, expiring a grant, or disabling the provider also stops a turn
   * that is already running. An idle connection stays up, so its next prompt is answered with the reason.
   */
  #stopIfRevoked(): void {
    if (this.#promptByThread.size === 0) return;
    const stop = stopReason(this.#judgeContext(), this.#liveGrant(), this.#peerId, this.#provider.id, this.#clock());
    if (!stop) return;
    clearInterval(this.#revokeCheck);
    this.#endBecause(stop.why, "shareEnded");
    void this.#send(stop.frame).catch(() => {});
    this.#stopLoop();
  }

  /** The lender pressed stop. The tool is asked first, and closed if it doesn't listen. */
  #stopTurn(prompt: Prompt): boolean {
    if (prompt.done || this.#closing) return false;
    if (prompt.stoppedByYou) return true;
    prompt.stoppedByYou = true;
    this.#log.info(this.#note("You stopped a friend's turn", { thread: prompt.thread }));
    void this.#sendToChild({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: prompt.thread } });
    this.#stopTimer = setTimeout(() => {
      if (prompt.done || this.#closing) return;
      this.#endBecause("you stopped a turn and the tool didn't end it", "stoppedByYou");
      void this.#send({ type: "error", message: `${STOPPED}.` }).catch(() => {});
      this.#stopLoop();
    }, this.#context.stopWaitMs ?? STOP_WAIT_MS);
    this.#stopTimer.unref?.();
    return true;
  }

  /** Whether what they do may be kept: their app told them, and they haven't said no since. */
  #sharesChats(): boolean {
    return !!this.#hello.chats && this.#context.chats?.allows(this.#peerId) === true;
  }

  async #startChat(prompt: Prompt, parts: unknown): Promise<void> {
    if (!this.#sharesChats()) return;
    const { name, tool, project, model } = this.#aboutTurn(prompt.name, this.#meter.modelOf(prompt.thread) ?? null);
    const roots = [this.#copyRoot(prompt.name), this.#box, this.#copies.get(prompt.name)?.borrower];
    try {
      prompt.chat = await this.#context.chats!.begin({ who: this.#peerId, thread: prompt.thread, name, tool, project, model, turnId: prompt.live, roots, prompt: parts });
    } catch {
      // Without what went wrong, which could have some of the chat in it.
      this.#log.warn(this.#note("Couldn't keep a friend's chat"));
    }
  }

  /** Passes what the tool did on to the chat, with the pictures it looked at. */
  async #noteStep(thread: string, message: AcpMessage): Promise<void> {
    const prompt = this.#promptByThread.get(thread);
    const read = this.#reads.observe(message);
    const update = objectOf(objectOf(message.params)?.update);
    const keeps = !!prompt?.chat && this.#sharesChats();
    let pictures: Picture[] = read?.pictures ?? [];
    const name = prompt?.name ?? this.#folderOf(thread);
    if (read?.path && !pictures.length && name && (keeps || this.#hello.chats)) {
      // Now, since the file can change later and this copy of the project goes away.
      const picture = await readPictureInside(this.#copyRoot(name), read.path);
      if (picture) {
        pictures = [picture];
        // It isn't on their computer before the turn ends, so their connector gets it from here.
        if (update && this.#hello.chats) update._meta = { ...objectOf(update._meta), [PICTURE_META]: picture.data.toString("base64") };
      }
    }
    if (!prompt || !keeps) return;
    prompt.chat!.observe(message, pictures);
    if (update?.status === "failed" || update?.status === "completed") this.#context.live?.step(prompt.live, update.status === "failed");
  }

  async closeLocal(): Promise<void> {
    if (this.#cleanupStarted) return;
    this.#cleanupStarted = true;
    this.#endBecause("unknown");
    this.#log.info(this.#note("Session closing", { why: this.#ending, unsent: this.#unsent, runningTurns: this.#promptByThread.size }));
    clearInterval(this.#revokeCheck);
    clearTimeout(this.#stopTimer);
    this.#closing = true;
    this.#loopStopped = true;
    this.#wakeLoop?.();
    this.#wakeLoop = null;

    if (this.#child) {
      await this.#child.stop().catch((error) => this.#log.warn("Couldn't stop the tool", error));
    }
    await this.#stopServer?.().catch((error) => this.#log.warn("Couldn't stop a session's OpenCode server", error));
    // Abort a download or push now that the tool is gone, so it cannot keep a folder open.
    const closingCopies = this.#copiesApi.close().catch((error) => {
      this.#log.warn("Couldn't remove a project copy", error);
    });
    if (this.#pump) {
      await within(this.#pump, 3_000, "The tool didn't finish reading").catch(() => {});
    }
    await within(this.#work.catch(() => {}), 3_000, "Pending work didn't finish").catch(() => {});
    await within(this.#packs.catch(() => {}), 3_000, "Pending packs didn't finish").catch(() => {});
    await this.#incoming?.inbox.drop();
    // A turn cut off by a crash or a closed connection still pays for what it streamed.
    for (const pending of [...this.#pending.values()]) {
      if (pending.prompt) await this.#finishPrompt(pending.prompt, null, false);
    }
    this.#pending.clear();
    if (this.#endedBy === "connection") {
      for (const past of this.#unreturned.values()) this.#context.history?.amendTurn(past, "notSentBack");
    }
    await this.#readingBlocked;
    await within(this.#sendChain, 2_000, "Pending sends didn't finish").catch(() => {});
    await closingCopies;
    await removeBox(this.#box, stopProcessesIn).catch((error) => this.#log.warn("Couldn't remove a session's temporary files", error));
    for (const name of this.#ownedNames) this.#store.foldersInUse.delete(name);
    this.#ownedNames.clear();
    this.#log.info(
      this.#note("Session ended", {
        why: this.#ending,
        ms: Date.now() - this.#openedAt,
        turns: this.#turnCount,
        usd: this.#charged.toFixed(4),
      }),
    );
  }

  /** Deletes this session's shadow ref on the shared remote after the folders and session are freed. */
  async deleteRemote(): Promise<void> {
    const ms = this.#context.deleteWaitMs ?? DELETE_WAIT_MS;
    const removal = this.#copiesApi.deleteRemoteSnapshot().catch((error) => {
      this.#log.warn("Couldn't remove the snapshot from the remote", error);
    });
    await within(removal, ms, "The snapshot is still being removed").catch((error) =>
      this.#log.warn("Couldn't remove the snapshot from the remote", error),
    );
  }

  async #send(frame: LenderFrame): Promise<void> {
    if (this.#closing) return;
    const since = Date.now();
    this.#unsent++;
    const next = this.#sendChain.then(() => this.#channel.send(frame));
    this.#sendChain = next.catch(() => {});
    try {
      await next;
    } finally {
      this.#unsent--;
      const ms = Date.now() - since;
      if (ms > SLOW_SEND_MS) {
        this.#log.warn(this.#note("Sending to a friend's computer was slow", { frame: frame.type, ms, unsent: this.#unsent }));
      }
    }
  }

  #toolProblem(what: string, detail?: string | null): LenderFrame {
    const extra = detail && detail.trim() ? ` ${detail.trim().slice(0, 300)}.` : "";
    return {
      type: "error",
      message:
        `${this.#provider.displayName} ${what} on your friend's computer.${extra}` +
        " Ask them to open Settings in TokenShare and press Set up and test.",
    };
  }

  /** TokenShare is closing on this computer. */
  quit(): void {
    this.#endBecause("TokenShare was closed here", "connection");
    this.#stopLoop();
  }

  #stopLoop(): void {
    this.#loopStopped = true;
    this.#wakeLoop?.();
    this.#wakeLoop = null;
  }

  async #readBorrower(): Promise<void> {
    let receive: Promise<{ ok: true; value: unknown } | { ok: false; error: unknown }> | null = null;
    while (!this.#loopStopped && !this.#closing) {
      if (!receive) {
        receive = this.#channel.receive(MAX_ACP_LINE).then(
          (value) => ({ ok: true as const, value }),
          (error) => ({ ok: false as const, error }),
        );
      }
      const next = await Promise.race([
        receive,
        new Promise<{ wake: true }>((resolve) => {
          this.#wakeLoop = () => resolve({ wake: true });
        }),
      ]);
      this.#wakeLoop = null;
      if (this.#loopStopped || this.#closing) break;
      if ("wake" in next) continue;
      receive = null;
      if (!next.ok) {
        this.#endBecause(`the connection to the friend was lost (${errorText(next.error)})`, "connection");
        this.#log.warn("Couldn't read from a friend's computer", next.error);
        break;
      }
      if (next.value === null) {
        this.#endBecause("the friend's computer disconnected", "connection");
        break;
      }
      const parsed = borrowerFrame.safeParse(next.value);
      if (!parsed.success) {
        this.#log.warn(this.#note("A friend's computer sent a frame this version doesn't know"));
        this.#enqueue(() => this.#send({ type: "error", message: "TokenShare couldn't understand that message." }));
        continue;
      }
      const frame = parsed.data;
      if (frame.type === "close") {
        this.#endBecause("the friend's T3 Code closed the session", "chatClosed");
        break;
      }
      // Beside the queue: a project can take a while, and other threads go on.
      if (frame.type === "projectAsk" || frame.type === "pack") {
        const size = 256 + (frame.type === "pack" ? frame.data.length : 0);
        if ((this.#packsHeld += size) > MAX_HELD) {
          this.#endBecause("the friend's computer sent too much at once");
          this.#log.warn("A friend's computer sent more of a project than this one can hold");
          break;
        }
        this.#packs = this.#packs
          .then(() => (this.#closing ? undefined : this.#takeProject(frame)))
          .catch((error) => this.#log.warn(this.#note("Couldn't answer about a friend's project"), error))
          .finally(() => (this.#packsHeld -= size));
        continue;
      }
      const size = 256 + (frame.type === "acpJsonRpc" ? frame.line.length : 0);
      if ((this.#held += size) > MAX_HELD) {
        this.#endBecause("the friend's computer sent too much at once");
        this.#log.warn("A friend's computer sent more than this one can hold");
        break;
      }
      this.#enqueue(() => {
        this.#held -= size;
        return this.#handleBorrowerFrame(frame);
      });
    }
  }

  #enqueue(task: () => Promise<void>): void {
    this.#work = this.#work
      .then(async () => {
        if (this.#closing || this.#loopStopped) return;
        await task();
      })
      .catch((error) => {
        if (this.#closing) return;
        this.#log.warn("A request from a friend's computer failed", error);
        return this.#send({ type: "error", message: "TokenShare couldn't finish that request. Try again." }).catch(
          () => {},
        );
      });
  }

  async #handleBorrowerFrame(frame: BorrowerFrame): Promise<void> {
    switch (frame.type) {
      case "syncBeforePrompt":
        await this.#send(await this.#timedSync("Project download", frame.acpSessionId, () => this.#syncBefore(frame)));
        break;
      case "syncAfterPrompt":
        await this.#send(await this.#timedSync("Sending changes back", frame.acpSessionId, () => this.#syncAfter(frame)));
        break;
      case "acpJsonRpc":
        await this.#handleAcp(frame.line, frame.subfolder);
        break;
      case "close":
        this.#stopLoop();
        break;
    }
  }

  async #timedSync(what: string, thread: string | null, sync: () => Promise<LenderFrame>): Promise<LenderFrame> {
    const since = Date.now();
    const answer = await sync();
    if (answer.type !== "syncAck") return answer;
    const fields = { thread, ok: answer.ok, ms: Date.now() - since, error: answer.error };
    // Without a commit the turn changed nothing inside the project copy.
    const changed = what === "Sending changes back" && answer.ok ? { changed: answer.newCommitOid !== null } : {};
    const line = this.#note(what, { ...fields, ...changed });
    if (answer.ok) this.#log.info(line);
    else this.#log.warn(line);
    return answer;
  }

  #liveGrant(): Grant | undefined {
    return this.#store.state.issuedGrants.find((grant) => grant.id === this.#grantId);
  }

  #currentQuota(): BorrowedQuota | null {
    const grant = this.#liveGrant();
    if (!grant) return null;
    return judgeNow(this.#judgeContext(), grant, this.#clock()).quota;
  }

  #judgeContext() {
    return { store: this.#store, turns: this.#turns };
  }

  #reasonToRefuse(): string | null {
    const grant = this.#liveGrant();
    if (shareEnded(this.#store.state, grant, this.#peerId) || !grant) return "Your friend has stopped sharing this with you.";
    const judged = judgeNow(this.#judgeContext(), grant, this.#clock());
    if (!judged.decision.allowed) return denyMessage(judged.decision.reason);
    return null;
  }

  /** Opened through this share, or by the same person through another share of the same tool. */
  #ownsThread(thread: SharedThread): boolean {
    if (thread.peerId !== undefined && thread.peerId !== this.#peerId) return false;
    if (thread.grantId === this.#grantId) return true;
    const { issuedGrants } = this.#store.state;
    const from = issuedGrants.find((one) => one.id === thread.grantId);
    return !!thread.peerId && !!from?.direct && !!this.#liveGrant()?.direct && from.localProviderId === this.#provider.id;
  }

  #folderOf(thread: string): string | null {
    if (!thread || thread.length > 512 || !Object.hasOwn(this.#store.state.sharedThreads, thread)) return null;
    const found = this.#store.state.sharedThreads[thread];
    if (!this.#ownsThread(found) || !isSessionId(found.folder)) return null;
    return found.folder;
  }

  #copyRoot(name: string): string {
    return join(copiesDir(this.#store.dataDir), name);
  }

  #pathMapFor(name: string, folder: string): PathMap {
    const previous = this.#copies.get(name);
    const borrower = previous?.borrower ?? rememberedBorrower(this.#store, name);
    return new PathMap(folder, { lenderRoot: this.#copyRoot(name), borrower: borrower ?? undefined });
  }

  #rememberPathMap(name: string, paths: PathMap): void {
    this.#copies.set(name, paths);
    rememberBorrower(this.#store, name, paths.borrower);
  }

  #generateName(): string {
    for (;;) {
      const seq = this.#newNameSeq++;
      const suffix = seq === 0 ? "" : `-${seq + 1}`;
      let base = this.#hello.sessionId;
      if (base.length + suffix.length > 64) base = base.slice(0, 64 - suffix.length).replace(/-+$/, "");
      if (!base) base = `sess-${randomHex(4)}`;
      const name = `${base}${suffix}`;
      if (!isSessionId(name)) continue;
      if (this.#copies.has(name) || this.#store.foldersInUse.has(name)) continue;
      if (this.#newNames.includes(name)) continue;
      return name;
    }
  }

  #reserveNewName(): string {
    const name = this.#generateName();
    this.#newNames.push(name);
    return name;
  }

  #nextNewName(): string {
    const queued = this.#newNames.shift();
    if (queued) return queued;
    return this.#generateName();
  }

  #nameForThread(thread: string): string {
    const folder = this.#folderOf(thread);
    if (!folder) throw new Error("This thread isn't available any more. Start a new one.");
    return folder;
  }

  async #takeCopy(name: string): Promise<PathMap> {
    if (!isSessionId(name)) throw new Error("invalid session id");
    const existing = this.#copies.get(name);
    if (existing) return existing;
    const wait = this.#context.folderWaitMs ?? FOLDER_WAIT_MS;
    const deadline = Date.now() + wait;
    for (;;) {
      if (this.#closing) throw new Error("This session has ended.");
      if (!this.#store.foldersInUse.has(name)) {
        this.#store.foldersInUse.add(name);
        this.#ownedNames.add(name);
        break;
      }
      if (Date.now() >= deadline) {
        throw new Error("This thread is still open somewhere else. Close it there, then try again.");
      }
      await sleep(Math.min(200, Math.max(1, deadline - Date.now())));
    }
    const root = this.#copyRoot(name);
    const paths = new PathMap(root, { borrower: rememberedBorrower(this.#store, name) });
    this.#copies.set(name, paths);
    return paths;
  }

  #releaseCopy(name: string): void {
    this.#copies.delete(name);
    this.#ownedNames.delete(name);
    this.#store.foldersInUse.delete(name);
  }

  #forgetOpening(key: string): void {
    const at = this.#opening.findIndex((entry) => entry.key === key);
    if (at >= 0) this.#opening.splice(at, 1);
  }

  async #rememberNewThread(key: string, threadId: string): Promise<void> {
    const at = this.#opening.findIndex((entry) => entry.key === key);
    if (at < 0) return;
    const entry = this.#opening.splice(at, 1)[0];
    if (!safeThreadKey(threadId)) return;
    const state = this.#store.state;
    const now = this.#clock();
    for (const id of Object.keys(state.sharedThreads)) {
      const shared = state.sharedThreads[id];
      const grant = state.issuedGrants.find((one) => one.id === shared.grantId);
      // Revoked and expired grants must not keep their threads on this computer.
      if (grant && isLive(grant, now)) continue;
      // Unless the same person has another share of the tool to carry on with.
      const carriesOn =
        !!shared.peerId &&
        !!grant?.direct &&
        state.issuedGrants.some(
          (one) =>
            isLive(one, now) &&
            one.localProviderId === grant.localProviderId &&
            recipientOf(one, shared.peerId!)?.answer === "accepted",
        );
      if (!carriesOn) delete state.sharedThreads[id];
    }
    Object.defineProperty(state.sharedThreads, threadId, {
      value: { grantId: this.#grantId, folder: entry.name, peerId: this.#peerId },
      enumerable: true,
      writable: true,
      configurable: true,
    });
    await this.#saveState("a new thread");
  }

  async #saveState(what: string): Promise<void> {
    try {
      await this.#store.save();
    } catch (error) {
      this.#log.warn(`Couldn't save ${what}`, error);
    }
  }

  /** Says what is here of a project, and takes in the rest. */
  async #takeProject(frame: Extract<BorrowerFrame, { type: "projectAsk" | "pack" }>): Promise<void> {
    if (frame.type === "projectAsk") {
      await this.#incoming?.inbox.drop();
      const inbox = new PackInbox((total) => this.#copiesApi.packFolder(total));
      this.#incoming = { id: frame.id, project: frame.project, sha256: frame.sha256, inbox };
      return this.#send({ type: "projectHave", id: frame.id, oids: await this.#copiesApi.known(frame.project) });
    }
    const incoming = this.#incoming;
    // What is left of one that already went wrong.
    if (incoming?.id !== frame.id) return;
    const since = Date.now();
    try {
      const { got, file } = await incoming.inbox.add(frame.total, Buffer.from(frame.data, "base64"));
      if (!file) return await this.#send({ type: "packAck", id: frame.id, got });
      this.#incoming = null;
      await this.#copiesApi.receive(incoming.project, incoming.sha256, file);
      this.#log.info(this.#note("Took in a friend's project", { bytes: frame.total, ms: Date.now() - since }));
      await this.#send({ type: "packDone", id: frame.id, error: null });
    } catch (error) {
      this.#incoming = null;
      await incoming.inbox.drop();
      this.#log.warn(this.#note("Couldn't take in a friend's project"), error);
      const why = error instanceof SyncError ? error.message : "the project couldn't be saved on your friend's computer";
      await this.#send({ type: "packDone", id: frame.id, error: why.slice(0, 1000) });
    }
  }

  /** Sends the commits a turn made straight back, ahead of the answer that names them. */
  async #sendBack(name: string, oids: string[], onFirstChunk?: () => void): Promise<boolean> {
    const pack = await this.#copiesApi.packBack(name, oids);
    if (!pack) return false;
    let sent = false;
    try {
      for await (const chunk of chunksOf(pack.path)) {
        if (this.#closing) return sent;
        if (!sent) {
          sent = true;
          onFirstChunk?.();
        }
        await this.#send({ type: "pack", total: pack.size, data: chunk.toString("base64") });
      }
      return sent;
    } finally {
      await pack.remove();
    }
  }

  async #syncBefore(frame: Extract<BorrowerFrame, { type: "syncBeforePrompt" }>): Promise<LenderFrame> {
    const expected = shadowRefName(this.#hello.sessionId);
    if (frame.shadowRef !== expected) {
      return { type: "syncAck", ok: false, newCommitOid: null, error: "This snapshot doesn't belong to this session." };
    }
    let name: string;
    try {
      name = frame.acpSessionId === null ? this.#reserveNewName() : this.#nameForThread(frame.acpSessionId);
    } catch (error) {
      return { type: "syncAck", ok: false, newCommitOid: null, error: errorText(error) };
    }
    const opening = !this.#copies.has(name);
    this.#projects.set(name, projectName(frame.gitRemoteUrl) ?? (shortName(frame.direct?.name ?? "") || null));
    this.#gitWorks = !!frame.git;
    let tookCopy = false;
    try {
      await this.#takeCopy(name);
      tookCopy = true;
      const download = this.#copiesApi.prepare({
        name,
        remoteUrl: frame.gitRemoteUrl,
        shadowRef: expected,
        commit: frame.commitOid,
        direct: frame.direct,
        // Commits need a name on them, even from someone who never told git theirs.
        git: frame.git && { ...frame.git, name: frame.git.name || this.#borrowerName || "TokenShare", email: frame.git.email || "friend@tokenshare.local" },
      });
      if (opening) {
        try {
          await within(download, this.#context.openingWaitMs ?? OPENING_WAIT_MS, "the project is still downloading");
        } catch (error) {
          if (error instanceof OpeningTimeout) {
            // The download keeps going; the first prompt waits for it instead of starting over.
            this.#synced.add(name);
            download.catch(() => {});
            return { type: "syncAck", ok: false, newCommitOid: null, error: error.message };
          }
          throw error;
        }
      } else {
        await download;
      }
      this.#synced.add(name);
      return { type: "syncAck", ok: true, newCommitOid: null, error: null };
    } catch (error) {
      if (tookCopy && opening && !this.#unreturned.has(name)) {
        const queued = this.#newNames.indexOf(name);
        if (queued >= 0) this.#newNames.splice(queued, 1);
        this.#releaseCopy(name);
      }
      const why = error instanceof SyncError ? error.message : errorText(error);
      // Before the first message of a thread, there is no turn yet that this could have stopped.
      if (frame.acpSessionId !== null && !this.#closing) {
        this.#context.history?.failedStart(this.#aboutTurn(name, this.#meter.modelOf(frame.acpSessionId) ?? null), "repo");
      }
      return { type: "syncAck", ok: false, newCommitOid: null, error: why };
    }
  }

  async #syncAfter(frame: Extract<BorrowerFrame, { type: "syncAfterPrompt" }>): Promise<LenderFrame> {
    const expected = shadowRefName(this.#hello.sessionId);
    if (frame.shadowRef !== expected) {
      return { type: "syncAck", ok: false, newCommitOid: null, error: "This snapshot doesn't belong to this session." };
    }
    let name: string;
    try {
      name = frame.acpSessionId === null ? this.#hello.sessionId : this.#nameForThread(frame.acpSessionId);
    } catch (error) {
      return { type: "syncAck", ok: false, newCommitOid: null, error: errorText(error) };
    }
    if (!this.#synced.has(name)) {
      return { type: "syncAck", ok: false, newCommitOid: null, error: "The project hasn't been synced yet." };
    }
    if (!this.#copies.has(name)) return { type: "syncAck", ok: true, newCommitOid: null, error: null };
    const past = this.#unreturned.get(name);
    this.#unreturned.delete(name);
    try {
      const oid = await this.#copiesApi.commit(name);
      let git: GitChange | null = null;
      let sentAny = false;
      try {
        git = await this.#copiesApi.history(name);
        await this.#sendBack(name, [...(oid ? [oid] : []), ...(git ? objectsOf(git) : [])], () => {
          sentAny = true;
        });
      } catch (error) {
        // Only retry the snapshot alone if nothing was sent yet; a second pack on the same stream corrupts it.
        if (oid && !sentAny) {
          const retried = await this.#sendBack(name, [oid], () => {
            sentAny = true;
          }).catch(() => false);
          if (retried) {
            return { type: "syncAck", ok: true, newCommitOid: oid, error: `your friend's Claude's commits and pushes couldn't be sent back (${errorText(error)})` };
          }
        }
        if (past) this.#context.history?.amendTurn(past, "notSentBack");
        return { type: "syncAck", ok: false, newCommitOid: null, error: `your friend's changes couldn't be sent back (${errorText(error)})` };
      }
      if (git) this.#log.info(this.#note("Sending what was done in git", { branches: git.branches.length, tags: git.tags.length, pushes: git.pushes.length, unfinished: git.head === null }));
      return { type: "syncAck", ok: true, newCommitOid: oid, error: null, git };
    } catch (error) {
      if (past) this.#context.history?.amendTurn(past, "notSentBack");
      const why = error instanceof SyncError ? error.message : errorText(error);
      return { type: "syncAck", ok: false, newCommitOid: null, error: why };
    }
  }

  async #replyAcp(message: Json): Promise<void> {
    await this.#send({ type: "acpJsonRpc", line: JSON.stringify(message) });
  }

  async #refuseRequest(message: Json, code: number, why: string): Promise<void> {
    const id = Object.hasOwn(message, "id") ? message.id : null;
    this.#log.warn(this.#note("Refused a friend's request", { method: acpMethod(message), why }));
    await this.#replyAcp(errorReply(id, code, why));
    if (code === REFUSED) {
      const quota = this.#currentQuota();
      if (quota) await this.#send({ type: "quotaUpdate", quota });
    }
  }

  async #sendToChild(message: Json): Promise<boolean> {
    if (!this.#child) return false;
    try {
      await this.#child.sendLine(JSON.stringify(message));
      return true;
    } catch (error) {
      if (!this.#closing) {
        this.#endBecause("the tool stopped taking input");
        this.#log.error(`Couldn't write to ${this.#provider.displayName}`, error);
        await this.#send(this.#toolProblem("stopped working")).catch(() => {});
      }
      this.#stopLoop();
      return false;
    }
  }

  async #handleAcp(line: string, subfolder: string | null): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      await this.#replyAcp(errorReply(null, PARSE_ERROR, "TokenShare couldn't read that message."));
      return;
    }
    const message = objectOf(parsed);
    if (!message) {
      await this.#replyAcp(errorReply(null, PARSE_ERROR, "TokenShare couldn't read that message."));
      return;
    }
    const method = acpMethod(message);
    if (method === undefined) {
      await this.#forwardResponse(message);
      return;
    }
    if (!isShared(method)) {
      await this.#refuseRequest(message, NOT_FOUND, `${method} isn't available on a shared plan.`);
      return;
    }
    const thread = acpSessionId(message) ?? null;
    if (thread !== null && !this.#folderOf(thread)) {
      await this.#refuseRequest(message, REFUSED, "This thread isn't available any more. Start a new one.");
      return;
    }
    const key = idKey(message.id);
    // Reusing the id of an unanswered request would hide its answer, and with it a turn's cost.
    if (key && this.#pending.has(key)) {
      await this.#refuseRequest(message, INVALID_PARAMS, "That request id is still waiting for its answer.");
      return;
    }
    let prompt: Prompt | undefined;
    if (method === "session/prompt") {
      if (thread === null) {
        await this.#refuseRequest(message, REFUSED, "This thread isn't available any more. Start a new one.");
        return;
      }
      if (!key) {
        await this.#replyAcp(errorReply(message.id ?? null, INVALID_PARAMS, "A prompt needs an id."));
        return;
      }
      const why = this.#reasonToRefuse();
      if (why) {
        await this.#refuseRequest(message, REFUSED, why);
        return;
      }
      if (!tryTakePromptSlot(this.#store, this.#grantId)) {
        await this.#refuseRequest(
          message,
          REFUSED,
          "Your friend's computer is still working on your last message. Wait for it to finish.",
        );
        return;
      }
      const grant = this.#liveGrant();
      if (!grant) {
        releasePromptSlot(this.#store, this.#grantId);
        await this.#refuseRequest(message, REFUSED, "Your friend has stopped sharing this plan with you.");
        return;
      }
      const name = this.#folderOf(thread);
      if (!name) {
        releasePromptSlot(this.#store, this.#grantId);
        await this.#refuseRequest(message, REFUSED, "This thread isn't available any more. Start a new one.");
        return;
      }
      const turnId = this.#turns.startTurn(grant, this.#clock());
      const parts = objectOf(message.params)?.prompt;
      const texts = Array.isArray(parts) ? parts.map((part) => objectOf(part)?.text) : [];
      const trace = new TurnTrace(
        this.#log,
        {
          session: this.#hello.sessionId,
          turn: ++this.#turnCount,
          friend: this.#borrowerName,
          grant: this.#grantId,
          thread,
          root: this.#copyRoot(name),
          model: this.#meter.modelOf(thread),
          promptChars: texts.reduce<number>((sum, text) => sum + (typeof text === "string" ? text.length : 0), 0),
          promptParts: texts.length,
        },
        () => this.#unsent,
      );
      const past = this.#context.history?.startTurn(this.#aboutTurn(name, this.#meter.modelOf(thread) ?? null)) ?? null;
      const started: Prompt = {
        key, turnId, thread, name, tally: { streamed: null }, trace, done: false, past, chat: null, live: past ?? newSecret(), offLive: undefined, stoppedByYou: false, toldAt: 0,
      };
      const { at, who, name: friend, grantId, providerId, tool, project } = this.#aboutTurn(name, null);
      started.offLive = this.#context.live?.add({ id: started.live, at, who, name: friend, grantId, providerId, tool, project, stop: () => this.#stopTurn(started) });
      prompt = started;
      this.#promptByThread.set(thread, prompt);
    }

    let name: string | null = null;
    if (opensSession(method)) {
      let existed = false;
      try {
        name = thread === null ? this.#nextNewName() : this.#nameForThread(thread);
        existed = this.#copies.has(name);
        await this.#takeCopy(name);
        const folder = await this.#copiesApi.open(name, subfolder);
        if (folder === null) {
          if (!existed) this.#releaseCopy(name);
          await this.#refuseRequest(message, INVALID_PARAMS, "That folder is outside the project.");
          if (prompt) await this.#finishPrompt(prompt, null, false);
          return;
        }
        const paths = this.#pathMapFor(name, folder);
        this.#rememberPathMap(name, paths);
        if (thread === null && key) this.#opening.push({ key, name });
      } catch (error) {
        if (prompt) await this.#finishPrompt(prompt, null, false);
        await this.#refuseRequest(message, REFUSED, errorText(error));
        return;
      }
    } else if (thread !== null) {
      name = this.#folderOf(thread);
    }

    if (key) {
      this.#pending.set(key, { key, method, thread, name, startedAt: Date.now(), prompt });
    }
    if (method === "session/cancel" && thread) this.#promptByThread.get(thread)?.trace.cancelled();
    if (method === "session/set_model" && thread) {
      const params = objectOf(message.params);
      const model = params?.modelId ?? params?.model;
      if (typeof model === "string") this.#meter.setModel(thread, model);
    }

    const paths = name ? this.#copies.get(name) : undefined;
    // Before anything in it is rewritten for this computer.
    if (prompt) await this.#startChat(prompt, objectOf(message.params)?.prompt);
    if (paths) {
      paths.toLender(message);
      rememberBorrower(this.#store, name!, paths.borrower);
    } else {
      new PathMap("").toLender(message);
    }
    // Added last: whatever the friend's computer sent here has just been removed.
    const params = objectOf(message.params);
    if (this.#guard && name && params && opensSession(method)) {
      params._meta = claudeMeta(this.#guard, this.#copyRoot(name), this.#box, this.#extras, this.#gitWorks);
    }
    if (this.#guard && name && method === "session/prompt" && guardPrompt(params, this.#copyRoot(name), this.#extras.commands)) {
      this.#noteBlocked(name, "mention", 1);
    }
    await this.#sendToChild(message);
  }

  async #forwardResponse(message: Json): Promise<void> {
    const key = idKey(message.id);
    const request = key ? this.#toolRequests.get(key) : undefined;
    if (!key || !request) {
      await this.#send({ type: "error", message: "Your computer sent a reply TokenShare wasn't waiting for." });
      return;
    }
    this.#toolRequests.delete(key);
    if (request.name) {
      const paths = this.#copies.get(request.name);
      if (paths) paths.toLender(message);
      else new PathMap("").toLender(message);
    } else if (this.#copies.size === 1) {
      const paths = [...this.#copies.values()][0];
      paths.toLender(message);
    } else {
      for (const paths of [...this.#copies.values()].sort((a, b) => b.lender.length - a.lender.length)) {
        paths.toLender(message);
      }
    }
    await this.#sendToChild(message);
  }

  #runningTally(thread: string): Tally | null {
    const prompt = this.#promptByThread.get(thread);
    return prompt && !prompt.done ? prompt.tally : null;
  }

  /** Tells the history what a running turn has used, and what was blocked, without waiting for its end. */
  #noteProgress(thread: string, message: unknown): void {
    const prompt = this.#promptByThread.get(thread);
    if (!prompt || prompt.done) return;
    const update = objectOf(objectOf(objectOf(message)?.params)?.update);
    if (update?.status === "failed") void this.#readBlocked(prompt.name);
    const now = this.#clock();
    if (now - prompt.toldAt < PROGRESS_MS) return;
    prompt.toldAt = now;
    const soFar = this.#meter.soFar(thread, prompt.tally);
    if (prompt.past) this.#context.history?.progress(prompt.past, soFar);
    this.#context.live?.progress(prompt.live, soFar.usd);
    this.#turns.progress(prompt.turnId, soFar.usd);
    prompt.chat?.usd(soFar.usd);
  }

  async #pumpChild(): Promise<void> {
    const child = this.#child;
    if (!child) return;
    try {
      for (;;) {
        const line = await child.nextLine();
        if (line === null) {
          if (!this.#closing && !this.#loopStopped) {
            this.#endBecause("the tool stopped working");
            await this.#reportToolStopped(child);
            this.#stopLoop();
          }
          return;
        }
        if (this.#closing) return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          // Tools sometimes print plain text, which T3 Code can't read.
          this.#log.warn(this.#note("The tool printed something that isn't a message", { chars: line.length }));
          continue;
        }
        const message = objectOf(parsed);
        if (!message) continue;
        await this.#handleChildMessage(message);
      }
    } catch (error) {
      if (!this.#closing && !this.#loopStopped) {
        this.#endBecause("the tool's output couldn't be read");
        this.#log.warn("Couldn't read the tool's output", error);
        await this.#send(this.#toolProblem("stopped working", errorText(error))).catch(() => {});
      }
      this.#stopLoop();
    }
  }

  async #reportToolStopped(child: AcpChildHandle): Promise<void> {
    const exited = await Promise.race([child.exited.catch(() => null), sleep(300)]).catch(() => null);
    await sleep(20);
    const bits: string[] = [];
    if (child.readError) bits.push(child.readError.message);
    if (exited) {
      if (exited.signal) bits.push(`signal ${exited.signal}`);
      else if (exited.code !== null) bits.push(`code ${exited.code}`);
    }
    const stderr = child.stderrSummary(240).replace(/\s+/g, " ").trim();
    if (stderr) bits.push(stderr);
    await this.#send(this.#toolProblem("stopped working", bits.join("; "))).catch(() => {});
  }

  async #handleChildMessage(message: AcpMessage): Promise<void> {
    const method = acpMethod(message);
    const key = idKey(message.id);
    const thread = acpSessionId(message) ?? null;
    if (method === RAW_MESSAGE) {
      // Only asked for to count what a turn uses. T3 Code never sees it.
      if (thread) this.#meter.observeCall(objectOf(message.params)?.message, this.#runningTally(thread));
      if (thread) this.#noteProgress(thread, null);
      return;
    }
    if (method !== undefined) {
      if (thread) this.#promptByThread.get(thread)?.trace.observe(message);
      if (thread) {
        this.#meter.observe(thread, message, this.#runningTally(thread));
        this.#noteProgress(thread, message);
        await this.#noteStep(thread, message);
      }
      if (key) {
        let name = thread ? this.#folderOf(thread) : null;
        if (!name && this.#copies.size === 1) name = [...this.#copies.keys()][0];
        this.#toolRequests.set(key, { name });
      }
      await this.#forwardToBorrower(message);
      return;
    }

    const pending = key ? this.#pending.get(key) : undefined;
    if (key && pending) this.#pending.delete(key);
    const failed = message.error !== undefined && message.error !== null;

    if (pending) {
      if (!pending.prompt) {
        const fields = { method: pending.method, ms: Date.now() - pending.startedAt, thread: pending.thread };
        const why = failed ? (objectOf(message.error)?.message ?? "no reason given") : undefined;
        if (failed) this.#log.warn(this.#note("Request failed", { ...fields, error: String(why) }));
        else this.#log.info(this.#note("Request answered", fields));
      }
      if (pending.method === "session/prompt" && pending.prompt) {
        const why = await this.#finishPrompt(pending.prompt, message, true);
        if (why === "stoppedByYou") {
          const update = { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `\n\n**TokenShare:** ${STOPPED}.\n\n` } };
          await this.#replyAcp({ jsonrpc: "2.0", method: "session/update", params: { sessionId: pending.prompt.thread, update } });
        }
      }
      if (pending.method === "session/new" && !failed) {
        const result = objectOf(message.result);
        const sid = typeof result?.sessionId === "string" ? result.sessionId : null;
        if (sid) {
          this.#meter.newThread(sid);
          this.#meter.readModel(sid, result);
          if (pending.key) await this.#rememberNewThread(pending.key, sid);
        } else {
          if (pending.key) this.#forgetOpening(pending.key);
          if (pending.name && !this.#unreturned.has(pending.name)) this.#releaseCopy(pending.name);
        }
      } else if (pending.method === "session/new") {
        if (pending.key) this.#forgetOpening(pending.key);
        if (pending.name && !this.#unreturned.has(pending.name)) this.#releaseCopy(pending.name);
      } else if ((pending.method === "session/load" || pending.method === "session/resume") && pending.thread) {
        this.#meter.readModel(pending.thread, message.result);
      } else if (pending.method === "session/set_model" && pending.thread) {
        this.#meter.readModel(pending.thread, message.result);
      }

      if (!failed && pending.thread && (pending.method === "session/delete" || pending.method === "session/close")) {
        if (pending.method === "session/delete") {
          const state = this.#store.state;
          if (
            Object.hasOwn(state.sharedThreads, pending.thread) &&
            this.#ownsThread(state.sharedThreads[pending.thread])
          ) {
            delete state.sharedThreads[pending.thread];
            await this.#saveState("a deleted thread");
          }
        }
        const name = pending.name ?? this.#folderOf(pending.thread);
        if (name && (pending.method === "session/delete" || !this.#unreturned.has(name))) this.#releaseCopy(name);
      }
    }

    await this.#forwardToBorrower(message);
  }

  async #forwardToBorrower(message: AcpMessage): Promise<void> {
    hideUnsharedFeatures(message);
    if (this.#guard) hideCommands(message, this.#extras.commands);
    const paths = [...this.#copies.values()].sort((a, b) => b.lender.length - a.lender.length);
    for (const map of paths) map.toBorrower(message);
    await this.#send({ type: "acpJsonRpc", line: JSON.stringify(message) });
  }

  #endTurn(turnId: number, cost: number): void {
    this.#turns.endTurn(turnId, cost, this.#clock());
    if (this.#planShare) {
      try {
        this.#context.refreshSoon?.();
      } catch (error) {
        this.#log.warn("Couldn't ask for a fresh quota reading", error);
      }
    }
  }

  /** Says why it didn't finish, if it didn't. */
  async #finishPrompt(prompt: Prompt, response: unknown | null, sendUpdate: boolean): Promise<TurnTold["why"]> {
    if (prompt.done) return null;
    prompt.done = true;
    if (this.#promptByThread.get(prompt.thread) === prompt) this.#promptByThread.delete(prompt.thread);
    let charge: Charge | null = null;
    try {
      charge = this.#meter.settle(prompt.thread, prompt.tally, response);
    } catch (error) {
      this.#log.warn("Couldn't work out what a turn cost", error);
    }
    this.#charged += charge ? safeUsd(charge.estimatedUsd) : 0;
    prompt.trace.ended(response, charge, this.#ending);
    this.#endTurn(prompt.turnId, charge ? safeUsd(charge.estimatedUsd) : 0);
    releasePromptSlot(this.#store, this.#grantId);
    prompt.offLive?.();
    clearTimeout(this.#stopTimer);
    const turn = this.#remember(prompt, response, charge);
    await this.#readBlocked(prompt.name);
    const quota = charge ? await this.#recordUsage(charge, prompt.past) : this.#currentQuota();
    if (quota && sendUpdate && !this.#closing) await this.#send({ type: "quotaUpdate", quota, turn });
    return turn.why;
  }

  #remember(prompt: Prompt, response: unknown, charge: Charge | null): TurnTold {
    const { history } = this.#context;
    const { trace, name, past, thread, stoppedByYou } = prompt;
    const { end, why } = howItEnded(response, { endedBy: this.#endedBy, cancelled: trace.wasCancelled, stoppedByYou, limitReached: trace.limitReached });
    const tokens = charge ? safeCount(charge.inputTokens) + safeCount(charge.outputTokens) + safeCount(charge.cachedTokens) : 0;
    const usd = charge ? safeUsd(charge.estimatedUsd) : 0;
    prompt.chat?.end(end, why, usd || this.#meter.soFar(thread, prompt.tally).usd);
    const told: TurnTold = { usd, tokens, steps: trace.tools, end, why, model: this.#meter.modelOf(thread) ?? null };
    if (!history || !past) return told;
    history.endTurn(past, charge && { usd, tokens }, end, why, trace.tools);
    if (end === "done" && this.#synced.has(name)) this.#unreturned.set(name, past);
    if (this.#provider.kind === "openCode") {
      for (const kind of ["file", "command"] as const) this.#noteBlocked(name, kind, trace.refused[kind]);
    }
    return told;
  }

  async #recordUsage(charge: Charge, past: string | null): Promise<BorrowedQuota | null> {
    const input = safeCount(charge.inputTokens);
    const output = safeCount(charge.outputTokens);
    const cached = safeCount(charge.cachedTokens);
    const usd = safeUsd(charge.estimatedUsd);
    const now = this.#clock();
    const state = this.#store.state;
    const at = state.issuedGrants.findIndex((grant) => grant.id === this.#grantId);
    if (at >= 0) {
      const total = Math.min(input + output + cached, Number.MAX_SAFE_INTEGER);
      const updated = recordTurn(state.issuedGrants[at], usd, total, now);
      // Keep the same grant and usage objects; other parts of the app hold onto them.
      Object.assign(state.issuedGrants[at].usage, updated.usage);
    }
    const record = newUsageRecord(
      this.#grantId,
      this.#me,
      this.#peerId,
      state.displayName,
      this.#borrowerName,
      this.#provider.displayName,
      input,
      output,
      cached,
      usd,
      now,
    );
    // One id for both, so filling in the history from the ledger can't add it a second time.
    if (past) record.recordId = past;
    if (!insertRecord(state.ledger, record)) this.#log.warn("Couldn't add a usage record to the ledger");
    await this.#saveState("usage");
    return this.#currentQuota();
  }
}

function notifySessions(context: LenderContext, grantId: string): void {
  try {
    const result = context.sessionsChanged?.(grantId);
    if (result && typeof (result as Promise<void>).catch === "function") {
      void (result as Promise<void>).catch((error) =>
        (context.log ?? silentLog).warn("Couldn't tell a squad about a session", error),
      );
    }
  } catch (error) {
    (context.log ?? silentLog).warn("Couldn't tell a squad about a session", error);
  }
}

async function sendOnce(channel: Channel, frame: LenderFrame, log: Log): Promise<void> {
  const why = "message" in frame ? frame.message : undefined;
  log.warn("Turned a friend's computer away" + details({ peer: channel.peerId.slice(0, 10), why }));
  await channel.send(frame).catch((error) => log.warn("Couldn't answer a friend's computer", error));
}

async function closeChannel(channel: Channel, log: Log): Promise<void> {
  await channel.close().catch((error) => log.warn("Couldn't close a friend's connection", error));
}

/** Serves one friend's ACP connection on this computer until either side ends it. */
export async function serveSession(channel: Channel, context: LenderContext): Promise<void> {
  const log = context.log ?? silentLog;
  const me = context.me ?? context.network?.id;
  if (!me) throw new Error("LenderContext needs this computer's id");
  const clock = context.now ?? Date.now;

  let hello: AcpHello;
  try {
    const raw = await withTimeout(
      channel.receive(MAX_HELLO_LINE),
      context.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS,
      "A friend's computer connected and sent nothing",
    );
    if (raw === null) return;
    const parsed = acpHello.safeParse(raw);
    if (!parsed.success) {
      await sendOnce(channel, { type: "error", message: "Send the session hello before anything else." }, log);
      await closeChannel(channel, log);
      return;
    }
    hello = parsed.data;
  } catch (error) {
    log.warn("Couldn't read a friend's session hello", error);
    await closeChannel(channel, log);
    return;
  }
  if (!isSessionId(hello.sessionId)) {
    await sendOnce(channel, { type: "error", message: "That session id isn't allowed." }, log);
    await closeChannel(channel, log);
    return;
  }
  const store = context.store;
  log.info(
    "Friend's computer connected" +
      details({
        session: hello.sessionId,
        friend: shortName(hello.borrowerName),
        peer: channel.peerId.slice(0, 10),
        grant: hello.grantId,
        openSessions: store.activeSessions.length,
      }),
  );
  const fromPeer = store.activeSessions.filter((session) => session.borrowerPeerId === channel.peerId).length;
  if (fromPeer >= MAX_SESSIONS_PER_PEER) {
    await sendOnce(
      channel,
      { type: "error", message: "Too many sessions from your computer. Close one and try again." },
      log,
    );
    await closeChannel(channel, log);
    return;
  }
  let admission: ReturnType<typeof admit>;
  try {
    admission = admit({ store, turns: context.turns }, channel.peerId, hello, clock());
  } catch (error) {
    log.warn("Couldn't check a friend's session", error);
    await sendOnce(channel, { type: "error", message: "TokenShare couldn't check that session. Try again." }, log);
    await closeChannel(channel, log);
    return;
  }
  if ("refuse" in admission) {
    await sendOnce(channel, admission.refuse, log);
    await closeChannel(channel, log);
    return;
  }
  if (store.activeSessions.filter((one) => one.grantId === admission.grant.id).length >= MAX_SESSIONS_PER_GRANT) {
    await sendOnce(channel, { type: "error", message: "Too many sessions are using this share. Try again later." }, log);
    await closeChannel(channel, log);
    return;
  }
  if (admission.answered) {
    await store.save().catch((error) => log.warn("Couldn't save share answer", error));
  }
  // Only now that they are known to be who the share is for.
  if (hello.chats) await context.chats?.hear(channel.peerId, hello.chats);
  const borrowerName = shortName(hello.borrowerName);
  const active: ActiveSession = {
    sessionId: hello.sessionId,
    grantId: admission.grant.id,
    borrowerName,
    borrowerPeerId: channel.peerId,
    providerLabel: admission.provider.displayName,
    startedAt: new Date(clock()).toISOString(),
  };
  store.activeSessions.push(active);
  notifySessions(context, admission.grant.id);
  const session = new LenderSession(channel, context, me, {
    hello,
    grantId: admission.grant.id,
    provider: admission.provider,
    quota: admission.quota,
    planShare: admission.grant.policy.planShare !== null,
    borrowerName,
  });
  let open = openSessions.get(store);
  if (!open) openSessions.set(store, (open = new Map()));
  let charged!: () => void;
  open.set(session, new Promise((resolve) => (charged = resolve)));
  try {
    await session.run();
  } catch (error) {
    log.warn("A friend's session failed", error);
    await sendOnce(channel, { type: "error", message: "TokenShare couldn't finish that session." }, log);
  } finally {
    try {
      await session.closeLocal();
    } finally {
      open.delete(session);
      charged();
    }
    const at = store.activeSessions.indexOf(active);
    if (at >= 0) store.activeSessions.splice(at, 1);
    notifySessions(context, admission.grant.id);
    await session.deleteRemote();
    await closeChannel(channel, log);
  }
}
