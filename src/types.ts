export type PolicyMode = "perFriendBudget" | "lenderSafetyFloor" | "combined";
export type ProviderKind = "claudeCode" | "openCode" | "customAcp";

export interface LocalProvider {
  id: string;
  displayName: string;
  kind: ProviderKind;
  commandPath: string;
  commandArgs: string[];
  enabled: boolean;
}

/** Which of a plan's own limits a share is measured against. */
export type PlanWindow = "session" | "weekly";

/** A slice of the lender's plan, like 30% of every 5-hour limit. Refills when that limit resets. */
export interface PlanShare {
  window: PlanWindow;
  percent: number;
}

/** When something shared stops being shared. A reset is the lender's own next one. */
export type Ends = { kind: "never" } | { kind: "reset"; window: PlanWindow } | { kind: "after"; secs: number };

export interface GrantPolicy {
  mode: PolicyMode;
  planShare?: PlanShare | null;
  /** When the whole code stops working. Null means it lasts until it is revoked. */
  expiresAt?: string | null;
  maxCostUsd?: number | null;
  maxTokens?: number | null;
  lenderMinRemainingPct?: number | null;
  windowSecs?: number | null;
}

export interface GrantUsage {
  usedCostUsd: number;
  usedTokens: number;
  turns: number;
  windowStartedAt: string;
  /** Points of the lender's plan window used so far, for `planShare`. Measured. */
  planUsedPct?: number;
  planResetsAt?: string | null;
}

export interface Grant {
  id: string;
  providerInstanceId: string;
  label: string;
  lenderName: string;
  borrowerName: string;
  localProviderId: string;
  secret: string;
  policy: GrantPolicy;
  usage: GrantUsage;
  revoked: boolean;
  createdAt: string;
  /** Grants made together share one code, one per tool. Dollar and token caps are counted across them. */
  codeId?: string | null;
  /** Only on what was in a squad's pool before 0.4.2. All of it has ended. */
  squadId?: string | null;
  /** Set when it was sent straight to people in a squad, instead of through a code. */
  direct?: { squadId: string; everyone: boolean; startSecs?: number | null; to: Recipient[] } | null;
}

export interface BorrowedGrantQuotaState {
  grantId: string;
  providerInstanceId: string;
  displayName: string;
  policyMode: PolicyMode;
  usedPercent: number;
  lenderRemainingPct?: number | null;
  lenderFloorPct?: number | null;
  /** For a plan share this is when that plan window resets. */
  resetsAt?: string | null;
  online: boolean;
  /** True when the lender explicitly paused sharing (distinct from unreachable/offline). */
  paused?: boolean;
  revoked: boolean;
  planShare?: PlanShare | null;
  expiresAt?: string | null;
}

export interface BorrowedGrant {
  ticket: {
    grantId: string;
    providerInstanceId: string;
    displayName: string;
    lenderName: string;
    lenderNodeId: string;
    lenderRelayUrl?: string | null;
    lenderDirectAddrs?: string[];
    policy: GrantPolicy;
  };
  quota: BorrowedGrantQuotaState;
  t3Configured: boolean;
  addedAt: string;
  /** Set when someone in a squad sent it, instead of a code. */
  direct?: { tool: string; squadId: string } | null;
}

export interface ActiveSessionInfo {
  sessionId: string;
  grantId: string;
  borrowerName: string;
  borrowerPeerId?: string;
  providerLabel: string;
  startedAt: string;
}

export interface MemberScore {
  peerId: string;
  displayName: string;
  donatedUsd: number;
  consumedUsd: number;
  netUsd: number;
  donatedTokens: number;
  consumedTokens: number;
  turnsDonated: number;
  turnsConsumed: number;
}

/** The last time a tool was started the way a friend's session starts it. */
export interface ToolCheck {
  status: "ready" | "missing" | "signedOut" | "failed";
  detail?: string | null;
  checkedAt: string;
}

export interface ToolSetup {
  id: string;
  found: boolean;
  needsDownload: boolean;
  check?: ToolCheck | null;
}

