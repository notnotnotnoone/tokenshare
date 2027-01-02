import type { BlockedTry, ChatPage, ChatSummary, CodePreview, DashboardSnapshot, Ends, Extra, Goal, Grant, LimitSplit, LocalProvider, NoticeAbout, OwnTurnPage, PlanShare, PolicyMode, ProviderKind, Redeemed, Report, Setup, Squad, ToolCheck, TurnPage, TurnWarning, TurnQuery, UpdateOffer, UpdateProgress, UsageQuery, UsageRows } from "../types";
import { clientLog, type ClientLogEntry } from "./log";

/** What the Electron preload script puts on the window. Errors come back as text, not thrown. */
export interface DesktopBridge {
  invoke(command: string, args?: Record<string, unknown>): Promise<{ ok: true; result: unknown } | { ok: false; error: string }>;
  /** Sends buffered client log entries to the main process (`logs/client.log`). */
  log?(entries: ClientLogEntry[]): void;
  /** Calls back when a desktop notification is clicked. Returns what stops that. */
  onNotice?(open: (about: NoticeAbout) => void): () => void;
  /** Reports progress while downloading and starting an app update. */
  onUpdateProgress?(onProgress: (progress: UpdateProgress) => void): () => void;
}

declare global {
  interface Window {
    tokenshare?: DesktopBridge;
  }
}

const bridge = typeof window === "undefined" ? undefined : window.tokenshare;

export const inDesktopApp = !!bridge;

export const onNotice = (open: (about: NoticeAbout) => void): (() => void) => bridge?.onNotice?.(open) ?? (() => {});

export const onUpdateProgress = (onProgress: (progress: UpdateProgress) => void): (() => void) =>
  bridge?.onUpdateProgress?.(onProgress) ?? (() => {});

const ipcLog = clientLog("ipc");
const QUIET_POLLS = new Set(["get_dashboard", "get_usage", "get_chats", "get_chat", "get_setup"]);
const SLOW_IPC_MS = 250;

function safeArgSummary(args?: Record<string, unknown>): string | undefined {
  if (!args) return undefined;
  const parts: string[] = [];
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined || value === null) continue;
    // Never log codes, secrets, prompts, or free-form user strings.
    if (/code|secret|ticket|prompt|problem/i.test(key)) {
      parts.push(`${key}:<redacted>`);
    } else if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      parts.push(`${key}:${String(value).slice(0, 64)}`);
    } else if (typeof value === "object") {
      parts.push(`${key}:{${Object.keys(value).join(",")}}`);
    }
  }
  return parts.length ? parts.join(",") : undefined;
}

async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  const started = performance.now();
  const argInfo = safeArgSummary(args);
  if (bridge) {
    const reply = await bridge.invoke(command, args);
    const ms = Math.round(performance.now() - started);
    if (!reply.ok) {
      ipcLog.warn("IPC failed", { command, ms, args: argInfo, error: reply.error });
      throw reply.error;
    }
    if (ms >= SLOW_IPC_MS) {
      ipcLog.warn("IPC slow", { command, ms, args: argInfo });
    } else if (!QUIET_POLLS.has(command)) {
      ipcLog.info("IPC ok", { command, ms, args: argInfo });
    }
    return reply.result as T;
  }
  if (import.meta.env.DEV) {
    const { sampleInvoke } = await import("./sample");
    const result = (await sampleInvoke(command, args ?? {})) as T;
    const ms = Math.round(performance.now() - started);
    if (!QUIET_POLLS.has(command)) ipcLog.info("Sample IPC ok", { command, ms, args: argInfo });
    return result;
  }
  ipcLog.error("IPC missing desktop bridge", { command });
  throw new Error("This page only works inside the TokenShare desktop app.");
}

export interface ShareLimits {
  /** One share can cover several tools. */
  localProviderIds: string[];
  mode: PolicyMode;
  /** Null when the limit is in dollars or tokens instead. */
  planShare: PlanShare | null;
  /** With a reset, each tool ends at its own. */
  ends: Ends;
  maxCostUsd: number | null;
  maxTokens: number | null;
  lenderMinRemainingPct: number | null;
  windowSecs: number | null;
}

export interface CreateGrantInput extends ShareLimits {
  borrowerName: string;
}

export interface ShareWithInput extends ShareLimits {
  squadId: string;
  /** Someone's peer id, or null for everyone in the squad now. */
  to: string | null;
  /** Changes what they already have on these tools, where sharing would otherwise add to it. */
  replace?: boolean;
}

export interface AddProviderInput {
  displayName: string;
  kind: ProviderKind;
  commandPath: string;
  commandArgs: string[];
}

