// Words and small sums about chats, asking for more and your own turns on friends' tools.
import type { AskedForMore, LinkStep, OwnTurn, TurnReason } from "../types";

/** What sharing chats means, in the same words wherever it is asked. */
export const chatsMean = (name: string, days: number) =>
  `${name} can follow what you do with their tools: your messages, the agent's steps, changes and pictures. It stays on ${name}'s computer for up to ${days} days.`;

/** About half as much again, rounded to something a person would pick. */
export function suggestMore({ unit, now, most }: Pick<AskedForMore, "unit" | "now" | "most">): number {
  // Here it is what stays with the lender, so less is more.
  if (unit === "floor") return Math.max(most, Math.floor((now * 2) / 3 / 5) * 5);
  const step = unit === "tokens" ? 100_000 : 5;
  return Math.min(most, Math.ceil((now * 1.5) / step) * step);
}

/** The same reasons as the lender sees, from the other side. */
const REASONS: Record<TurnReason, (lender: string) => string> = {
  stoppedByFriend: () => "You stopped it.",
  stoppedByYou: (lender) => `${lender} stopped it from their computer.`,
  chatClosed: () => "The chat was closed before it finished.",
  shareEnded: (lender) => `${lender} stopped sharing while it was running.`,
  connection: () => "The connection between your computers dropped.",
  repo: (lender) => `${lender}'s computer couldn't download your project, so nothing ran.`,
  notSentBack: () => "It finished, but the changes didn't reach your computer.",
  planEmpty: (lender) => `${lender}'s plan had nothing left.`,
  signedOut: (lender) => `The tool isn't signed in on ${lender}'s computer.`,
  appClosed: () => "TokenShare closed while it was running.",
  tool: () => "The tool stopped or answered with an error.",
  refused: () => "The model declined to answer.",
  cutShort: () => "The answer got longer than the model allows.",
};

export function ownResult({ kind, end, why, lenderName, times }: Pick<OwnTurn, "kind" | "end" | "why" | "lenderName" | "times">): string {
  if (kind === "open") return times > 1 ? `Didn't open, ${times} times.` : "Didn't open.";
  if (end === "running") return "Running now";
  if (end === "done") return "Finished";
  return why ? REASONS[why](lenderName) : "It failed.";
}

/** The project goes over when the chat opens and again before a turn. That is one thing to a person. */
export function linkSteps(steps: LinkStep[]): LinkStep[] {
  const shown: LinkStep[] = [];
  for (const step of steps) {
    const last = shown.at(-1);
    if (last && last.what === step.what && last.ok === step.ok && last.detail === step.detail) shown[shown.length - 1] = { ...last, ms: last.ms + step.ms };
    else shown.push(step);
  }
  return shown;
}

export function linkText({ what, ok, detail }: Pick<LinkStep, "what" | "ok" | "detail">, lender: string): string {
  const said: Record<LinkStep["what"], [string, string]> = {
    connect: [`Reached ${lender}'s computer`, `Couldn't reach ${lender}'s computer`],
    answer: [`${lender}'s TokenShare let you in`, `${lender}'s TokenShare said no`],
    sendProject: [`Your project got to ${lender}'s computer`, "Your project didn't get across"],
    bringBack: ["The changes came back", "The changes didn't come back"],
  };
  const text = said[what][ok ? 0 : 1];
  return !detail ? text : ok ? `${text} ${detail}` : `${text}. ${detail}`;
}