/** A newer release, and whether TokenShare can install it itself or only open its page. */
export interface UpdateOffer {
  version: string;
  install: "app" | "page";
}

export interface UpdateProgress {
  stage: "checking" | "downloading" | "installing";
  /** 0–100 while downloading, null when indeterminate. */
  percent: number | null;
}

export interface Setup {
  version: string;
  tools: ToolSetup[];
  t3Installed: boolean;
  keepRunning: boolean;
  /** Null where it can't be turned on. */
  startWithComputer?: boolean | null;
}

export type Goal = "borrow" | "share" | "both";

/** One thing sharing or borrowing needs, as the `tokenshare doctor` command reports it. */
export interface Check {
  id: string;
  title: string;
  /** "friend" means nothing on this computer can fix it. */
  status: "ok" | "warn" | "fail" | "friend" | "unknown";
  neededTo: Goal;
  detail: string;
  fix?: { what: string; command?: string | null; askFirst: boolean } | null;
  messageForFriend?: string | null;
}

export interface Report {
  ok: boolean;
  goal: Goal;
  ready: { borrow: boolean; share: boolean };
  paths: { cli: string };
  checks: Check[];
}

/** What redeeming a code did. A friend's code adds one grant per tool; a squad's code joins the squad. */
export type Redeemed =
  | { kind: "friend"; grants: BorrowedGrant[]; /** Whether T3 Code will show how much is left. */ usageConnected: boolean }
  | { kind: "squad"; squad: Squad };

/** What a code says about itself, read without contacting anyone. */
export type CodePreview =
  | {
      kind: "friend";
      lenderName: string;
      tools: string[];
      policy: GrantPolicy;
      /** What was chosen before about sharing chats with them. */
      shareChats?: boolean | null;
    }
  | { kind: "squad"; squadName: string; invitedBy: string; members: number };

export interface SquadMember {
  peerId: string;
  name: string;
  /** Whether we could reach them the last time we tried. Always true for you. */
  online: boolean;
  /** What they have left on their own plans. Missing for you, empty when nothing is known. */
  plans?: PlanLeft[];
  /** When they said so. */
  plansAt?: string | null;
}

export interface PlanLeft {
  tool: string;
  windows: { window: PlanWindow; left: number; resetsAt?: string | null }[];
}

/** People who can send each other shares. Two of them are a duo. */
export interface Squad {
  id: string;
  /** Empty when nobody named it. */
  name: string;
  /** Includes you, and nobody who has left. */
  members: SquadMember[];
}

/** Someone a share was sent to. "waiting" hasn't reached them; "outdated" means they need to update. */
export interface Recipient {
  peerId: string;
  name: string;
  answer: "waiting" | "asked" | "accepted" | "declined" | "outdated";
}

/** A share someone sent you that waits for a yes or no. */
export interface Offer {
  id: string;
  squadId: string;
  lenderPeerId: string;
  lenderName: string;
  tools: string[];
  policy: GrantPolicy;
  /** How long it lasts once you say yes. Null when it has an end time, or none. */
  startSecs?: number | null;
  receivedAt: string;
  /** What was chosen before about sharing chats with them. */
  shareChats?: boolean | null;
}

export interface QuotaWindow {
  id: string;
  label: string;
  usedPercent: number;
  resetsAt?: string | null;
}

/** One tool's own plan limits, as read by T3 Code or its CLI. */
export interface ProviderQuota {
  source: "t3Code" | "cli";
  checkedAt: string;
  windows: QuotaWindow[];
  /** What is left on the tightest limit. */
  remainingPct: number;
}

/** One of the lender's skills or connectors that a friend's Claude could use. */
export interface Extra {
  id: string;
  name: string;
  kind: "skill" | "connector";
  description: string;
  /** Used where nothing was chosen. */
  recommended: boolean;
}

