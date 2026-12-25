/**
 * Stand-in backend for `npm run dev` in a normal browser tab. Never loaded by the desktop app or a production build.
 * Pick a situation with ?sample=empty, manual, one, many, paused, drained, spent, onmaya, signedout, bare, nosquad, port, offline,
 * update or update-mac.
 */
import type { BorrowedGrant, Check, CodePreview, DashboardSnapshot, Ends, Goal, Grant, GrantPolicy, MemberScore, PlanWindow, PoolShare, Redeemed, Report, Setup, Squad, SquadMember, ToolCheck } from "../types";
import type { ContributeInput, CreateGrantInput } from "./api";
import { planWindow } from "./model";

const MIN = 60_000;
const start = Date.now();
const scenario = new URLSearchParams(location.search).get("sample") ?? "full";
const iso = (msFromNow: number) => new Date(start + msFromNow).toISOString();

function policy(over: Partial<GrantPolicy> = {}): GrantPolicy {
  return { mode: "combined", maxCostUsd: 15, maxTokens: null, lenderMinRemainingPct: 30, windowSecs: 18_000, ...over };
}

const DAY = 1440;

const planPolicy = (window: PlanWindow, percent: number, endsInMinutes: number | null): GrantPolicy =>
  policy({
    mode: "perFriendBudget",
    maxCostUsd: null,
    lenderMinRemainingPct: null,
    windowSecs: null,
    planShare: { window, percent },
    expiresAt: endsInMinutes === null ? null : iso(endsInMinutes * MIN),
  });

function grant(name: string, provider: string, minutesLeft: number, usage: [number, number, number], p = policy(), revoked = false): Grant {
  return {
    id: `grant-${name.toLowerCase().replace(/\W/g, "")}`,
    providerInstanceId: `ts-robin-${provider}-${name.toLowerCase()}`,
    label: `Robin's ${provider}`,
    lenderName: "Robin",
    borrowerName: name,
    localProviderId: provider,
    secret: "sample",
    policy: p,
    usage: {
      usedCostUsd: usage[0],
      usedTokens: usage[1],
      turns: usage[2],
      windowStartedAt: iso(minutesLeft * MIN - (p.windowSecs ?? 18_000) * 1000),
    },
    revoked,
    createdAt: iso(-minutesLeft * MIN * 9),
  };
}

function onPlan(g: Grant, planUsedPct: number, over: Partial<Grant> = {}): Grant {
  const resets = g.policy.planShare?.window === "weekly" ? 4000 : 192;
  return { ...g, usage: { ...g.usage, planUsedPct, planResetsAt: iso(resets * MIN) }, ...over };
}

function borrowed(name: string, tool: string, over: Partial<BorrowedGrant["quota"]>, p = policy({ lenderMinRemainingPct: 25 })): BorrowedGrant {
  const grantId = `grant-from-${name.toLowerCase()}-${tool.toLowerCase().replace(/\W/g, "")}`;
  const providerInstanceId = `ts-${name.toLowerCase()}-sample`;
  const displayName = `${name}'s ${tool}`;
  return {
    ticket: {
      grantId,
      providerInstanceId,
      displayName,
      lenderName: name,
      lenderNodeId: "sample4f1c9a7be2d05836aa1b2c3d4e5f60718293a4b5c6d7e8f901234567890",
      lenderRelayUrl: "https://relay.sample.invalid/",
      lenderDirectAddrs: ["192.0.2.10:51234"],
      policy: p,
    },
    quota: {
      grantId,
      providerInstanceId,
      displayName,
      policyMode: p.mode,
      planShare: p.planShare,
      expiresAt: p.expiresAt,
      usedPercent: 35,
      lenderRemainingPct: 71,
      lenderFloorPct: 25,
      resetsAt: iso(110 * MIN),
      online: true,
      revoked: false,
      ...over,
    },
    t3Configured: true,
    addedAt: iso(-3000 * MIN),
  };
}