export interface AgentPromptInput {
  goal: Goal;
  /** What went wrong, in the words the user saw. */
  problem?: string;
  /** The borrowed tool it is about. */
  grantId?: string;
}

import { version } from "../../package.json";

const REPOSITORY = "https://github.com/notnotnotnoone/tokenshare";

/** For someone who has nothing installed yet. The README has the same text. */
export const FRIEND_SETUP_PROMPT = `Set up TokenShare on this computer so I can use a friend's AI coding plan in T3 Code. Read ${REPOSITORY}/blob/v${version}/AGENT_SETUP.md first; it explains how the pieces connect and what is mine to decide. My goal is "borrow".

Ask me before you install anything. When everything is ready, tell me to open TokenShare and enter my friend's code there. Never ask me to paste the code here.`;

/** Still useful when the backend is what's broken. */
const fallbackPrompt = (problem = "The window opens but nothing in it answers.") => `Find out why TokenShare isn't working on this computer and fix it.

What I saw:
> ${problem}

Its own window couldn't gather more. The \`tokenshare\` command in ~/.tokenshare/bin checks everything: run \`tokenshare doctor --json\` by its full path, and \`tokenshare guide\` for how the pieces connect. The log is in ~/.tokenshare/logs. The source is ${REPOSITORY}.

Ask me before installing anything. Never ask me to paste a TS- or SQ- code here.`;

/** Whether an agent could do something about an error, unlike a mistyped code, expired invite, or missing input. */
export function agentCanHelp(message: string) {
  return !/^(That code|This code|This is your own|You made this code|That squad|That duration|This page only works|There's no invite|You're already in|You already have|TokenShare can't read|Add |Enter |Pick |Give |Switch to dollars|Duration |Limits have|Couldn't reach the clipboard)|no longer exists|isn't ready to share yet\. Open Settings/.test(
    message,
  );
}

export const api = {
  dashboard: () => call<DashboardSnapshot>("get_dashboard"),
  /** Overwrites both values, so callers always pass the current one for whichever they are not changing. */
  setProfile: (displayName: string, lenderRemainingPct: number | null) =>
    call<void>("set_profile", { displayName, lenderRemainingPct }),
  /** The window's own frame. The page looks after itself. */
  setTheme: (theme: "system" | "light" | "dark") => call<void>("set_theme", { theme }),
  setLending: (enabled: boolean) => call<void>("set_lending_enabled", { enabled }),
  addProvider: (input: AddProviderInput) => call<LocalProvider>("add_local_provider", { input }),
  removeProvider: (providerId: string) => call<void>("remove_local_provider", { providerId }),
  createGrant: (input: CreateGrantInput) => call<{ grants: Grant[]; ticketCode: string }>("create_grant", { input }),
  grantCode: (grantId: string) => call<string>("get_grant_ticket", { grantId }),
  /** Ends a whole code or a share sent to people, so every tool it covers. */
  revokeGrant: (grantId: string) => call<void>("revoke_grant", { grantId }),
  /** Accepts friends' codes and squad codes. */
  redeem: (code: string, autoConfigureT3: boolean, shareChats: boolean | null) => call<Redeemed>("redeem_code", { code, autoConfigureT3, shareChats }),
  previewCode: (code: string) => call<CodePreview>("preview_code", { code }),
  createSquad: (name: string) => call<Squad>("create_squad", { name }),
  squadCode: (squadId: string) => call<string>("get_squad_code", { squadId }),
  /** Sends a share straight to someone in a squad. A length of time starts when they accept. */
  shareWith: (input: ShareWithInput) => call<{ grants: Grant[] }>("share_with", { input }),
  /** `shareChats` is null when they weren't asked, which leaves it as it was. */
  answerOffer: (offerId: string, accept: boolean, shareChats: boolean | null) => call<void>("answer_offer", { offerId, accept, shareChats }),
  leaveSquad: (squadId: string) => call<void>("leave_squad", { squadId }),
  removeSquadMember: (squadId: string, peerId: string) => call<void>("remove_squad_member", { squadId, peerId }),
  removeBorrowed: (grantId: string) => call<void>("remove_borrowed_grant", { grantId }),
  syncPeers: () => call<void>("sync_all_peers"),
  setup: () => call<Setup>("get_setup"),
  installClaudeHelper: () => call<void>("install_claude_helper"),
  testTool: (providerId: string) => call<ToolCheck>("test_tool", { providerId }),
  /** The newer release, if there is one. */
  checkUpdate: () => call<UpdateOffer | null>("check_update"),
  /** Restarts the app, or opens the download page where TokenShare can't install it. */
  installUpdate: () => call<void>("install_update"),
  /** Contacts a friend only when given their grant, which can take a few seconds. */
  checks: (goal: Goal, grantId?: string) => call<Report>("get_checks", { goal, grantId: grantId ?? null }),
  agentPrompt: ({ goal, problem, grantId }: AgentPromptInput) =>
    call<string>("get_agent_prompt", { goal, problem: problem ?? null, grantId: grantId ?? null }).catch(() => fallbackPrompt(problem)),
  setBackground: (keepRunning: boolean, startWithComputer: boolean) =>
    call<void>("set_background", { keepRunning, startWithComputer }),
  /** The skills and connectors here that friends could be allowed to use. */
  extras: () => call<Extra[]>("list_extras"),
  /** Null goes back to what they'd get without a choice of their own. */
  setExtras: (key: string, ids: string[] | null) => call<void>("set_extras", { key, ids }),
  /** Friends' past turns, and what the failed and stopped ones came to. */
  turns: (query: TurnQuery) => call<TurnPage>("get_turns", { ...query }),
  /** Tries to leave the shared project that were blocked, newest first. */
  blocked: () => call<BlockedTry[]>("get_blocked"),
  /** Who used a plan's limits since they last reset. Leaves out a limit that has reset since it was read. */
  split: (providerId: string) => call<LimitSplit[]>("get_split", { providerId }),
  usage: (query: UsageQuery) => call<UsageRows>("get_usage", { ...query }),
  /** Friends' chats, newest first. Only from the ones who share them. */
  chats: () => call<ChatSummary[]>("get_chats"),
  /** All of a chat, or what changed since `since` when `epoch` is still the one it came with. */
  chat: (chatId: string, epoch: string | null, since: number) => call<ChatPage>("get_chat", { chatId, epoch, since }),
  /** A picture as base64. */
  chatPicture: (chatId: string, pictureId: string) => call<{ type: string; data: string }>("get_chat_picture", { chatId, pictureId }),
  /** False when the turn had already ended. */
  stopTurn: (turnId: string) => call<boolean>("stop_turn", { turnId }),
  dismissWarning: (turnId: string, kind: TurnWarning["kind"]) => call<void>("dismiss_warning", { turnId, kind }),
  /** Your own turns on friends' tools, newest first. */
  ownTurns: (query: { grantId: string | null; wasted: boolean; skip: number; limit: number }) => call<OwnTurnPage>("get_own_turns", query),
  setChatSharing: (lenderPeerId: string, share: boolean) => call<void>("set_chat_sharing", { lenderPeerId, share }),
  askMore: (grantId: string) => call<void>("ask_more", { grantId }),
  /** Null says no. */
  answerMore: (grantId: string, peerId: string, size: number | null) => call<void>("answer_more", { grantId, peerId, size }),
  setNotify: (on: boolean) => call<void>("set_notify", { on }),
  acknowledgeStateRecovery: () => call<void>("acknowledge_state_recovery"),
};

