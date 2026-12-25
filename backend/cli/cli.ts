// The `tokenshare` command: checks, setup and repair for people and their agents. It can't make
// codes, change limits or switch sharing on, because a friend's prompt running here could start it too.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { askApp } from "../daemon/client";
import { setBackground, t3Entries } from "../daemon/local";
import { offeredTools, poolId } from "../domain/squad";
import {
  addCheck,
  answersOnPort,
  errorDetail,
  examine,
  ownPeerId,
  program,
  reportJson,
  savedState,
  tryBorrowed,
  VERSION,
  type Exam,
  type Goal,
  type Report,
} from "../doctor";
import { redact } from "../redact";
import { defaultDataDir, holdFolder, isHeld, Store } from "../store";
import { defaultT3SettingsPath, repairT3 } from "../t3/config";
import { checkTool } from "../tools/check";
import { installClaudeHelper } from "../tools/helper";
import { findTool } from "../tools/locate";
import type { CommandRunner, ToolOptions, ToolTimeouts } from "../tools/types";
import { GUIDE } from "./guide";
import { parseCli, type Command, type Parsed } from "./parser";

export interface CliIo {
  stdout(text: string): void;
  stderr(text: string): void;
}

export const processIo: CliIo = {
  stdout: (text) => void process.stdout.write(text),
  stderr: (text) => void process.stderr.write(text),
};

export interface CliOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  home?: string;
  runner?: CommandRunner;
  timeouts?: Partial<ToolTimeouts>;
  appPath?: string;
  /** Folder holding the `tokenshare` and `tokenshare-connector` launchers. */
  programs?: string;
  /** For tests; normally from TOKENSHARE_HOME. */
  dataDir?: string;
  port?: number | null;
  /** For tests; the app reads this from its autostart setting. */
  startWithComputer?: boolean | null;
  now?: () => number;
  io?: CliIo;
}

interface Context {
  dataDir: string;
  programs: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  home?: string;
  runner?: CommandRunner;
  timeouts?: Partial<ToolTimeouts>;
  now: () => number;
  appPath: string;
  port: number | null;
  startWithComputer: boolean | null;
  io: CliIo;
}

type Host =
  | { kind: "app"; dataDir: string; port: number }
  | { kind: "alone"; store: Store; release: () => Promise<void> };

const changedSchema = z.array(z.string().max(128));

function cliPath(ctx: Context): string {
  return program(ctx.programs, "tokenshare", ctx.platform);
}

function connectorPath(ctx: Context): string {
  return program(ctx.programs, "tokenshare-connector", ctx.platform);
}

function toolOptions(ctx: Context): ToolOptions {
  return {
    dataDir: ctx.dataDir,
    env: ctx.env,
    home: ctx.home,
    platform: ctx.platform,
    runner: ctx.runner,
    timeouts: ctx.timeouts,
    now: ctx.now,
  };
}

async function closeHost(host: Host): Promise<void> {
  if (host.kind === "alone") await host.release();
}

async function findHost(ctx: Context): Promise<Host> {
  const saved = await savedState(ctx.dataDir);
  if (!saved.ok) throw new Error(saved.error);
  const port = ctx.port ?? saved.state.daemonPort;
  const answers = await answersOnPort(ctx.dataDir, port);
  if (answers.kind === "tokenshare") {
    if (answers.version !== VERSION) {
      throw new Error(
        `A different version of TokenShare is open on port ${port}. Quit it from its tray icon, then open this one and try again. Nothing was changed.`,
      );
    }
    return { kind: "app", dataDir: ctx.dataDir, port };
  }
  if (await isHeld(ctx.dataDir)) {
    throw new Error(
      `TokenShare is open but isn't answering on port ${port}. Run \`doctor\` to see why. Nothing was changed.`,
    );
  }
  const release = await holdFolder(ctx.dataDir);
  try {
    const store = await Store.open(ctx.dataDir);
    return { kind: "alone", store, release };
  } catch (error) {
    await release();
    throw error;
  }
}