const member = (peerId: string, displayName: string, donatedUsd: number, consumedUsd: number): MemberScore => ({
  peerId,
  displayName,
  donatedUsd,
  consumedUsd,
  netUsd: donatedUsd - consumedUsd,
  donatedTokens: 0,
  consumedTokens: 0,
  turnsDonated: 0,
  turnsConsumed: 0,
});

const poolShare = (grantId: string, tool: string, window: PlanWindow, percent: number, usedPercent: number, expiresAt: string | null = null): PoolShare => ({
  grantId,
  tool,
  planShare: { window, percent },
  maxCostUsd: null,
  expiresAt,
  usedPercent,
  ownerUsedPercent: 0,
  users: [],
  resetsAt: iso((window === "session" ? 150 : 4000) * MIN),
});

const mate = (peerId: string, name: string, online: boolean, shares: PoolShare[]): SquadMember => ({ peerId, name, online, shares });

const nightShift = (): Squad => ({
  id: "squad-night",
  name: "Night Shift",
  members: [
    mate("me", "Robin", true, [poolShare("pool-me", "Claude Code", "weekly", 10, 20, iso(4000 * MIN))]),
    mate("maya", "Maya", true, [{ ...poolShare("pool-maya", "Claude Code", "weekly", 40, 32), users: [{ peerId: "jonas", name: "Jonas", since: iso(-400_000) }] }, poolShare("pool-maya-o", "OpenCode", "session", 50, 10)]),
    mate("jonas", "Jonas", true, [poolShare("pool-jonas", "Claude Code", "session", 30, 65)]),
    mate("tom", "Tom", false, [poolShare("pool-tom", "OpenCode", "weekly", 25, 0)]),
  ],
  tools: [
    { tool: "Claude Code", t3Configured: true, nextGrantId: "pool-maya" },
    { tool: "OpenCode", t3Configured: true, nextGrantId: "pool-maya-o" },
  ],
});

/** The grant behind your own part of a pool, as the backend keeps it. */
const poolGrant = (percent: number, used: number) =>
  onPlan(grant("Night Shift", "claude-code", 270, [2.4, 610_000, 14], planPolicy("weekly", percent, 4000)), used, { id: "pool-me", squadId: "squad-night" });

const state: DashboardSnapshot = {
  nodeId: "me",
  displayName: "Robin",
  lendingEnabled: scenario !== "paused",
  daemonPort: 4242,
  portProblem: scenario === "port" ? "TokenShare can't use port 4242 on this computer (it is already in use)." : null,
  stateLoadError: scenario === "recovery" ? "TokenShare couldn't read your previous state file and started with a fresh backup." : null,
  lenderRemainingPct: 62,
  providerQuotas: {
    "claude-code": {
      source: "t3Code",
      checkedAt: iso(-70_000),
      windows: [
        { id: "five_hour", label: "Session", usedPercent: 38, resetsAt: iso(192 * MIN) },
        { id: "seven_day", label: "Weekly", usedPercent: 21, resetsAt: iso(4000 * MIN) },
      ],
      remainingPct: 62,
    },
    opencode: {
      source: "t3Code",
      checkedAt: iso(-70_000),
      windows: [
        { id: "go_rolling", label: "Go · Session", usedPercent: 0, resetsAt: iso(290 * MIN) },
        { id: "go_weekly", label: "Go · Weekly", usedPercent: 17, resetsAt: iso(5000 * MIN) },
        { id: "go_monthly", label: "Go · Monthly", usedPercent: 24, resetsAt: iso(26_000 * MIN) },
      ],
      remainingPct: 76,
    },
  },
  quotasUrl: "http://127.0.0.1:4242/quotas",
  shimPath: "C:\\Program Files\\TokenShare\\tokenshare-shim.exe",
  t3SettingsPath: "C:\\Users\\sample\\.t3\\userdata\\settings.json",
  localProviders: [
    { id: "claude-code", displayName: "Claude Code", kind: "claudeCode", commandPath: "claude-agent-acp", commandArgs: [], enabled: true },
    { id: "opencode", displayName: "OpenCode", kind: "openCode", commandPath: "opencode", commandArgs: ["acp"], enabled: true },
  ],
  issuedGrants: [
    grant("Priya", "opencode", 35, [5, 2_400_000, 58], policy({ maxCostUsd: 5 })),
    onPlan(grant("Tom", "claude-code", 270, [0.8, 210_000, 6], planPolicy("weekly", 10, 100)), 3),
    onPlan(grant("Maya", "claude-code", 130, [6.2, 1_840_000, 41], planPolicy("session", 30, 6.4 * DAY)), 11, { codeId: "code-maya" }),
    onPlan(grant("Maya", "opencode", 130, [1.1, 420_000, 9], planPolicy("session", 30, 6.4 * DAY)), 4, { id: "grant-maya-o", codeId: "code-maya" }),
    onPlan(grant("Lena", "claude-code", 1000, [0, 0, 0], planPolicy("session", 20, -60)), 0),
    grant("Alex", "claude-code", -400, [3.1, 900_000, 12], policy(), true),
    ...(scenario === "nosquad" ? [] : [poolGrant(10, 2)]),
  ],
  borrowedGrants: [
    borrowed("Jonas", "Claude Code", {}, planPolicy("session", 30, 20 * DAY)),
    borrowed("Maya", "OpenCode", { online: false, usedPercent: 12, lenderRemainingPct: 54, lenderFloorPct: null, resetsAt: iso(-20 * MIN) }),
  ],
  activeSessions: [
    { sessionId: "s-maya", grantId: "grant-maya", borrowerName: "Maya", providerLabel: "Claude Code", startedAt: iso(-134_000) },
  ],
  usingGrants: [],
  leaderboard: [
    member("maya", "Maya", 48.2, 11.4),
    member("me", "Robin", 22.1, 17.9),
    member("jonas", "Jonas", 14, 19.5),
    member("tom", "Tom", 1.2, 36.7),
  ],
  squads: scenario === "nosquad" ? [] : [nightShift()],
};

