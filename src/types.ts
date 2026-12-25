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

export interface GrantPolicy {
  mode: PolicyMode;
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
}

export interface BorrowedGrantQuotaState {
  grantId: string;
  providerInstanceId: string;
  displayName: string;
  policyMode: PolicyMode;
  usedPercent: number;
  lenderRemainingPct?: number | null;
  lenderFloorPct?: number | null;
  resetsAt?: string | null;
  online: boolean;
  revoked: boolean;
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

export interface Setup {
  tools: ToolSetup[];
  t3Installed: boolean;
  keepRunning: boolean;
  /** Null where it can't be turned on. */
  startWithComputer?: boolean | null;
}

export interface AddedGrant extends BorrowedGrant {
  /** Whether T3 Code will show how much is left. */
  usageConnected: boolean;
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
  leaderboard: MemberScore[];
}