/** Turns backend errors into something a person can act on. */
export function explain(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  if (/ticket must start with|base64url|ticket JSON|missing required fields/i.test(raw)) {
    return "That code isn't valid. Check you copied all of it.";
  }
  if (/unsupported ticket version/i.test(raw)) {
    return "This code came from a different version of TokenShare. You both need the same one.";
  }
  if (/own (code|ticket|grant)|cannot redeem your own|self[- ]?redeem/i.test(raw)) {
    return "This is your own code. Send it to a friend instead.";
  }
  if (/already (a member|in (this|that) squad)/i.test(raw)) {
    return "You're already in that squad.";
  }
  if (/(grant|ticket|code).*(expired|has expired)/i.test(raw)) {
    return "This code has expired. Ask your friend for a new one.";
  }
  if (/(grant|ticket|code).*(revoked|already ended)/i.test(raw)) {
    return "This code has been ended. Ask your friend for a new one.";
  }
  if (/Grant not found/i.test(raw)) return "That code no longer exists.";
  if (/Local provider .* not found/i.test(raw)) return "That tool isn't set up on this computer any more.";
  if (/invalid time value/i.test(raw)) {
    return "That duration is out of range. Pick something between 1 minute and 365 days.";
  }
  if (/address already in use|eaddrinuse|port \d+.*in use/i.test(raw)) {
    return "Another program is already using TokenShare's local port.";
  }
  if (/timed?\s*out|connection refused|econnrefused|quic|iroh|relay|unreachable|network is down|failed to connect/i.test(raw)) {
    return "Couldn't reach the other computer. Check that both are online and TokenShare is open.";
  }
  if (/sqlite|database is locked|permission denied|access is denied|disk full|no space left/i.test(raw)) {
    return "TokenShare couldn't save its local data. Check disk space and folder permissions.";
  }
  return raw;
}