const fresh = ["empty", "signedout", "bare"].includes(scenario);
const ready = (): ToolCheck => ({ status: "ready", checkedAt: new Date().toISOString() });
const setup: Setup = {
  version: "0.4.1",
  tools: state.localProviders.map((p) => ({ id: p.id, found: scenario !== "bare", needsDownload: fresh && p.id === "claude-code", check: fresh ? null : ready() })),
  t3Installed: scenario !== "bare",
  keepRunning: !fresh,
  startWithComputer: !fresh,
};

if (fresh) {
  Object.assign(state, { lenderRemainingPct: 100, issuedGrants: [], borrowedGrants: [], activeSessions: [], leaderboard: [], squads: [] });
}
if (scenario === "onmaya") {
  state.usingGrants = ["pool-maya"];
  state.squads[0].members[0].shares[0].users = [{ peerId: "tom", name: "Tom", since: iso(-90_000) }];
  state.activeSessions = [{ sessionId: "s-tom", grantId: "pool-me", borrowerName: "Tom", borrowerPeerId: "tom", providerLabel: "Claude Code", startedAt: iso(-90_000) }];
}
if (scenario === "spent") {
  const quota = state.providerQuotas["claude-code"];
  quota.windows[0].usedPercent = 100;
  quota.remainingPct = 0;
  Object.assign(state.squads[0].members[0].shares[0], { usedPercent: 100, ownerUsedPercent: 80, stopped: "planEmpty", resetsAt: iso(192 * MIN) });
}
if (scenario === "drained") {
  // Robin promised more of the week than is left, and Jonas ran out of 5-hour limit on his own.
  const quota = state.providerQuotas["claude-code"];
  quota.windows[1].usedPercent = 96;
  quota.remainingPct = 4;
  const [me, , jonas] = state.squads[0].members;
  Object.assign(me.shares[0], { usedPercent: 60, ownerUsedPercent: 40 });
  Object.assign(jonas.shares[0], { usedPercent: 100, ownerUsedPercent: 35, stopped: "planEmpty" });
}
if (fresh || ["manual", "one"].includes(scenario)) state.providerQuotas = {};
if (scenario === "one") {
  state.issuedGrants = [grant("Maya", "claude-code", 290, [0, 0, 0], policy({ mode: "lenderSafetyFloor", maxCostUsd: null }))];
  state.borrowedGrants = [borrowed("Jonas", "Claude Code", { online: false, usedPercent: 0, lenderRemainingPct: null, resetsAt: null })];
  state.activeSessions = [];
  state.leaderboard = [];
}
if (scenario === "many") {
  state.localProviders.push(
    { id: "gemini", displayName: "Gemini CLI", kind: "customAcp", commandPath: "gemini", commandArgs: ["--acp"], enabled: true },
    { id: "goose", displayName: "Goose with a long name", kind: "customAcp", commandPath: "C:\\Tools\\goose\\goose.exe", commandArgs: ["acp"], enabled: true },
  );
  state.issuedGrants.push(
    grant("Bartholomew Featherstone", "claude-code", 7000, [1204.5, 91_000_000, 1204], policy({ maxCostUsd: 2500, windowSecs: 604_800 })),
    grant("Wei", "opencode", 200, [0, 1_310_000, 9], policy({ maxCostUsd: null, maxTokens: 2_000_000, lenderMinRemainingPct: 50 })),
    grant("Sam", "gemini", 290, [0.42, 60_000, 2], policy({ mode: "perFriendBudget", windowSecs: null })),
  );
  state.borrowedGrants.push(
    borrowed("Bartholomew Featherstone", "Gemini CLI", { usedPercent: 100, lenderRemainingPct: 20 }),
    borrowed("Priya", "OpenCode", { revoked: true, usedPercent: 100 }),
    borrowed("Wei", "OpenCode", { online: false, usedPercent: 100 }),
  );
  state.activeSessions.push(
    { sessionId: "s-bart", grantId: "grant-bartholomewfeatherstone", borrowerName: "Bart", providerLabel: "Claude Code", startedAt: iso(-4_000_000) },
    { sessionId: "s-wei", grantId: "grant-wei", borrowerName: "Wei", providerLabel: "OpenCode", startedAt: iso(-40_000) },
  );
  state.leaderboard.push(member("b", "Bartholomew Featherstone", 0, 1204.5), member("w", "Wei", 3, 3), member("p", "Priya", 0, 9.9));
}

