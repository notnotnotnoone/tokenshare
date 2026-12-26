// Made-up history for `sample.ts`: a year of use by a few friends, run through the same code the app uses.
import { DAY_MS, HistoryData, HOUR_MS, STEP_MS, WINDOW_MS, type PlanReading, type UsageRow } from "../../backend/history/data";
import type { DashboardSnapshot, PastTurn, TurnReason, Who } from "../types";
import { planWindow } from "./model";

const MINUTE = 60_000;
const REASONS: TurnReason[] = ["connection", "stoppedByFriend", "repo", "notSentBack", "connection", "chatClosed", "tool", "planEmpty", "appClosed"];
const PROJECTS = ["garden-planner", "night-shift-site", "recipes", "pixel-quest"];

interface Someone {
  who: Who;
  name: string;
  /** Turns on a normal day, and what each costs. */
  turns: number;
  usd: number;
}
const FRIENDS: Record<string, Someone[]> = {
  "claude-code": [
    { who: "maya", name: "Maya", turns: 9, usd: 0.9 },
    { who: "jonas", name: "Jonas", turns: 5, usd: 0.7 },
    { who: "tom", name: "Tom", turns: 2, usd: 1.4 },
  ],
  opencode: [{ who: "priya", name: "Priya", turns: 4, usd: 0.2 }],
};

let seed = 7;
const random = () => ((seed = (seed * 48271) % 2147483647) - 1) / 2147483646;
const stepOf = (at: number) => Math.floor(at / STEP_MS) * STEP_MS;

/** Everything one plan was used for up to `now`, matching the limits the sample board shows. */
function fill(data: HistoryData, state: DashboardSnapshot, providerId: string, now: number): void {
  const quota = state.providerQuotas[providerId];
  const [session, weekly] = [planWindow(quota, "session"), planWindow(quota, "weekly")];
  if (!quota || !session?.resetsAt || !weekly?.resetsAt) return;
  const readAt = Date.parse(quota.checkedAt);
  const ends = { session: Date.parse(session.resetsAt), weekly: Date.parse(weekly.resetsAt) };
  const tool = state.localProviders.find((one) => one.id === providerId)?.displayName ?? providerId;
  const rows: UsageRow[] = [];
  const use = (at: number, ms: number, who: Who, points: number, usd: number) => {
    // Not one second from the future, and none after the last reading.
    if (at + ms > readAt) return;
    rows.push({ at: stepOf(at), ms, provider: providerId, who, usd, tokens: Math.round(usd * 290_000), session: points * 8, weekly: points });
  };

  const today = Math.floor(now / DAY_MS);
  const closedNights = [today - 3, today - 9];
  for (let day = today - 340; day <= today; day++) {
    // Two weeks off, and quieter weekends.
    if (day > today - 120 && day < today - 105) continue;
    const busy = (new Date(day * DAY_MS).getUTCDay() % 6 === 0 ? 0.35 : 1) * (0.5 + random());
    const exact = day > today - 31;
    for (const friend of FRIENDS[providerId] ?? []) {
      for (let n = Math.round(friend.turns * busy * (0.3 + random() * 1.3)); n > 0; n--) {
        const at = day * DAY_MS + (8 + random() * 14) * HOUR_MS;
        const ms = (0.5 + random() ** 3 * 22) * MINUTE;
        const usd = friend.usd * (0.2 + random() * 1.6);
        if (at + ms > readAt) continue;
        const steps = exact ? 3 + Math.floor(random() * 9) : 1;
        for (let i = 0; i < steps; i++) use(at + (ms * i) / steps, exact ? STEP_MS : HOUR_MS, friend.who, (usd * 0.35) / steps, usd / steps);
        if (day < today - 60) continue;
        const lost = random() < 0.13;
        const why = lost ? REASONS[Math.floor(random() * REASONS.length)] : null;
        const stopped = why === "stoppedByFriend" || why === "chatClosed";
        const turn: PastTurn = {
          id: `sample-${providerId}-${data.turns.size}`,
          at,
          ms: day < today - 45 ? null : why === "repo" ? 0 : ms,
          who: friend.who,
          name: friend.name,
          grantId: "sample",
          providerId,
          tool,
          project: day < today - 45 ? null : PROJECTS[Math.floor(random() * PROJECTS.length)],
          model: null,
          usd: why === "repo" ? 0 : usd,
          tokens: why === "repo" ? 0 : Math.round(usd * 290_000),
          steps: day < today - 45 ? null : Math.round(random() * 40),
          end: day < today - 45 ? "unknown" : why === null ? "done" : stopped ? "stopped" : "failed",
          why: day < today - 45 ? null : why,
        };
        data.loadTurn(turn);
      }
    }
    for (let hour = 9; hour < 23; hour++) if (random() < 0.55 * busy) use(day * DAY_MS + (hour + random()) * HOUR_MS, 10 * MINUTE, "you", 0.2 + random() * 0.9, 0);
    if (closedNights.includes(day)) use(day * DAY_MS + 2 * HOUR_MS, 5 * HOUR_MS, "closed", 2.4, 0);
  }

  // Bends the current limits to what the board says, so the parts and the whole agree.
  const inside = (row: UsageRow, kind: "session" | "weekly") => row.at >= ends[kind] - WINDOW_MS[kind];
  const recent = (hoursAgo: number, friend: Someone | undefined, points: number, usd: number, why: TurnReason | null = null) => {
    const [at, ms] = [readAt - hoursAgo * HOUR_MS, 5 * MINUTE];
    use(at, ms, friend?.who ?? "you", points, friend ? usd : 0);
    if (!friend) return;
    const { who, name } = friend;
    const id = `sample-${providerId}-${data.turns.size}`;
    data.loadTurn({ id, at, ms, who, name, grantId: "sample", providerId, tool, project: PROJECTS[0], model: null, usd, tokens: Math.round(usd * 290_000), steps: 23, end: why ? "failed" : "done", why });
  };
  const [first, second] = FRIENDS[providerId] ?? [];
  recent(1.5, undefined, 0.8, 0);
  recent(1.1, first, 1.6, 4);
  recent(0.6, second, 0.9, 2.4, "connection");
  recent(0.4, undefined, 0.5, 0);
  recent(0.2, first, 0.7, 1.9);
  const scale = (list: UsageRow[], field: "session" | "weekly", want: number) => {
    const is = list.reduce((sum, row) => sum + row[field], 0);
    if (is > 0) for (const row of list) row[field] *= want / is;
  };
  scale(rows.filter((row) => inside(row, "session")), "session", session.usedPercent);
  for (const row of rows) if (inside(row, "session")) row.weekly = row.session / 8;
  const now7 = rows.filter((row) => inside(row, "weekly"));
  const spent = now7.filter((row) => inside(row, "session")).reduce((sum, row) => sum + row.weekly, 0);
  scale(now7.filter((row) => !inside(row, "session")), "weekly", Math.max(0, weekly.usedPercent - spent));

  rows.sort((a, b) => a.at - b.at);
  for (const row of rows) data.loadRow(row);

  // Somebody was watching all along, except on the nights TokenShare was closed.
  let next = 0;
  const used = { session: 0, weekly: 0 };
  let end = { session: 0, weekly: 0 };
  for (let at = rows[0]?.at ?? readAt; ; at = Math.min(at + 12 * MINUTE, readAt)) {
    for (const kind of ["session", "weekly"] as const) {
      const until = ends[kind] - Math.floor((ends[kind] - at) / WINDOW_MS[kind]) * WINDOW_MS[kind];
      if (until !== end[kind]) used[kind] = 0;
      end = { ...end, [kind]: until };
    }
    for (; next < rows.length && rows[next].at <= at; next++) {
      used.session += rows[next].session;
      used.weekly += rows[next].weekly;
    }
    const hour = (at % DAY_MS) / HOUR_MS;
    const away = closedNights.includes(Math.floor(at / DAY_MS)) && hour >= 2 && hour < 7;
    const last = at === readAt;
    const reading: PlanReading = {
      at,
      provider: providerId,
      session: { used: last ? session.usedPercent : Math.min(99, Math.round(used.session)), resetsAt: end.session },
      weekly: { used: last ? weekly.usedPercent : Math.min(99, Math.floor(used.weekly)), resetsAt: end.weekly },
    };
    if (!away) data.loadReading(reading);
    if (last) break;
  }
}

