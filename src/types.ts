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
  | { kind: "friend"; lenderName: string; tools: string[]; policy: GrantPolicy }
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
  offers: Offer[];
  /** Chosen skills and connectors, by a peer id, `code:<name>` or `everyone:<squad id>`. */
  extras: Record<string, string[]>;
}