export interface DashboardSnapshot {
  nodeId: string;
  displayName: string;
  lendingEnabled: boolean;
  daemonPort: number;
  /** Why T3 Code can't reach TokenShare on this computer, while it can't. */
  portProblem?: string | null;
  /** Present when saved state could not be read and TokenShare recovered with a clean state. */
  stateLoadError?: string | null;
  /** Per-provider errors encountered while refreshing quota readings. */
  quotaErrors?: Record<string, string>;
  /** Typed in by the lender. Used only for tools missing from `providerQuotas`. */
  lenderRemainingPct?: number | null;
  providerQuotas: Record<string, ProviderQuota>;
  quotasUrl: string;
  shimPath: string;
  t3SettingsPath?: string | null;
  localProviders: LocalProvider[];
  issuedGrants: Grant[];
  borrowedGrants: BorrowedGrant[];
  activeSessions: ActiveSessionInfo[];
  /** Friends' shares this computer is running on now, by grant id. */
  usingGrants: string[];
  leaderboard: MemberScore[];
  squads: Squad[];
  /** The "Squad" entries in T3 Code, one per tool people share with you. */
  squadChoices: SquadChoice[];
  offers: Offer[];
  /** Chosen skills and connectors, by a peer id, `code:<name>` or `everyone:<squad id>`. */
  extras: Record<string, string[]>;
  /** Whether each limit will last until it resets, by local provider id. */
  pace?: Record<string, Record<PlanWindow, Pace>>;
  /** Friends' turns running here now. */
  runningTurns: RunningTurn[];
  /** Everyone whose tools you use, and whether they may see your chats with them. */
  chatSharing: ChatSharing[];
  /** How long friends' chats are kept. */
  keepChatsDays: number;
  /** Where you asked a friend for more, by grant id. */
  asks: Record<string, { at: string; answer: "waiting" | "asked" | "given" | "declined" | "outdated" }>;
  /** Friends waiting for you to answer. */
  askedForMore: AskedForMore[];
  /** Whether desktop notifications are on. */
  notify: boolean;
}

/** One "Squad" entry: each new chat goes to the first of `people` who can take it. */
export interface SquadChoice {
  id: string;
  tool: string;
  /** What T3 Code calls it. */
  name: string;
  inT3: boolean;
  /** Whoever would get the next chat first. "busy" is already on something of yours, "empty" has nothing left for you. */
  people: Array<{ peerId: string; name: string; standing: "ready" | "busy" | "offline" | "paused" | "empty"; resetsAt: string | null }>;
  /** Who got the last one. */
  last: { peerId: string; name: string; at: string } | null;
}

/** A friend who asked for a bigger share. `now` and `most` are in `unit`; for "floor" less of it is more for them. */
export interface AskedForMore {
  grantId: string;
  peerId: string;
  name: string;
  tool: string;
  at: string;
  unit: "percent" | "usd" | "tokens" | "floor";
  now: number;
  most: number;
}

/* What happened on your plans, kept after closing. Times are in milliseconds. */

/** A friend's peer id, "you", or "closed" for what was used while TokenShare couldn't see. */
export type Who = string;

export interface HistoryPerson {
  who: Who;
  name: string;
}

/** "unknown" is for turns from before the history was kept. */
export type TurnEnd = "running" | "done" | "stopped" | "failed" | "unknown";

export type TurnReason =
  /** The friend pressed stop. */
  | "stoppedByFriend"
  /** You pressed stop in TokenShare. */
  | "stoppedByYou"
  /** The friend's T3 Code closed the chat during the turn. */
  | "chatClosed"
  /** You stopped sharing during the turn. */
  | "shareEnded"
  | "connection"
  /** The project couldn't be fetched, so the turn never started. */
  | "repo"
  /** The turn finished but its changes never reached the friend. */
  | "notSentBack"
  | "planEmpty"
  | "signedOut"
  /** Your TokenShare closed or the computer stopped. */
  | "appClosed"
  /** The tool stopped or answered with an error. */
  | "tool"
  /** The model declined, or ran into its own length limit. */
  | "refused"
  | "cutShort";