let lastTurn = start;

/** One made-up turn every five seconds, so the live tile has something to show. */
function advance() {
  while (Date.now() - lastTurn > 5000) {
    lastTurn += 5000;
    if (!state.lendingEnabled) continue;
    for (const session of state.activeSessions) {
      const g = state.issuedGrants.find((x) => x.id === session.grantId);
      if (!g || g.revoked || (g.policy.maxCostUsd && g.usage.usedCostUsd >= g.policy.maxCostUsd)) continue;
      const cost = 0.04 + Math.random() * 0.16;
      g.usage.turns += 1;
      g.usage.usedTokens += Math.round(cost * 290_000);
      g.usage.usedCostUsd = Math.min(g.policy.maxCostUsd ?? Infinity, g.usage.usedCostUsd + cost);
      const share = g.policy.planShare;
      if (share) g.usage.planUsedPct = Math.min(share.percent, (g.usage.planUsedPct ?? 0) + cost);
    }
  }
}

function checks(goal: Goal, grantId: string | null): Report {
  const row = (id: string, title: string, neededTo: Goal, status: Check["status"], detail: string, fix: Check["fix"] = null): Check => ({ id, title, neededTo, status, detail, fix });
  const rows = [row("app", "TokenShare", "both", "ok", "Open and answering"), row("git", "Git", "both", "ok", "Ready")];
  if (goal !== "share") {
    rows.push(
      setup.t3Installed
        ? row("t3-code", "T3 Code", "borrow", "ok", "Ready")
        : row("t3-code", "T3 Code", "borrow", "fail", "Not set up here. It's where you use a friend's plan.", {
            what: "Install T3 Code from t3.codes/download, then open it once.",
            command: "winget install --id T3Tools.T3Code -e",
            askFirst: true,
          }),
    );
  }
  const from = state.borrowedGrants.find((b) => b.ticket.grantId === grantId);
  if (from) {
    const { displayName, lenderName } = from.ticket;
    rows.push({
      ...row(`friend:${grantId}`, displayName, "borrow", "friend", `${lenderName} can't be reached right now.`),
      messageForFriend: `I can't reach your TokenShare, so "${displayName}" isn't working for me. Can you check that your computer is on and awake, TokenShare is open and sharing is switched on?`,
    });
  }
  if (goal !== "borrow") {
    const here = setup.tools.filter((t) => t.found);
    const bad = here.some((t) => t.check?.status === "ready") ? "warn" : "fail";
    if (!here.length) {
      rows.push(
        row("tools", "A tool to share", "share", "fail", "Claude Code and OpenCode aren't on this computer. You need one of them to share.", {
          what: "Install the one you have a plan for, then sign in. This command is for Claude Code; OpenCode is at opencode.ai.",
          command: "irm https://claude.ai/install.ps1 | iex",
          askFirst: true,
        }),
      );
    }
    for (const tool of here) {
      const title = state.localProviders.find((p) => p.id === tool.id)?.displayName ?? tool.id;
      if (tool.check?.status === "ready") rows.push(row(`tool:${tool.id}`, title, "share", "ok", "Ready"));
      else if (tool.check?.status === "signedOut") {
        rows.push(row(`tool:${tool.id}`, title, "share", bad, "Signed out", { what: "Sign in yourself in a terminal, then test it again.", command: "claude auth login", askFirst: false }));
      } else rows.push(row(`tool:${tool.id}`, title, "share", bad, tool.needsDownload ? "Needs a 380 MB add-on" : "Not tested yet"));
    }
    rows.push(
      setup.keepRunning
        ? row("background", "Running in the background", "share", "ok", "Stays on when you close the window")
        : row("background", "Running in the background", "share", "warn", "Friends are cut off when you close the window."),
    );
  }
  const ok = !rows.some((r) => r.status === "fail");
  return { ok, goal, ready: { borrow: ok, share: ok }, paths: { cli: "tokenshare.exe" }, checks: rows };
}

