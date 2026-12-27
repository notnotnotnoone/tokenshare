/**
 * Stand-in backend for `npm run dev` in a normal browser tab. Never loaded by the desktop app or a production build.
 * Pick a situation with ?sample=empty, manual, one, many, paused, drained, spent, onmaya, signedout, bare, nosquad, alone, duo,
 * offers, port, offline, update or update-mac. "busy" has everything that asks for attention: a warning, a friend asking
 * for more and the notice about chats. "quiet" has no chats at all.
 */
import type { BorrowedGrant, Check, CodePreview, DashboardSnapshot, Ends, Goal, Grant, GrantPolicy, MemberScore, Offer, PlanLeft, PlanWindow, Recipient, Redeemed, Report, Setup, Squad, SquadChoice, SquadMember, ToolCheck, TurnQuery, UsageQuery } from "../types";
import type { CreateGrantInput, ShareLimits, ShareWithInput } from "./api";
import { planWindow } from "./model";
import { sampleChats } from "./sampleChats";
import { sampleHistory } from "./sampleHistory";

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

const mate = (peerId: string, name: string, online = true, plans: PlanLeft[] = []): SquadMember => ({
  peerId,
  name,
  online,
  plans,
  plansAt: plans.length ? iso(online ? 0 : -190 * MIN) : null,
});
const left = (tool: string, session: number, weekly: number): PlanLeft => ({
  tool,
  windows: [
    { window: "session", left: session, resetsAt: iso(110 * MIN) },
    { window: "weekly", left: weekly, resetsAt: iso(4000 * MIN) },
  ],
});
const me = () => mate("me", "Robin");

const nightShift = (): Squad => ({ id: "squad-night", name: "Night Shift", members: [me(), mate("maya", "Maya", true, [left("Claude Code", 41, 66), left("OpenCode", 100, 88)]), mate("jonas", "Jonas", true, [left("Claude Code", 71, 34)]), mate("tom", "Tom", false, [left("Claude Code", 8, 52)])] });

/** Something of yours sent straight to people in a squad. */
function sent(squadId: string, to: Recipient[], g: Grant, everyone = false, startSecs: number | null = null): Grant {
  return { ...g, id: `direct-${to.map((one) => one.peerId).join("-")}-${g.localProviderId}`, borrowerName: everyone ? "Everyone" : to[0].name, direct: { squadId, everyone, startSecs, to } };
}

const to = (peerId: string, name: string, answer: Recipient["answer"] = "accepted"): Recipient => ({ peerId, name, answer });

/** Something someone in a squad shared with you. */
function given(squadId: string, peerId: string, name: string, tool: string, over: Partial<BorrowedGrant["quota"]>, p: GrantPolicy): BorrowedGrant {
  const from = borrowed(name, tool, over, p);
  const providerInstanceId = `ts-from-${peerId}-${tool.toLowerCase().replace(/\W/g, "")}`;
  return { ...from, ticket: { ...from.ticket, lenderNodeId: peerId, providerInstanceId }, quota: { ...from.quota, providerInstanceId }, direct: { tool, squadId } };
}

const offer = (lenderPeerId: string, lenderName: string, tools: string[], p: GrantPolicy, startSecs: number | null): Offer => ({
  id: `offer-${lenderPeerId}`,
  squadId: "squad-night",
  lenderPeerId,
  lenderName,
  tools,
  policy: p,
  startSecs,
  receivedAt: iso(-20 * MIN),
});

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
    sent("squad-night", [to("tom", "Tom", "waiting")], onPlan(grant("Tom", "claude-code", 270, [0, 0, 0], planPolicy("weekly", 10, null)), 0), false, 7 * 86_400),
    { ...sent("squad-night", [to("maya", "Maya")], onPlan(grant("Maya", "claude-code", 130, [6.2, 1_840_000, 41], planPolicy("session", 30, 6.4 * DAY)), 11)), id: "grant-maya" },
    sent(
      "squad-night",
      [to("maya", "Maya"), to("jonas", "Jonas", "asked"), to("tom", "Tom", "waiting")],
      onPlan(grant("Everyone", "opencode", 130, [1.1, 420_000, 9], planPolicy("session", 25, 6.4 * DAY)), 4),
      true,
    ),
    onPlan(grant("Lena", "claude-code", 1000, [0, 0, 0], planPolicy("session", 20, -60)), 0),
    grant("Alex", "claude-code", -400, [3.1, 900_000, 12], policy(), true),
  ],
  borrowedGrants: [
    given("squad-night", "jonas", "Jonas", "Claude Code", {}, planPolicy("session", 30, 20 * DAY)),
    given("squad-night", "maya", "Maya", "Claude Code", { usedPercent: 68 }, planPolicy("weekly", 40, 5 * DAY)),
    borrowed("Lena", "OpenCode", { online: false, usedPercent: 12, lenderRemainingPct: 54, lenderFloorPct: null, resetsAt: iso(-20 * MIN) }),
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
  squads: [nightShift()],
  squadChoices: [],
  offers: [],
  extras: {},
  runningTurns: [],
  chatSharing: [],
  keepChatsDays: 30,
  asks: {},
  askedForMore: [],
  notify: true,
};