/** One turn a friend ran on your computer. */
export interface PastTurn {
  id: string;
  at: number;
  /** How long it took, or null when that wasn't recorded or it is still running. */
  ms: number | null;
  who: Who;
  name: string;
  grantId: string;
  providerId: string;
  tool: string;
  project: string | null;
  model: string | null;
  usd: number;
  tokens: number;
  /** How many steps (tool calls) it took. */
  steps: number | null;
  end: TurnEnd;
  why: TurnReason | null;
}

export interface TurnQuery {
  who: Who | null;
  providerId: string | null;
  /** Turns running at any moment from `from` up to `to`. */
  from: number | null;
  to: number | null;
  /** Only failed and stopped ones. */
  wasted: boolean;
  /** Skips this many, newest first. */
  skip: number;
  limit: number;
}

export interface TurnTotals {
  turns: number;
  usd: number;
  tokens: number;
}

export interface TurnPage {
  turns: PastTurn[];
  /** How many match in all, and what they came to. Not affected by `skip`, `limit` or `wasted`. */
  all: TurnTotals;
  /** The failed and stopped ones among those, in total and by reason, most expensive first. */
  wasted: TurnTotals & { reasons: (TurnTotals & { why: TurnReason; end: "stopped" | "failed" })[] };
  /** Everyone who ever ran a turn here, for the filter. */
  people: HistoryPerson[];
}

/** A try to leave the shared project that was blocked. What it was after is never recorded. */
export interface BlockedTry {
  at: number;
  who: Who;
  name: string;
  tool: string;
  project: string | null;
  /** "file" and "command" reached outside the project, "mention" attached a file from outside, "tool" isn't lent. */
  kind: "file" | "command" | "mention" | "tool" | "unreadable";
  /** How many like it in the same turn. */
  count: number;
}

export interface SplitPart {
  who: Who;
  name: string;
  /** Points of the limit, so percent of the whole. */
  points: number;
  usd: number;
  turns: number;
}

/** Who used one of your limits since it last reset. */
export interface LimitSplit {
  window: PlanWindow;
  from: number;
  resetsAt: number | null;
  readAt: number;
  used: number;
  /** Largest first. The points add up to `used`. "you" is what is left over, so an estimate. */
  parts: SplitPart[];
}

/**
 * How long a limit will last at the current pace. "unknown" means there isn't enough to go on, and "idle"
 * that nothing was used lately.
 */
export interface Pace {
  status: "unknown" | "idle" | "lasts" | "runsOut" | "empty";
  /** Points an hour, by everyone and by you alone. */
  perHour: number;
  yours: number;
  /** When it runs out, for "runsOut". */
  at: number | null;
  /** How far back it looked. */
  overMs: number;
}

export interface UsageQuery {
  providerId: string;
  from: number;
  to: number;
  /** "fine" is exact to 10 seconds and only kept for about a month. "hour" goes back as far as there is anything. */
  detail: "fine" | "hour";
  /** The limit to count in. The weekly one if it doesn't say. */
  limit?: PlanWindow;
}

/** What was used over time, for the chart. */
export interface UsageRows {
  providerId: string;
  /** Points of `limit`, or dollars for a plan whose limits can't be read. */
  unit: "percent" | "usd";
  /** The other one than was asked for, when only that can be read. */
  limit: PlanWindow;
  /** People in `rows`, by index. "you" is always the first. */
  people: HistoryPerson[];
  /** [start, length in ms, index into people, amount], with the amount spread evenly over the length. */
  rows: [number, number, number, number][];
  /** Stretches in [from, to) nobody was watching, so what happened isn't known. Never the same as nothing used. */
  blind: [number, number][];
  /** When the first thing was recorded, or null if nothing has been. */
  since: number | null;
  /** From here on the rows are worked out from cost, until the weekly limit moves again. */
  estimatedFrom: number | null;
  readAt: number | null;
  callAt: number | null;
  /** When the weekly limit resets, to line weeks up with. */
  weekEndsAt: number | null;
  running: { who: Who; name: string; at: number; usd: number }[];
}

/* Friends' chats on this computer. Everything in them comes from somebody else, so it is only ever shown. */

export interface ChatPicture {
  id: string;
  type: string;
}