const CODE = "x7Kq2mXr91Tb".repeat(24);
const newPolicy = () => planPolicy("session", 30, 7 * DAY);

function preview(code: string): CodePreview {
  if (code.length < 11) throw new Error("invalid base64url ticket payload");
  if (code.startsWith("SQ-SAMPLE")) return { kind: "squad", squadName: "Weekend Builders", invitedBy: "Maya", members: 3 };
  if (code.startsWith("TS-EXPIRED")) return { kind: "friend", lenderName: "Lena", tools: ["Claude Code"], policy: planPolicy("session", 20, -60) };
  if (code.startsWith("TS-SAMPLE")) return { kind: "friend", lenderName: "Lena", tools: ["Claude Code", "OpenCode"], policy: newPolicy() };
  throw new Error("invalid base64url ticket payload");
}

function redeem(code: string, addToT3: boolean): Redeemed {
  if (preview(code).kind === "squad") {
    const squad: Squad = {
      id: "squad-weekend",
      name: "Weekend Builders",
      members: [
        mate(state.nodeId, state.displayName, true, []),
        mate("maya", "Maya", true, [poolShare("pool-w", "Claude Code", "weekly", 20, 5)]),
        mate("wei", "Wei", true, []),
        mate("sam", "Sam", false, []),
      ],
      tools: [{ tool: "Claude Code", t3Configured: addToT3 }],
    };
    state.squads = [...state.squads.filter((s) => s.id !== squad.id), squad];
    return structuredClone({ kind: "squad", squad });
  }
  const grants = ["Claude Code", "OpenCode"].map((tool) => ({ ...borrowed("Lena", tool, { usedPercent: 0 }, newPolicy()), t3Configured: addToT3 }));
  const ids = grants.map((g) => g.ticket.grantId);
  state.borrowedGrants = [...state.borrowedGrants.filter((b) => !ids.includes(b.ticket.grantId)), ...grants];
  return structuredClone({ kind: "friend", grants, usageConnected: addToT3 });
}