async function repairT3Alone(store: Store, ctx: Context, grant: string | null): Promise<string[]> {
  const settings = defaultT3SettingsPath(ctx.env);
  const connector = connectorPath(ctx);
  if (!existsSync(connector)) throw new Error("TokenShare's connector is missing. Reinstall TokenShare.");
  const me = (await ownPeerId(ctx.dataDir)) ?? "";
  const now = ctx.now();
  let entries = t3Entries(store.state, me, now);
  if (grant) {
    entries = entries.filter((entry) => entry.grantId === grant);
    if (entries.length === 0) throw new Error(`There's no borrowed tool ${grant}, or its code has ended.`);
  }
  const port = ctx.port ?? store.state.daemonPort;
  const changed = await repairT3(settings, entries, connector, port);
  const repaired = new Set(entries.map((entry) => entry.grantId));
  for (const borrowed of store.state.borrowedGrants) {
    if (repaired.has(borrowed.ticket.grantId)) borrowed.t3Configured = true;
  }
  for (const squad of store.state.squads) {
    const tools = new Map<string, string>();
    for (const tool of [...squad.t3Tools, ...offeredTools(squad, me, now)]) {
      const id = poolId(squad, tool);
      if (!tools.has(id)) tools.set(id, tool);
    }
    for (const [id, tool] of tools) {
      if (repaired.has(id) && !squad.t3Tools.includes(tool)) squad.t3Tools.push(tool);
    }
  }
  await store.save();
  return changed;
}

async function performAlone(
  host: Extract<Host, { kind: "alone" }>,
  command: string,
  args: Record<string, unknown>,
  ctx: Context,
): Promise<unknown> {
  const { store } = host;
  switch (command) {
    case "testTool": {
      const id = typeof args.id === "string" ? args.id : "";
      const provider = store.state.localProviders.find((item) => item.id === id);
      if (!provider) throw new Error(`There's no tool called ${id}.`);
      const result = await checkTool(provider, toolOptions(ctx));
      await store.update((state) => {
        state.toolChecks[provider.id] = result;
      });
      return result;
    }
    case "installClaudeAddon":
      await installClaudeHelper(toolOptions(ctx));
      return null;
    case "repairT3":
      return repairT3Alone(store, ctx, typeof args.grant === "string" ? args.grant : null);
    case "background": {
      const keep = typeof args.keepRunning === "boolean" ? args.keepRunning : undefined;
      const start = typeof args.startWithComputer === "boolean" ? args.startWithComputer : undefined;
      await setBackground(store, null, keep, start);
      return null;
    }
    case "askFriend":
      throw new Error("Open TokenShare first. Friends can only be reached while it runs.");
    default:
      throw new Error("TokenShare didn't understand that request.");
  }
}

async function askHost(host: Host, command: string, args: Record<string, unknown>, ctx: Context): Promise<unknown> {
  if (host.kind === "app") return askApp(host.dataDir, host.port, command, args);
  return performAlone(host, command, args, ctx);
}

async function testTools(ctx: Context, host: Host, quiet: boolean): Promise<string[]> {
  const saved = await savedState(ctx.dataDir);
  if (!saved.ok) throw new Error(saved.error);
  const options = toolOptions(ctx);
  const problems: string[] = [];
  for (const tool of saved.state.localProviders) {
    if (!tool.enabled) continue;
    if (findTool(tool, options) === null) continue;
    if (!quiet) ctx.io.stderr(`Starting ${tool.displayName} to check it\n`);
    try {
      await askHost(host, "testTool", { id: tool.id }, ctx);
    } catch (error) {
      problems.push(`${tool.displayName}: ${errorDetail(error)}`);
    }
  }
  return problems;
}