export interface ChatDiff {
  path: string;
  /** Null for a new file. */
  before: string | null;
  after: string;
}

export type StepKind = "read" | "edit" | "delete" | "move" | "search" | "execute" | "think" | "fetch" | "other";

export type ChatItem = {
  /** Its own within the chat, and the same when it changes. */
  id: string;
  at: number;
  /** Goes up each time something in the chat changes. */
  rev: number;
} & (
  | { kind: "asked"; text: string; /** Names of what was attached. */ files: string[]; pictures: ChatPicture[] }
  | { kind: "said"; text: string }
  | {
      kind: "step";
      what: StepKind;
      title: string;
      command: string | null;
      output: string;
      diffs: ChatDiff[];
      pictures: ChatPicture[];
      status: "running" | "done" | "failed";
      ms: number | null;
    }
  | { kind: "todo"; entries: { text: string; status: "pending" | "in_progress" | "completed" }[] }
  | { kind: "ended"; end: TurnEnd; why: TurnReason | null; usd: number; ms: number }
);

export interface ChatSummary {
  id: string;
  who: Who;
  name: string;
  tool: string;
  project: string | null;
  model: string | null;
  /** How its first message starts. */
  title: string;
  startedAt: number;
  updatedAt: number;
  turns: number;
  /** What it has cost in all, with the running turn so far. */
  usd: number;
  /** `now` says in a few words what it is doing. */
  running: { turnId: string; at: number; usd: number; now: string } | null;
}

/** A chat, or what changed in it since `rev`. */
export interface ChatPage {
  chat: ChatSummary;
  /** Changes when the chat was read from disk again, and then `items` is all of it. */
  epoch: string;
  rev: number;
  items: ChatItem[];
}

/** A friend's turn on this computer that hasn't ended. */
export interface RunningTurn {
  id: string;
  at: number;
  who: Who;
  name: string;
  grantId: string;
  tool: string;
  project: string | null;
  usd: number;
  /** Null when they don't share their chats. */
  chatId: string | null;
  now: string | null;
  /** You pressed stop, and it hasn't ended yet. */
  stopping: boolean;
  /** What is unusual about it, unless you dismissed that. */
  warnings: TurnWarning[];
}

export interface TurnWarning {
  /** "fast" is for money, "limit" for your 5-hour limit, "steps" for failed steps and "turns" for failed turns. */
  kind: "fast" | "limit" | "steps" | "turns";
  /** Why it is there, in a sentence. */
  text: string;
  at: number;
}

/* Your own turns on friends' tools. */

/** One thing that happened between the two computers. */
export interface LinkStep {
  what: "connect" | "answer" | "sendProject" | "bringBack";
  at: number;
  ms: number;
  ok: boolean;
  /** Why it didn't work, or how it did. */
  detail: string | null;
}

/** A turn you ran on a friend's tool, or a try to open it that failed. */
export interface OwnTurn {
  id: string;
  /** "open" when the tool didn't open, so there was no turn. */
  kind: "turn" | "open";
  at: number;
  ms: number | null;
  lenderPeerId: string;
  lenderName: string;
  grantId: string;
  tool: string;
  project: string | null;
  model: string | null;
  /** Null when their app doesn't say, or the turn never got that far. */
  usd: number | null;
  tokens: number | null;
  end: TurnEnd;
  why: TurnReason | null;
  /** What T3 Code was told went wrong. */
  error: string | null;
  steps: LinkStep[];
  /** How many times in a row the same thing happened, for "open". */
  times: number;
}

export interface OwnTurnPage {
  turns: OwnTurn[];
  all: number;
  usd: number;
  failed: number;
}

/** What a desktop notification is about, to open it when it is clicked. */
export type NoticeAbout = { kind: "turn"; turnId: string } | { kind: "ask" } | { kind: "borrowed"; grantId: string } | { kind: "limits" };

/** Whether someone whose tools you use may see your chats with them. */
export interface ChatSharing {
  lenderPeerId: string;
  lenderName: string;
  /** Null until you have seen the notice. Nothing is shared before that. */
  share: boolean | null;
}