/** The history behind the sample board. `tick` keeps the turns that are running there going. */
export function sampleHistory(state: DashboardSnapshot) {
  const data = new HistoryData();
  const start = Date.now();
  for (const { id } of state.localProviders) fill(data, state, id, start);
  const grantOf = (id: string) => state.issuedGrants.find((one) => one.id === id);
  const spent = new Map<string, number>();
  const begin = (session: DashboardSnapshot["activeSessions"][number]) => {
    const providerId = grantOf(session.grantId)?.localProviderId ?? "claude-code";
    const { borrowerName: name, grantId, sessionId: id, providerLabel: tool } = session;
    data.startTurn({ id, at: Date.parse(session.startedAt), who: session.borrowerPeerId ?? name.toLowerCase(), name, grantId, providerId, tool, project: PROJECTS[1], model: null });
    spent.set(id, 0);
  };
  for (const [kind, hoursAgo, count] of [["file", 5, 1], ["command", 29, 3], ["mention", 76, 1], ["tool", 200, 2]] as const) {
    if (data.turns.size) data.loadBlocked({ at: start - hoursAgo * HOUR_MS, who: "tom", name: "Tom", tool: "Claude Code", project: PROJECTS[0], kind, count });
  }
  let read = start;
  return {
    data,
    tick(now: number) {
      for (const session of state.activeSessions) {
        if (!data.turns.has(session.sessionId)) begin(session);
        const usd = (spent.get(session.sessionId) ?? 0) + (state.lendingEnabled ? 0.02 + Math.random() * 0.06 : 0);
        spent.set(session.sessionId, usd);
        data.progress(session.sessionId, { usd, tokens: usd * 290_000 }, now);
      }
      for (const turn of data.running()) {
        if (!state.activeSessions.some((one) => one.sessionId === turn.id)) data.endTurn(turn.id, null, "stopped", "shareEnded", 12, now);
      }
      if (now - read < 60_000) return;
      read = now;
      for (const [provider, quota] of Object.entries(state.providerQuotas)) {
        const [session, weekly] = [planWindow(quota, "session"), planWindow(quota, "weekly")];
        if (!session || !weekly) continue;
        const busy = data.running().some((turn) => turn.providerId === provider);
        session.usedPercent = Math.min(100, session.usedPercent + (busy ? 1 : 0));
        quota.checkedAt = new Date(now).toISOString();
        const limit = (one: typeof session) => ({ used: one.usedPercent, resetsAt: one.resetsAt ? Date.parse(one.resetsAt) : null });
        data.takeReading({ at: now, provider, session: limit(session), weekly: limit(weekly) });
      }
    },
  };
}
