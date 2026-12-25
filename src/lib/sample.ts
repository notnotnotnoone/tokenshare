/**
 * Stand-in backend for `npm run dev` in a normal browser tab. Never loaded by the desktop app or a production build.
 * Pick a situation with ?sample=empty, manual, one, many, paused, signedout, bare or offline.
 */
import type { BorrowedGrant, DashboardSnapshot, Grant, GrantPolicy, MemberScore, Setup, ToolCheck } from "../types";

const MIN = 60_000;
const start = Date.now();
const scenario = new URLSearchParams(location.search).get("sample") ?? "full";
const iso = (msFromNow: number) => new Date(start + msFromNow).toISOString();

function policy(over: Partial<GrantPolicy> = {}): GrantPolicy {
  return { mode: "combined", maxCostUsd: 15, maxTokens: null, lenderMinRemainingPct: 30, windowSecs: 18_000, ...over };
}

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

function borrowed(name: string, tool: string, over: Partial<BorrowedGrant["quota"]>): BorrowedGrant {
  const grantId = `grant-from-${name.toLowerCase()}`;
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
      policy: policy({ lenderMinRemainingPct: 25 }),
    },
    quota: {
      grantId,
      providerInstanceId,
      displayName,
      policyMode: "combined",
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

const state: DashboardSnapshot = {
  nodeId: "me",
  displayName: "Robin",
  lendingEnabled: scenario !== "paused",
  daemonPort: 4242,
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
    grant("Tom", "claude-code", 270, [0.8, 210_000, 6], policy({ maxCostUsd: 10 })),
    grant("Maya", "claude-code", 130, [6.2, 1_840_000, 41]),
    grant("Alex", "claude-code", -400, [3.1, 900_000, 12], policy(), true),
  ],
  borrowedGrants: [
    borrowed("Jonas", "Claude Code", {}),
    borrowed("Maya", "OpenCode", { online: false, usedPercent: 12, lenderRemainingPct: 54, lenderFloorPct: null, resetsAt: iso(-20 * MIN) }),
  ],
  activeSessions: [
    { sessionId: "s-maya", grantId: "grant-maya", borrowerName: "Maya", providerLabel: "Claude Code", startedAt: iso(-134_000) },
  ],
  leaderboard: [
    member("maya", "Maya", 48.2, 11.4),
    member("me", "Robin", 22.1, 17.9),
    member("jonas", "Jonas", 14, 19.5),
    member("tom", "Tom", 1.2, 36.7),
  ],
};

const fresh = ["empty", "signedout", "bare"].includes(scenario);
const ready = (): ToolCheck => ({ status: "ready", checkedAt: new Date().toISOString() });
const setup: Setup = {
  tools: state.localProviders.map((p) => ({ id: p.id, found: scenario !== "bare", needsDownload: fresh && p.id === "claude-code", check: fresh ? null : ready() })),
  t3Installed: scenario !== "bare",
  keepRunning: !fresh,
  startWithComputer: !fresh,
};

if (fresh) {
  Object.assign(state, { lenderRemainingPct: 100, issuedGrants: [], borrowedGrants: [], activeSessions: [], leaderboard: [] });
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
      if (g.policy.maxCostUsd) g.usage.usedCostUsd = Math.min(g.policy.maxCostUsd, g.usage.usedCostUsd + cost);
    }
  }
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function sampleInvoke(command: string, args: Record<string, unknown>): Promise<unknown> {
  await wait(command === "accept_ticket" ? 700 : 30);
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
    case "create_grant": {
      const input = args.input as GrantPolicy & { borrowerName: string; localProviderId: string };
      const { borrowerName, localProviderId, ...rest } = input;
      const created = grant(borrowerName, localProviderId, (rest.windowSecs ?? 0) / 60, [0, 0, 0], rest);
      created.id += `-${Date.now()}`;
      created.createdAt = new Date().toISOString();
      state.issuedGrants.push(created);
      return { grant: created, ticketCode: `TS-SAMPLE-${"x7Kq2mXr91Tb".repeat(24)}` };
    }
    case "get_grant_ticket":
      if (!byId(args.grantId)) throw new Error("Grant not found");
      return `TS-SAMPLE-${"x7Kq2mXr91Tb".repeat(24)}`;
    case "revoke_grant": {
      const target = byId(args.grantId);
      if (target) target.revoked = true;
      state.activeSessions = state.activeSessions.filter((s) => s.grantId !== args.grantId);
      return;
    }
    case "accept_ticket": {
      if (!String(args.ticketCode).startsWith("TS-")) throw new Error("ticket must start with 'TS-'");
      const added = borrowed("Lena", "Claude Code", { usedPercent: 0 });
      added.t3Configured = Boolean(args.autoConfigureT3);
      state.borrowedGrants = [...state.borrowedGrants.filter((b) => b.ticket.grantId !== added.ticket.grantId), added];
      return { ...added, usageConnected: added.t3Configured };
    }
    case "get_setup":
      return structuredClone(setup);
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
    default:
      throw new Error(`No sample answer for ${command}`);
  }
}