async function examineHere(ctx: Context, goal: Goal, grant: string | null): Promise<Report> {
  const exam: Exam = {
    dataDir: ctx.dataDir,
    programs: ctx.programs,
    state: await savedState(ctx.dataDir),
    goal,
    grant,
    deep: true,
    startWithComputer: ctx.startWithComputer,
    port: ctx.port,
    now: ctx.now(),
    env: ctx.env,
    platform: ctx.platform,
    home: ctx.home,
    runner: ctx.runner,
    timeouts: ctx.timeouts,
    appPath: ctx.appPath,
    connectorPath: connectorPath(ctx),
    cliPath: cliPath(ctx),
  };
  return examine(exam);
}

export function showReport(report: Report, asJson: boolean, problems: readonly string[], io: CliIo): void {
  const shownProblems = problems.map((problem) => redact(problem));
  if (asJson) {
    const value = reportJson(report);
    value.problems = shownProblems;
    value.ok = report.ok && shownProblems.length === 0;
    io.stdout(`${JSON.stringify(value, null, 2)}\n`);
    return;
  }
  const marks: Record<string, string> = {
    ok: "ok     ",
    warn: "note   ",
    fail: "problem",
    friend: "friend ",
    unknown: "unknown",
  };
  for (const check of report.checks) {
    io.stdout(`${marks[check.status] ?? "unknown"}  ${redact(check.title)}: ${redact(check.detail)}\n`);
    if (check.fix) {
      io.stdout(`         ${redact(check.fix.what)}\n`);
      if (check.fix.command !== null) io.stdout(`         > ${redact(check.fix.command)}\n`);
    }
    if (check.messageForFriend) {
      io.stdout(`         Send your friend: ${redact(check.messageForFriend)}\n`);
    }
  }
  for (const problem of shownProblems) io.stdout(`problem  ${problem}\n`);
  io.stdout(`\nLog: ${redact(report.paths.log)}\n`);
}

async function runDoctor(command: Extract<Command, { kind: "doctor" }>, ctx: Context): Promise<boolean> {
  const goal: Goal = command.grant ? "borrow" : command.goal;
  const problems: string[] = [];
  if (command.test && goal !== "borrow") {
    // Its results show up in the report, so a failure to test must not hide the rest.
    try {
      const host = await findHost(ctx);
      try {
        problems.push(...(await testTools(ctx, host, command.json)));
      } finally {
        await closeHost(host);
      }
    } catch (error) {
      problems.push(errorDetail(error));
    }
  }
  const report = await examineHere(ctx, goal, command.grant);
  if (command.grant && command.test) {
    const app = report.checks.find((item) => item.id === "app");
    const friend = report.checks.find((item) => item.id === `friend:${command.grant}`);
    if (app?.status === "ok" && friend?.status !== "fail") {
      const saved = await savedState(ctx.dataDir);
      if (saved.ok) {
        const port = ctx.port ?? saved.state.daemonPort;
        const borrowed = await tryBorrowed(
          report.paths.connector,
          ctx.dataDir,
          command.grant,
          port,
          {
            env: ctx.env,
            home: ctx.home,
            platform: ctx.platform,
            runner: ctx.runner,
            timeouts: ctx.timeouts,
            now: ctx.now,
            friendSide: friend?.status === "friend",
            friendMessage: friend?.messageForFriend ?? null,
          },
        );
        addCheck(report, borrowed);
      }
    }
  }
  showReport(report, command.json, problems, ctx.io);
  return report.ok && problems.length === 0;
}

