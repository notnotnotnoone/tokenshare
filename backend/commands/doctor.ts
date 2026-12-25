// The window's checks and the agent brief, sharing doctor's checks and wording.
import { agentPrompt, examine, reportJson, type Exam, type Goal, type Report } from "../doctor";
import type { Runtime } from "./context";
import type { argsFor } from "./schemas";

type Args<K extends Parameters<typeof argsFor>[0]> = ReturnType<typeof argsFor<K>>;

function startWithComputer(runtime: Runtime): boolean | null {
  if (!runtime.host.autostart) return null;
  try {
    return runtime.host.autostart.get();
  } catch {
    return null;
  }
}

async function examineHere(runtime: Runtime, goal: Goal, grantId: string | null): Promise<Report> {
  const exam: Exam = {
    dataDir: runtime.dataDir,
    programs: resolveProgramsFolder(runtime),
    state: { ok: true, state: runtime.store.state },
    goal,
    grant: grantId,
    deep: false,
    startWithComputer: startWithComputer(runtime),
    port: runtime.daemon.port,
    portProblem: runtime.daemon.portProblem(),
    me: runtime.network.id,
    now: runtime.now(),
    env: runtime.env,
    home: runtime.env.HOME ?? runtime.env.USERPROFILE,
    appPath: process.execPath,
    connectorPath: runtime.connector,
    cliPath: runtime.cli,
  };
  return examine(exam);
}

function resolveProgramsFolder(runtime: Runtime): string {
  const connector = runtime.connector;
  const at = Math.max(connector.lastIndexOf("/"), connector.lastIndexOf("\\"));
  return at > 0 ? connector.slice(0, at) : runtime.dataDir;
}

export async function getChecks(runtime: Runtime, args: Args<"get_checks">): Promise<Report> {
  const report = await examineHere(runtime, args.goal, args.grantId ?? null);
  return reportJson(report) as unknown as Report;
}

export async function getAgentPrompt(
  runtime: Runtime,
  args: Args<"get_agent_prompt">,
): Promise<string> {
  const report = await examineHere(runtime, args.goal, args.grantId ?? null);
  return agentPrompt(report, args.problem ?? null, args.grantId ?? null);
}
