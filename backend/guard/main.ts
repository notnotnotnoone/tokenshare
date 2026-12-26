// Claude Code runs this before every tool call of a friend's session, with the call on stdin and the
// folders it may use as arguments. Exit code 2 refuses the call and tells Claude why; any other
// failure would let it through, so everything that goes wrong here refuses.
import { dirname, join } from "node:path";
import { refusal } from "./check";

function answer(why: string | null): never {
  if (why === null) process.exit(0);
  process.stderr.write(`${why}\n`);
  process.exit(2);
}

let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => (raw += chunk));
process.stdin.on("error", () => answer("Blocked by TokenShare: the call couldn't be read."));
process.stdin.on("end", () => {
  try {
    const args = process.argv.slice(2);
    const roots = args.filter((arg) => !arg.startsWith("--allow="));
    const allow = args.filter((arg) => arg.startsWith("--allow=")).map((arg) => arg.slice(8));
    if (roots.length === 0) throw new Error("no folder was given");
    const call = JSON.parse(raw) as Record<string, unknown>;
    const input = call.tool_input;
    if (typeof call.tool_name !== "string" || typeof call.cwd !== "string") throw new Error("it was incomplete");
    // Long results are saved beside this session's own chat, and Claude reads them back from there.
    const chat = call.transcript_path;
    if (typeof chat === "string" && chat.endsWith(".jsonl")) roots.push(join(dirname(chat), chat.slice(dirname(chat).length + 1, -6)));
    answer(
      refusal({
        tool: call.tool_name,
        input: typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {},
        cwd: call.cwd,
        roots,
        allow,
      }),
    );
  } catch (error) {
    answer(`Blocked by TokenShare: the call couldn't be checked (${error instanceof Error ? error.message : String(error)}).`);
  }
});