async function runSetup(command: Extract<Command, { kind: "setup" }>, ctx: Context): Promise<boolean> {
  const goal = command.goal;
  const host = await findHost(ctx);
  const problems: string[] = [];
  try {
    if (command.keepRunning !== null || command.startWithComputer !== null) {
      const args: Record<string, unknown> = {};
      if (command.keepRunning !== null) args.keepRunning = command.keepRunning === "on";
      if (command.startWithComputer !== null) args.startWithComputer = command.startWithComputer === "on";
      try {
        await askHost(host, "background", args, ctx);
      } catch (error) {
        problems.push(errorDetail(error));
      }
    }
    if (command.installClaudeAddon) {
      ctx.io.stderr("Downloading the Claude Code add-on. This takes a few minutes\n");
      try {
        await askHost(host, "installClaudeAddon", {}, ctx);
      } catch (error) {
        problems.push(errorDetail(error));
      }
    }
    if (goal !== "borrow") {
      try {
        problems.push(...(await testTools(ctx, host, command.json)));
      } catch (error) {
        problems.push(errorDetail(error));
      }
    }
    if (goal !== "share") {
      const saved = await savedState(ctx.dataDir);
      if (saved.ok) {
        const me = (await ownPeerId(ctx.dataDir)) ?? "";
        const entries = t3Entries(saved.state, me, ctx.now());
        if (entries.length > 0) {
          try {
            await askHost(host, "repairT3", {}, ctx);
          } catch (error) {
            problems.push(errorDetail(error));
          }
        }
      }
    }
  } finally {
    // Lets go of the saved state, so the checks see it as it now is.
    await closeHost(host);
  }
  const report = await examineHere(ctx, goal, null);
  showReport(report, command.json, problems, ctx.io);
  return report.ok && problems.length === 0;
}

async function runRepairT3(command: Extract<Command, { kind: "repair-t3" }>, ctx: Context): Promise<boolean> {
  const host = await findHost(ctx);
  let changed: unknown;
  try {
    changed = await askHost(host, "repairT3", command.grant ? { grant: command.grant } : {}, ctx);
  } finally {
    await closeHost(host);
  }
  const parsed = changedSchema.safeParse(changed);
  if (!parsed.success) throw new Error("TokenShare's answer couldn't be read.");
  const list = parsed.data;
  if (command.json) {
    ctx.io.stdout(`${redact(JSON.stringify({ changed: list }))}\n`);
  } else if (list.length === 0) {
    ctx.io.stdout("Every borrowed tool was already right in T3 Code.\n");
  } else {
    ctx.io.stdout(`Corrected ${list.length} in T3 Code. It picks this up without a restart.\n`);
  }
  return true;
}

async function runCommand(parsed: Parsed, ctx: Context): Promise<boolean> {
  const { command } = parsed;
  switch (command.kind) {
    case "help":
      ctx.io.stdout(command.text);
      return true;
    case "version":
      ctx.io.stdout(command.text);
      return true;
    case "guide":
      ctx.io.stdout(GUIDE);
      return true;
    case "doctor":
      return runDoctor(command, ctx);
    case "setup":
      return runSetup(command, ctx);
    case "repair-t3":
      return runRepairT3(command, ctx);
  }
}

export async function runCli(argv: readonly string[], options: CliOptions = {}): Promise<number> {
  const io = options.io ?? processIo;
  try {
    const parsed = parseCli(argv);
    const env = options.env ?? process.env;
    const dataDir = parsed.dataDir ?? options.dataDir ?? defaultDataDir(env);
    const programs = options.programs ?? join(dataDir, "bin");
    const platform = options.platform ?? process.platform;
    const appPath =
      options.appPath ??
      (env.ELECTRON_RUN_AS_NODE
        ? process.execPath
        : program(programs, "tokenshare-app", platform));
    const ctx: Context = {
      dataDir,
      programs,
      env,
      platform,
      home: options.home,
      runner: options.runner,
      timeouts: options.timeouts,
      now: options.now ?? Date.now,
      appPath,
      port: parsed.port ?? options.port ?? null,
      startWithComputer: options.startWithComputer ?? null,
      io,
    };
    const ok = await runCommand(parsed, ctx);
    return ok ? 0 : 1;
  } catch (error) {
    const message = errorDetail(error);
    io.stderr(`${redact(message)}\n`);
    return 2;
  }
}