const fresh = ["empty", "signedout", "bare"].includes(scenario);
const ready = (): ToolCheck => ({ status: "ready", checkedAt: new Date().toISOString() });
const setup: Setup = {
  version: "1.0.0",
  tools: state.localProviders.map((p) => ({ id: p.id, found: scenario !== "bare", needsDownload: fresh && p.id === "claude-code", check: fresh ? null : ready() })),
  t3Installed: scenario !== "bare",
  keepRunning: !fresh,
  startWithComputer: !fresh,
};

if (fresh) {
  Object.assign(state, { lenderRemainingPct: 100, issuedGrants: [], borrowedGrants: [], activeSessions: [], leaderboard: [], squads: [], offers: [] });
}
if (scenario === "nosquad") {
  state.squads = [];
  state.issuedGrants = state.issuedGrants.filter((g) => !g.direct);
  state.borrowedGrants = state.borrowedGrants.filter((b) => !b.direct);
  state.activeSessions = [];
}
if (scenario === "alone") {
  Object.assign(state, { squads: [{ id: "squad-new", name: "", members: [me()] }], issuedGrants: [], borrowedGrants: [], activeSessions: [], leaderboard: [] });
}
if (scenario === "duo") {
  const maya = nightShift();
  Object.assign(maya, { name: "", members: maya.members.slice(0, 2) });
  state.squads = [maya];
  state.issuedGrants = state.issuedGrants.filter((g) => g.id === "grant-maya");
  state.borrowedGrants = state.borrowedGrants.filter((b) => b.ticket.lenderNodeId === "maya");
}
if (scenario === "offers") {
  state.squads.push({ id: "squad-work", name: "", members: [me(), mate("wei", "Wei"), mate("sam", "Sam"), mate("ana", "Ana", false), mate("bart", "Bartholomew Featherstone")] });
  state.offers = [
    offer("tom", "Tom", ["Claude Code"], planPolicy("session", 20, null), 7 * 86_400),
    offer("wei", "Wei", ["OpenCode", "Claude Code"], policy({ mode: "perFriendBudget", maxCostUsd: 15, windowSecs: null }), 86_400),
  ];
}
if (scenario === "onmaya") {
  state.usingGrants = ["grant-from-maya-claudecode"];
  state.activeSessions.push({ sessionId: "s-jonas", grantId: "direct-maya-jonas-tom-opencode", borrowerName: "Jonas", borrowerPeerId: "jonas", providerLabel: "OpenCode", startedAt: iso(-90_000) });
}
if (scenario === "spent") {
  const quota = state.providerQuotas["claude-code"];
  quota.windows[0].usedPercent = 100;
  quota.remainingPct = 0;
}
if (scenario === "drained") {
  // Robin promised more of the week than is left, and Jonas ran out of 5-hour limit on their own.
  const quota = state.providerQuotas["claude-code"];
  quota.windows[1].usedPercent = 96;
  quota.remainingPct = 4;
  Object.assign(state.borrowedGrants[0].quota, { usedPercent: 100, lenderRemainingPct: 0 });
  // And Maya went offline, so nobody can take a Squad chat.
  state.borrowedGrants[1].quota.online = false;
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

/** Best first: ready before nothing left before offline, then by how much there is. */
function squadChoices(): SquadChoice[] {
  const order = ["ready", "busy", "empty", "paused", "offline"];
  const shares = state.borrowedGrants.filter((b) => b.direct && !b.quota.revoked);
  return [...new Set(shares.map((b) => b.direct!.tool))].map((tool) => ({
    id: `squad-tool-${tool.toLowerCase().replace(/\W/g, "")}`,
    tool,
    name: `Squad's ${tool}`,
    inT3: true,
    people: shares
      .filter((b) => b.direct!.tool === tool)
      .map(({ ticket, quota }) => ({
        peerId: ticket.lenderNodeId,
        name: ticket.lenderName,
        standing: quota.paused ? ("paused" as const) : !quota.online ? ("offline" as const) : quota.usedPercent >= 100 ? ("empty" as const) : state.usingGrants.includes(ticket.grantId) ? ("busy" as const) : ("ready" as const),
        resetsAt: quota.resetsAt ?? null,
        room: ((quota.planShare?.percent ?? 0) * (quota.planShare?.window === "weekly" ? 10 : 1) * (100 - quota.usedPercent)) / 100,
      }))
      .sort((a, b) => order.indexOf(a.standing) - order.indexOf(b.standing) || b.room - a.room)
      .map(({ room: _, ...person }) => person),
    last: { peerId: "maya", name: "Maya", at: iso(-42 * MIN) },
  }));
}

const past = sampleHistory(state);
const chats = sampleChats(scenario, state);
if (scenario === "busy") {
  state.askedForMore = [{ grantId: "grant-maya", peerId: "maya", name: "Maya", tool: "Claude Code", at: iso(-3 * MIN), unit: "percent", now: 30, most: 100 }];
}

let lastTurn = start;

/** One made-up turn every five seconds, so the live tile has something to show. */
function advance() {
  while (Date.now() - lastTurn > 5000) {
    lastTurn += 5000;
    past.tick(lastTurn);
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
      members: [mate(state.nodeId, state.displayName), mate("maya", "Maya"), mate("wei", "Wei"), mate("sam", "Sam", false)],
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

function endOf(ends: Ends, providerId: string): string | null {
  if (ends.kind === "never") return null;
  if (ends.kind === "after") return new Date(Date.now() + ends.secs * 1000).toISOString();
  const resetsAt = planWindow(state.providerQuotas[providerId], ends.window)?.resetsAt;
  if (!resetsAt) throw new Error("TokenShare can't read when that limit resets. Pick a length of time instead.");
  return resetsAt;
}

/** Adds one grant per tool, the way one code or one share covers several. */
function issue(name: string, { localProviderIds, ends, ...rest }: ShareLimits, direct: Grant["direct"] = null): Grant[] {
  const made = Date.now();
  const grants = localProviderIds.map((id, i) => ({
    ...grant(name, id, (rest.windowSecs ?? 0) / 60, [0, 0, 0], { ...rest, expiresAt: direct?.startSecs ? null : endOf(ends, id) }),
    id: `grant-${made}-${i}`,
    codeId: `code-${made}`,
    createdAt: new Date(made).toISOString(),
    direct,
  }));
  state.issuedGrants.push(...grants);
  return grants;
}

function shareWith({ squadId, to: peerId, ...limits }: ShareWithInput) {
  const people = squadOf(squadId).members.filter((m) => m.peerId !== state.nodeId && (!peerId || m.peerId === peerId));
  if (!people.length) throw new Error("There is nobody to share with yet.");
  const answers = people.map((m) => to(m.peerId, m.name, m.online ? "asked" : "waiting"));
  const startSecs = limits.ends.kind === "after" ? limits.ends.secs : null;
  return issue(peerId ? people[0].name : "Everyone", limits, { squadId, everyone: !peerId, startSecs, to: answers });
}

function answerOffer(id: unknown, accept: boolean) {
  const found = state.offers.find((o) => o.id === id);
  if (!found) throw new Error("That share is gone. They may have taken it back.");
  state.offers = state.offers.filter((o) => o !== found);
  if (!accept) return;
  const p = { ...found.policy, expiresAt: found.startSecs ? new Date(Date.now() + found.startSecs * 1000).toISOString() : found.policy.expiresAt };
  state.borrowedGrants.push(...found.tools.map((tool) => given(found.squadId, found.lenderPeerId, found.lenderName, tool, { usedPercent: 0 }, p)));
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
      chats.tick();
      state.runningTurns = chats.running();
      state.squadChoices = squadChoices();
      state.chatSharing = [...new Map(state.borrowedGrants.map(({ ticket }) => [ticket.lenderNodeId, ticket.lenderName]))].map(([lenderPeerId, lenderName]) => ({ lenderPeerId, lenderName, share: chats.choice(lenderPeerId) }));
      state.pace = Object.fromEntries(
        Object.keys(state.providerQuotas).map((id) => [id, { session: past.data.pace(id, "session", Date.now()), weekly: past.data.pace(id, "weekly", Date.now()) }]),
      );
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
      const { borrowerName, ...limits } = args.input as CreateGrantInput;
      return structuredClone({ grants: issue(borrowerName, limits), ticketCode: `TS-SAMPLE-${CODE}` });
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
      if (args.shareChats !== null) chats.choose(borrowed("Lena", "x", {}).ticket.lenderNodeId, Boolean(args.shareChats));
      return redeem(String(args.code), Boolean(args.autoConfigureT3));
    case "create_squad": {
      const squad: Squad = { id: `squad-${Date.now()}`, name: String(args.name).trim(), members: [mate(state.nodeId, state.displayName)] };
      state.squads.push(squad);
      return structuredClone(squad);
    }
    case "get_squad_code":
      squadOf(args.squadId);
      return `SQ-SAMPLE-${CODE}`;
    case "share_with":
      return structuredClone({ grants: shareWith(args.input as ShareWithInput) });
    case "answer_offer":
      if (args.accept && args.shareChats !== null) chats.choose(String(state.offers.find((one) => one.id === args.offerId)?.lenderPeerId), Boolean(args.shareChats));
      return answerOffer(args.offerId, Boolean(args.accept));
    case "leave_squad":
      state.squads = state.squads.filter((s) => s.id !== args.squadId);
      return;
    case "get_setup":
      return structuredClone(setup);
    case "check_update":
      await wait(600);
      return scenario.startsWith("update") ? { version: "0.4.4", install: scenario === "update-mac" ? "page" : "app" } : null;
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
    case "get_turns":
      return structuredClone(past.data.listTurns(args as unknown as TurnQuery));
    case "get_blocked":
      return structuredClone([...past.data.blocked].sort((a, b) => b.at - a.at));
    case "get_split":
      return structuredClone(past.data.split(String(args.providerId), Date.now()));
    case "get_usage":
      return structuredClone(past.data.usage(args as unknown as UsageQuery, Date.now()));
    case "get_chats":
      return structuredClone(chats.list());
    case "get_chat":
      return structuredClone(chats.read(String(args.chatId), args.epoch as string | null, Number(args.since)));
    case "get_chat_picture":
      return chats.picture(String(args.pictureId));
    case "stop_turn":
      return chats.stop(String(args.turnId));
    case "dismiss_warning":
      return chats.dismiss(String(args.turnId), String(args.kind));
    case "get_own_turns":
      return structuredClone(chats.own(args as { grantId: string | null; wasted: boolean; skip: number; limit: number }));
    case "set_chat_sharing":
      return chats.choose(String(args.lenderPeerId), Boolean(args.share));
    case "ask_more":
      state.asks[String(args.grantId)] = { at: new Date().toISOString(), answer: "asked" };
      return;
    case "answer_more": {
      const target = byId(args.grantId);
      if (args.size !== null && target?.policy.planShare) target.policy.planShare.percent = Number(args.size);
      state.askedForMore = state.askedForMore.filter((one) => one.grantId !== args.grantId);
      return;
    }
    case "set_notify":
      state.notify = Boolean(args.on);
      return;
    case "list_extras":
      return [
        { id: "skill:diagnose", name: "diagnose", kind: "skill", description: "Disciplined diagnosis loop for hard bugs and performance regressions.", recommended: true },
        { id: "skill:impeccable", name: "impeccable", kind: "skill", description: "Design, redesign, critique, audit, polish or animate a frontend.", recommended: true },
        { id: "skill:playwright-skill", name: "playwright-skill", kind: "skill", description: "Complete browser automation with Playwright.", recommended: false },
        { id: "plugin:superpowers", name: "superpowers", kind: "skill", description: "14 skills from this plugin.", recommended: false },
        { id: "connector:21st", name: "21st.dev", kind: "connector", description: "Search and copy UI components, and check UI code. Uses your account's allowance.", recommended: true },
      ];
    case "set_extras":
      if (args.ids) state.extras[String(args.key)] = args.ids as string[];
      else delete state.extras[String(args.key)];
      return;
    case "acknowledge_state_recovery":
      state.stateLoadError = null;
      return;
    default:
      throw new Error(`No sample answer for ${command}`);
  }
}
