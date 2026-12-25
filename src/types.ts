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
  /** Set when this grant feeds a squad's pool. It is not shown as a friend. */
  squadId?: string | null;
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

export interface PoolUser {
  peerId: string;
  name: string;
  since: string;
}

/** Something one member put in the pool. */
export interface PoolShare {
  grantId: string;
  /** The tool's name, like "Claude Code". */
  tool: string;
  planShare?: PlanShare | null;
  maxCostUsd?: number | null;
  expiresAt?: string | null;
  /** Percent of this share already used, 0 to 100. */
  usedPercent: number;
  /** The part of `usedPercent` that went on the owner's own use, not the squad's. */
  ownerUsedPercent: number;
  /** Why it can't be used now. "planEmpty" is the owner's plan running out, whoever used it. */
  stopped?: "paused" | "used" | "planEmpty" | "unreadable" | "other" | null;
  /** Who is running on it now. */
  users: PoolUser[];
  resetsAt?: string | null;
}

export interface SquadMember {
  peerId: string;
  name: string;
  /** Whether we could reach them the last time we tried. Always true for you. */
  online: boolean;
  shares: PoolShare[];
}

/** One tool the whole squad can use as a single provider. */
export interface PoolTool {
  tool: string;
  t3Configured: boolean;
  /** The share your next session runs on, as far as we know. */
  nextGrantId?: string | null;
}

export interface Squad {
  id: string;
  name: string;
  /** Includes you, and nobody who has left. */
  members: SquadMember[];
  tools: PoolTool[];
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
}