function squadOf(id: unknown): Squad {
  const squad = state.squads.find((s) => s.id === id);
  if (!squad) throw new Error("That squad no longer exists.");
  return squad;
}

const mine = (squad: Squad) => squad.members.find((m) => m.peerId === state.nodeId)!;

function endOf(ends: Ends, providerId: string): string | null {
  if (ends.kind === "never") return null;
  if (ends.kind === "after") return new Date(Date.now() + ends.secs * 1000).toISOString();
  const resetsAt = planWindow(state.providerQuotas[providerId], ends.window)?.resetsAt;
  if (!resetsAt) throw new Error("TokenShare can't read when that limit resets. Pick a length of time instead.");
  return resetsAt;
}

function contribute({ squadId, localProviderId, planShare, usd, ends }: ContributeInput) {
  const squad = squadOf(squadId);
  const tool = state.localProviders.find((p) => p.id === localProviderId)?.displayName ?? localProviderId;
  const { shares } = mine(squad);
  const own = planShare ? planWindow(state.providerQuotas[localProviderId], planShare.window) : undefined;
  const expiresAt = endOf(ends, localProviderId);
  const together = (at: string | null | undefined) => (at && expiresAt ? Math.abs(Date.parse(at) - Date.parse(expiresAt)) < 10 * MIN : !at && !expiresAt);
  const same = shares.find((s) => s.tool === tool && together(s.expiresAt) && (planShare ? s.planShare?.window === planShare.window : !!s.maxCostUsd));
  if (same) {
    if (same.planShare && planShare) same.planShare.percent = Math.min(100, same.planShare.percent + planShare.percent);
    if (same.maxCostUsd && usd) same.maxCostUsd += usd;
    same.expiresAt = expiresAt;
  } else {
    shares.push({ grantId: `pool-${Date.now()}`, tool, planShare: planShare && { ...planShare }, maxCostUsd: usd, expiresAt, usedPercent: 0, ownerUsedPercent: 0, users: [], resetsAt: own?.resetsAt ?? null });
  }
  if (!squad.tools.some((t) => t.tool === tool)) squad.tools.push({ tool, t3Configured: true });
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function sampleInvoke(command: string, args: Record<string, unknown>): Promise<unknown> {
  await wait(command === "redeem_code" ? 700 : 30);
  if (scenario === "offline" && (command !== "get_dashboard" || Date.now() - start > 2000)) {
    throw new Error("Sample error: the backend did not answer.");
  }
  const byId = (id: unknown) => state.issuedGrants.find((g) => g.id === id);
  switch (command) {
    case "get_dashboard":
      advance();
      return structuredClone(state);
    case "set_profile":
      state.displayName = String(args.displayName).trim() || state.displayName;
      state.lenderRemainingPct = args.lenderRemainingPct as number | null;
      return;
    case "set_lending_enabled":
      state.lendingEnabled = Boolean(args.enabled);
      return;
    case "add_local_provider": {
      const input = args.input as { displayName: string; kind: "customAcp"; commandPath: string; commandArgs: string[] };
      const provider = { id: input.displayName.toLowerCase().replace(/\W+/g, "-"), enabled: true, ...input };
      state.localProviders = [...state.localProviders.filter((p) => p.id !== provider.id), provider];
      setup.tools = [...setup.tools.filter((t) => t.id !== provider.id), { id: provider.id, found: true, needsDownload: false }];
      return provider;
    }
    case "remove_local_provider": {
      const providerId = String(args.providerId);
      const target = state.localProviders.find((p) => p.id === providerId);
      if (!target) throw new Error(`Local provider ${providerId} not found`);
      if (target.kind !== "customAcp") throw new Error("Built-in tools cannot be removed.");
      state.localProviders = state.localProviders.filter((p) => p.id !== providerId);
      setup.tools = setup.tools.filter((t) => t.id !== providerId);
      return;
    }
    case "create_grant": {
      const { borrowerName, localProviderIds, ends, ...rest } = args.input as CreateGrantInput;
      const made = Date.now();
      const grants = localProviderIds.map((id, i) => ({
        ...grant(borrowerName, id, (rest.windowSecs ?? 0) / 60, [0, 0, 0], { ...rest, expiresAt: endOf(ends, id) }),
        id: `grant-${made}-${i}`,
        codeId: `code-${made}`,
        createdAt: new Date(made).toISOString(),
      }));
      state.issuedGrants.push(...grants);
      return structuredClone({ grants, ticketCode: `TS-SAMPLE-${CODE}` });
    }
    case "get_grant_ticket":
      if (!byId(args.grantId)) throw new Error("Grant not found");
      return `TS-SAMPLE-${CODE}`;
    case "revoke_grant": {
      const target = byId(args.grantId);
      const ended = state.issuedGrants.filter((g) => g === target || (target?.codeId && g.codeId === target.codeId));
      for (const g of ended) g.revoked = true;
      state.activeSessions = state.activeSessions.filter((s) => !ended.some((g) => g.id === s.grantId));
      return;
    }
    case "preview_code":
      return preview(String(args.code));
    case "redeem_code":
      return redeem(String(args.code), Boolean(args.autoConfigureT3));
    case "create_squad": {
      const squad: Squad = { id: `squad-${Date.now()}`, name: String(args.name).trim(), members: [mate(state.nodeId, state.displayName, true, [])], tools: [] };
      state.squads.push(squad);
      return structuredClone(squad);
    }
    case "get_squad_code":
      squadOf(args.squadId);
      return `SQ-SAMPLE-${CODE}`;
    case "contribute_to_squad":
      return contribute(args.input as ContributeInput);
    case "undo_squad_contribution": {
      const me = mine(squadOf(args.squadId));
      const grantId = String(args.grantId);
      const previousPercent = args.previousPercent as number | null | undefined;
      const share = me.shares.find((s) => s.grantId === grantId);
      if (!share) return;
      if (share.usedPercent > 0 || share.users.length > 0) {
        throw new Error("Someone has already started using that share, so it can't be undone.");
      }
      if (previousPercent == null || previousPercent <= 0) {
        me.shares = me.shares.filter((s) => s.grantId !== grantId);
      } else if (share.planShare) {
        share.planShare.percent = previousPercent;
      }
      return;
    }
    case "take_back_from_squad": {
      const me = mine(squadOf(args.squadId));
      me.shares = args.grantId ? me.shares.filter((s) => s.grantId !== args.grantId) : [];
      return;
    }
    case "leave_squad":
      state.squads = state.squads.filter((s) => s.id !== args.squadId);
      return;
    case "get_setup":
      return structuredClone(setup);
    case "check_update":
      await wait(600);
      return scenario.startsWith("update") ? { version: "0.4.2", install: scenario === "update-mac" ? "page" : "app" } : null;
    case "install_update":
      await wait(2500);
      if (scenario === "update-mac") return;
      throw new Error("The update didn't install, so you still have the old version. This is sample data.");
    case "get_checks":
      if (args.grantId) await wait(900);
      return checks(args.goal as Goal, args.grantId as string | null);
    case "get_agent_prompt":
      return `Sample prompt. Goal: ${String(args.goal)}. Problem: ${String(args.problem)}`;
    case "install_claude_helper":
      await wait(2500);
      setup.tools.forEach((t) => (t.needsDownload = false));
      return;
    case "test_tool": {
      await wait(1500);
      const tool = setup.tools.find((t) => t.id === args.providerId);
      const check: ToolCheck = scenario === "signedout" ? { ...ready(), status: "signedOut" } : ready();
      if (tool) tool.check = check;
      return check;
    }
    case "set_background":
      setup.keepRunning = Boolean(args.keepRunning);
      setup.startWithComputer = Boolean(args.startWithComputer);
      return;
    case "remove_borrowed_grant":
      state.borrowedGrants = state.borrowedGrants.filter((b) => b.ticket.grantId !== args.grantId);
      return;
    case "sync_all_peers":
      await wait(600);
      return;
    case "acknowledge_state_recovery":
      state.stateLoadError = null;
      return;
    default:
      throw new Error(`No sample answer for ${command}`);
  }
}
