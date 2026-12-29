// Claude Code runs this before every tool call of a friend's session, with the call on stdin and the
// folders it may use as arguments. Exit code 2 refuses the call and tells Claude why; any other
// failure would let it through, so everything that goes wrong here refuses.
import { appendFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { kindOf, refusal } from "./check";

const optionsOf = (name: string) => process.argv.slice(2).flatMap((arg) => (arg.startsWith(`--${name}=`) ? [arg.slice(name.length + 3)] : []));

function answer(why: string | null, kind: ReturnType<typeof kindOf> | "unreadable" = "unreadable"): never {
  if (why === null) process.exit(0);
  try {
    // So the lender can see that something was blocked. Only what kind of thing, never the path or command.
    for (const file of optionsOf("record")) appendFileSync(file, `${JSON.stringify({ at: Date.now(), kind })}\n`);
  } catch {
    // Refusing matters more than writing it down.
  }
  process.stderr.write(`${why}\n`);
  process.exit(2);
}

let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => (raw += chunk));
process.stdin.on("error", () => answer("Blocked by TokenShare: the call couldn't be read."));
process.stdin.on("end", () => {
  try {
    const roots = process.argv.slice(2).filter((arg) => !/^--(?:allow|record)=/.test(arg));
    const allow = optionsOf("allow");
    if (roots.length === 0) throw new Error("no folder was given");
    const call = JSON.parse(raw) as Record<string, unknown>;
    const input = call.tool_input;
    if (typeof call.tool_name !== "string" || typeof call.cwd !== "string") throw new Error("it was incomplete");
    // Long results are saved beside this session's own chat, and Claude reads them back from there.
    const chat = call.transcript_path;
    if (typeof chat === "string" && chat.endsWith(".jsonl")) {
      const stem = basename(chat, ".jsonl");
      if (stem && stem !== "." && stem !== "..") roots.push(join(dirname(chat), stem));
    }
    answer(
      refusal({
        tool: call.tool_name,
        input: typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {},
        cwd: call.cwd,
        roots,
        allow,
      }),
      kindOf(call.tool_name),
    );
  } catch (error) {
    answer(`Blocked by TokenShare: the call couldn't be checked (${error instanceof Error ? error.message : String(error)}).`);
  }
});
