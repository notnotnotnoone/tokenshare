// A brief for whichever agent the user has. It says what is true and what to respect, and leaves
// the how to the agent.
import { redact } from "../redact";
import { quoted, REPOSITORY } from "./shared";
import type { Goal, Report, Status } from "./types";

const STATUS_WORDS: Record<Status, string> = {
  ok: "ok",
  warn: "works, could be better",
  fail: "problem",
  friend: "problem on my friend's side",
  unknown: "unknown",
};

function goalName(goal: Goal): string {
  return goal;
}

/** Formats a saved timestamp as the prompt's date line. */
export function promptDate(iso: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ${pad(
    date.getUTCHours(),
  )}:${pad(date.getUTCMinutes())} UTC`;
}

export function agentPrompt(report: Report, problem?: string | null, grant?: string | null): string {
  const cli = quoted(report.paths.cli);
  const task = problem != null
    ? "Find out why TokenShare isn't working on this computer and fix it."
    : report.goal === "borrow"
      ? "Get this computer ready to use a friend's AI coding plan through TokenShare and T3 Code."
      : report.goal === "share"
        ? "Get this computer ready to share my AI coding plan with friends through TokenShare."
        : "Get this computer ready to share my AI coding plan and use friends' plans through TokenShare and T3 Code.";
  const doctor = grant
    ? `doctor --json --test --grant ${grant}`
    : `doctor --json --test --goal ${goalName(report.goal)}`;
  const done = grant
    ? "Done means that command opens a real session on the borrowed tool, not only that the list looks fine."
    : report.goal === "borrow"
      ? "Done means that command passes. Once I've entered a friend's code, it also means `--grant <id>` opens a real session on their tool."
      : "Done means that command opens a real session on at least one of my tools, not only that the list looks fine.";

  let text = `${task}\n`;
  if (problem != null) {
    text += `\nWhat I saw (${promptDate(report.checkedAt)}):\n> ${problem.trim().replace(/\n/g, "\n> ")}\n`;
  }
  text += "\nWhat TokenShare found just now:\n";
  for (const check of report.checks) {
    text += `- ${check.title} (${STATUS_WORDS[check.status]}): ${check.detail}\n`;
  }
  text += `
Where to look:
- \`${cli} ${doctor}\` checks everything and returns the evidence. Its fixes are suggestions, so trust what you find over them.
- \`${cli} guide\` explains how the pieces connect and what each command changes.
- Log: ${report.paths.log}
- Source: ${REPOSITORY}

${done} If the cause is on my friend's computer, say so and give me the message to send them.

Please respect these:
- Ask me before installing anything, before the 380 MB Claude Code add-on, and before changing what runs in the background or at startup.
- I sign in to tools myself. Open the sign-in for me, then test again.
- In T3 Code's settings, change only TokenShare's own entries.
- Don't turn off or bypass SmartScreen, Gatekeeper or antivirus.
- Codes, limits and switching sharing on are mine to handle in the app. Never ask me to paste a TS- or SQ- code here, and don't print identity.key, local.key or the secrets in state.json.
`;
  return redact(text);
}
