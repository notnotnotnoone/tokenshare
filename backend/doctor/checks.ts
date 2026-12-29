// Checks everything sharing and borrowing need. The setup screen, the `tokenshare` command and the
// prompt for agents all use these results, so they never disagree.
import { existsSync } from "node:fs";
import { promises as fs } from "node:fs";
import net from "node:net";
import { dirname, join } from "node:path";
import { z } from "zod";
import { choices } from "../domain/choice";
import { directEntries, entryNames } from "../domain/direct";
import { defaultState, isHeld } from "../store";
import { defaultT3SettingsPath, inspectT3, isT3SetUp, type T3Entry } from "../t3/config";
import { t3Entries } from "../daemon/local";
import { connectorCommand } from "../launcher";
import { clip, findProgram, nodeIsNewEnough, versionOf } from "../tools/find";
import { findTool, isOnThisComputer, needsHelper, usesClaudeHelper } from "../tools/locate";
import { checkTool } from "../tools/check";
import { MIN_NODE_MAJOR, type Launch, type ToolOptions } from "../tools/types";
import { borrowedQuota, persistedState, type BorrowedQuota, type LocalProvider, type PersistedState, type ToolCheck } from "../types";
import { redact, redactJson, registerSecret } from "../redact";
import { askApp, whoAnswers, type OnPort } from "../daemon/client";
import { peerIdOf } from "../net/iroh";
import { errorDetail, program, quoted, REPOSITORY } from "./shared";
import { VERSION } from "./version";
import type { Check, Exam, Fix, Goal, Paths, Report, StateResult, Status, ToolRunOptions } from "./types";

export { errorDetail, program, quoted, REPOSITORY };
export { agentPrompt } from "./prompt";
export { redact };

export function logPath(dataDir: string): string {
  return join(dataDir, "logs", "tokenshare.log");
}

function registerStateSecrets(state: PersistedState): void {
  for (const grant of state.issuedGrants) registerSecret(grant.secret);
  for (const borrowed of state.borrowedGrants) registerSecret(borrowed.ticket.secret);
  for (const offer of state.offers) {
    for (const { ticket } of offer.items) registerSecret(ticket.secret);
  }
  for (const squad of state.squads) {
    registerSecret(squad.secret);
    for (const member of Object.values(squad.members)) {
      for (const share of member.shares) registerSecret(share.secret);
    }
  }
}

/** Reads the saved state without creating or changing anything. */
export async function savedState(dataDir: string): Promise<StateResult> {
  const path = join(dataDir, "state.json");
  let raw: string;
  try {
    raw = await fs.readFile(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { ok: true, state: defaultState() };
    return { ok: false, error: `${path} can't be read: ${errorDetail(error)}` };
  }
  try {
    const parsed = persistedState.parse(JSON.parse(raw.replace(/^\uFEFF/, "")));
    registerStateSecrets(parsed);
    return { ok: true, state: parsed };
  } catch (error) {
    return { ok: false, error: `${path} is damaged: ${errorDetail(error)}` };
  }
}

/** This computer's own peer id from its saved identity, when it has one. */
export async function ownPeerId(dataDir: string): Promise<string | null> {
  try {
    const key = await fs.readFile(join(dataDir, "identity.key"));
    if (key.length !== 32) return null;
    return peerIdOf(key);
  } catch {
    return null;
  }
}

/** What answers on the port, checking that it is this folder's TokenShare profile. */
export async function answersOnPort(dataDir: string, port: number, timeoutMs?: number): Promise<OnPort> {
  const answers = await whoAnswers(port, timeoutMs);
  if (answers.kind !== "tokenshare") return answers;
  const expected = await ownPeerId(dataDir);
  if (expected && answers.nodeId !== expected) return { kind: "somethingElse" };
  return answers;
}

function check(
  id: string,
  title: string,
  neededTo: Goal,
  status: Status,
  detail: string,
): Check {
  return { id, title, status, neededTo, detail, evidence: null, fix: null, messageForFriend: null };
}

function withEvidence(check: Check, evidence: unknown): Check {
  check.evidence = evidence;
  return check;
}

function withFix(check: Check, what: string, command: string | null = null): Check {
  const fix: Fix = { what, command, askFirst: false };
  check.fix = fix;
  return check;
}

function askFirst(check: Check): Check {
  if (check.fix) check.fix.askFirst = true;
  return check;
}

function withMessage(check: Check, message: string): Check {
  check.messageForFriend = message;
  return check;
}

/** Adds a check made after the others, keeping `ok` and `ready` in step with it. */
export function addCheck(report: Report, check: Check): void {
  report.checks.push(check);
  report.ok = report.ok && (check.status === "ok" || check.status === "warn");
  if (check.status === "fail") {
    if (check.neededTo === "borrow" || check.neededTo === "both") report.ready.borrow = false;
    if (check.neededTo === "share" || check.neededTo === "both") report.ready.share = false;
  }
}

/** The report without codes or login tokens. */
export function reportJson(report: Report): Record<string, unknown> {
  return redactJson(report) as unknown as Record<string, unknown>;
}

function goalWants(goal: Goal, other: Goal): boolean {
  return goal === other || goal === "both" || other === "both";
}

function osText(platform: NodeJS.Platform): string {
  const name = platform === "win32" ? "windows" : platform === "darwin" ? "macos" : platform;
  const arch = process.arch === "x64" ? "x86_64" : process.arch === "arm64" ? "aarch64" : process.arch;
  return `${name} ${arch}`;
}

function toolOptionsFrom(exam: Exam): ToolOptions {
  return {
    dataDir: exam.dataDir,
    env: exam.env ?? process.env,
    home: exam.home,
    platform: exam.platform ?? process.platform,
    runner: exam.runner,
    timeouts: exam.timeouts,
  };
}

function install(windows: string, mac: string, linux: string, platform: NodeJS.Platform): string | null {
  const command = platform === "win32" ? windows : platform === "darwin" ? mac : linux;
  return command.length > 0 ? command : null;
}

export async function examine(exam: Exam): Promise<Report> {
  const platform = exam.platform ?? process.platform;
  const env = exam.env ?? process.env;
  const now = exam.now ?? Date.now();
  const programs = exam.programs;
  const paths: Paths = {
    cli: exam.cliPath ?? program(programs, "tokenshare", platform),
    app: exam.appPath ?? program(programs, "tokenshare-app", platform),
    connector: exam.connectorPath ?? program(programs, "tokenshare-connector", platform),
    log: logPath(exam.dataDir),
    t3Settings: defaultT3SettingsPath(env),
    data: exam.dataDir,
  };
  const checks: Check[] = [];
  const fallback = defaultState();
  const stateOk = exam.state.ok;
  const state = exam.state.ok ? exam.state.state : fallback;
  if (!exam.state.ok) {
    const fix =
      "Quit TokenShare, keep a copy of the file, then repair its JSON. It holds this person's codes and squads, so don't delete it.";
    checks.push(withFix(check("saved-state", "Saved codes and settings", "both", "fail", exam.state.error), fix));
  }
  const port = exam.port ?? state.daemonPort;
  const toolOptions = toolOptionsFrom(exam);

  if (stateOk) {
    const answers = await answersOnPort(exam.dataDir, port);
    const reachable = answers.kind === "tokenshare" && answers.version !== null;
    checks.push(await appCheck(exam, paths, port, answers, platform));
    checks.push(await gitCheck(exam, platform, toolOptions));
    if (goalWants(exam.goal, "borrow")) {
      checks.push(await t3Check(paths, platform));
      const entries = t3Entries(state, now);
      if (await isT3SetUp(paths.t3Settings ?? "")) {
        const settingsCheck = await t3SettingsCheck(paths, entries, port, exam.grant ?? null);
        if (settingsCheck) checks.push(settingsCheck);
      }
      if (exam.grant || exam.deep) {
        checks.push(...(await friendChecks(exam, state, reachable, now)));
      }
    }
    if (goalWants(exam.goal, "share") && !exam.grant) {
      checks.push(...(await toolChecks(exam, state, paths, toolOptions, platform)));
      checks.push(backgroundCheck(state, paths, exam.startWithComputer ?? null, platform));
      if (!state.lendingEnabled) {
        checks.push(
          withFix(
            check("sharing", "Sharing", "share", "warn", "Sharing is paused, so friends can't use anything."),
            "The user switches it back on in TokenShare's top bar. Agents can't.",
          ),
        );
      }
    }
  } else {
    // The port and providers in the unreadable file can't be trusted, so don't probe them.
    checks.push(
      check(
        "app",
        "TokenShare",
        "both",
        "unknown",
        "Can't check the app until its saved codes and settings are readable.",
      ),
    );
    checks.push(await gitCheck(exam, platform, toolOptions));
    if (goalWants(exam.goal, "borrow")) {
      checks.push(await t3Check(paths, platform));
    }
    if (goalWants(exam.goal, "share") && !exam.grant) {
      checks.push(
        check(
          "tools",
          "A tool to share",
          "share",
          "unknown",
          "Can't check this computer's tools until its saved codes and settings are readable.",
        ),
      );
    }
  }

  const readyTo = (goal: Goal) =>
    !checks.some((item) => item.status === "fail" && goalWants(item.neededTo, goal));
  const examinedBorrow = goalWants(exam.goal, "borrow");
  const examinedShare = goalWants(exam.goal, "share");
  const ready = {
    borrow: examinedBorrow && readyTo("borrow"),
    share: examinedShare && readyTo("share"),
  };
  // A friend being offline is normal, unless that friend is what was asked about.
  const friendOk =
    !exam.grant || !checks.some((item) => item.status === "friend" || item.status === "unknown");
  const ok =
    friendOk &&
    (exam.goal === "borrow" ? ready.borrow : exam.goal === "share" ? ready.share : ready.borrow && ready.share);
  return {
    ok,
    goal: exam.goal,
    ready,
    version: VERSION,
    os: osText(platform),
    checkedAt: new Date(now).toISOString(),
    paths,
    checks,
  };
}

async function appCheck(
  exam: Exam,
  paths: Paths,
  port: number,
  answers: OnPort,
  platform: NodeJS.Platform,
): Promise<Check> {
  const held = await isHeld(exam.dataDir);
  const open = held || answers.kind === "tokenshare";
  const result = (status: Status, detail: string) =>
    withEvidence(check("app", "TokenShare", "both", status, detail), { port, appIsOpen: open });
  const app = paths.app;
  // From the disk image, or macOS's private copy of a new download, the path in T3 Code goes stale.
  if (
    platform === "darwin" &&
    (app.startsWith("/Volumes/") || app.includes("/AppTranslocation/"))
  ) {
    return askFirst(
      withFix(
        result("fail", "TokenShare isn't running from Applications, so T3 Code will lose track of it."),
        "Quit it, drag it into Applications and open it from there.",
      ),
    );
  }
  if (answers.kind === "tokenshare" && answers.version === VERSION) {
    return result("ok", "Open and answering");
  }
  if (answers.kind === "tokenshare") {
    return askFirst(
      withFix(
        result("fail", "A different version of TokenShare is open."),
        "Quit it from its tray icon, then open this one.",
        openCommand(app, platform),
      ),
    );
  }
  if (answers.kind === "somethingElse") {
    return withFix(
      result("fail", `Another program is using port ${port}, which T3 Code needs to reach TokenShare.`),
      "Find that program and close it. TokenShare takes the port back within a few seconds.",
      portCommand(port, platform),
    );
  }
  if (held) {
    const problem = exam.portProblem?.trim();
    if (problem) {
      return withEvidence(
        withFix(
          result("fail", `TokenShare is open but can't use port ${port}: ${problem}`),
          "Read the log for the reason. Quitting and reopening TokenShare may help.",
        ),
        { port, appIsOpen: open, portProblem: problem },
      );
    }
    const windowsHint =
      platform === "win32"
        ? " On Windows, an excluded port range can block it: check `netsh interface ipv4 show excludedportrange protocol=tcp` and pick another daemonPort in state.json."
        : "";
    return withFix(
      result("fail", `TokenShare is open but isn't answering on port ${port}.`),
      `Read the log for the reason. Quitting and reopening TokenShare may help.${windowsHint}`,
    );
  }
  return withFix(
    result("fail", "TokenShare isn't open."),
    "Open it. Borrowed and shared tools only work while it runs.",
    openCommand(paths.app, platform),
  );
}

function openCommand(app: string, platform: NodeJS.Platform): string {
  if (platform === "win32") return `Start-Process "${app}"`;
  if (platform === "darwin") return "open -a TokenShare";
  return `nohup "${app}" >/dev/null 2>&1 &`;
}

function portCommand(port: number, platform: NodeJS.Platform): string {
  if (platform === "win32") {
    return `Get-Process -Id (Get-NetTCPConnection -LocalPort ${port} -State Listen).OwningProcess`;
  }
  return `lsof -nP -iTCP:${port} -sTCP:LISTEN`;
}

async function gitCheck(exam: Exam, platform: NodeJS.Platform, options: ToolOptions): Promise<Check> {
  const git = findProgram("git", options);
  if (!git) {
    const missing = "Not on this computer. Projects travel between friends through git.";
    return askFirst(
      withFix(
        check("git", "Git", "both", "fail", missing),
        "Install Git.",
        install("winget install --id Git.Git -e", "xcode-select --install", "", platform),
      ),
    );
  }
  const version = exam.deep ? await versionOf(git, options) : null;
  return withEvidence(check("git", "Git", "both", "ok", "Ready"), { path: git, version });
}

const runtimeSchema = z
  .object({ port: z.number().int().min(1).max(65535).optional(), serverVersion: z.string().max(200).optional() })
  .catchall(z.unknown());

async function t3Running(port: number | undefined): Promise<boolean> {
  if (port === undefined) return false;
  return new Promise<boolean>((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => finish(false), 500);
    socket.once("connect", () => {
      clearTimeout(timer);
      finish(true);
    });
    socket.once("error", () => {
      clearTimeout(timer);
      finish(false);
    });
    socket.once("timeout", () => {
      clearTimeout(timer);
      finish(false);
    });
  });
}

async function t3Check(paths: Paths, platform: NodeJS.Platform): Promise<Check> {
  const settings = paths.t3Settings;
  const folder = settings ? dirname(settings) : null;
  if (!settings || !(await isT3SetUp(settings))) {
    const missing = "Not set up here. It's where you use a friend's plan.";
    return askFirst(
      withFix(
        withEvidence(check("t3-code", "T3 Code", "borrow", "fail", missing), { lookedIn: folder }),
        "Install T3 Code from t3.codes/download, then open it once.",
        install("winget install --id T3Tools.T3Code -e", "brew install --cask t3-code", "", platform),
      ),
    );
  }
  let runtime: z.infer<typeof runtimeSchema> = {};
  try {
    if (folder) {
      const file = join(folder, "server-runtime.json");
      const stat = await fs.stat(file);
      if (stat.isFile() && stat.size <= 256 * 1024) {
        const text = (await fs.readFile(file, "utf8")).replace(/^\uFEFF/, "");
        const parsed = runtimeSchema.safeParse(JSON.parse(text));
        if (parsed.success) runtime = parsed.data;
      }
    }
  } catch {
    // No runtime file yet, or one being rewritten.
  }
  const port = runtime.port;
  const running = await t3Running(port);
  return withEvidence(check("t3-code", "T3 Code", "borrow", "ok", "Ready"), {
    running,
    lastVersion: runtime.serverVersion ?? null,
    port: port ?? null,
    logs: folder ? join(folder, "logs") : null,
  });
}

async function t3SettingsCheck(
  paths: Paths,
  all: readonly T3Entry[],
  port: number,
  /** Only look at this one. */
  grant: string | null,
): Promise<Check | null> {
  const entries = grant ? all.filter((entry) => entry.grantId === grant) : all;
  const settings = paths.t3Settings;
  if (!settings) return null;
  const title = "Borrowed tools in T3 Code";
  let found;
  try {
    found = await inspectT3(settings, entries, paths.connector, port);
  } catch (error) {
    return withFix(
      withEvidence(
        check("t3-settings", title, "borrow", "fail", `${errorDetail(error)}.`),
        { settings },
      ),
      "Copy the file somewhere safe, then correct its JSON. Keep every setting the user has.",
    );
  }
  const leftover = grant ? [] : found.leftover;
  if (entries.length === 0 && leftover.length === 0) return null;
  const expected = entries.map((entry) => ({
    provider: entry.providerId,
    name: entry.displayName,
    grant: entry.grantId,
  }));
  const connectorExists = existsSync(paths.connector);
  const evidence = {
    settings,
    expected,
    missing: found.missing,
    wrongCommand: found.outdated,
    switchedOff: found.switchedOff,
    leftover,
    usageConnected: found.usageConnected,
    usageSwitchedOff: found.usageSwitchedOff,
    connectorExists,
  };
  const result = (status: Status, detail: string) =>
    withEvidence(check("t3-settings", title, "borrow", status, detail), evidence);
  const repair = () => `${quoted(paths.cli)} repair-t3`;
  if (!connectorExists && entries.length > 0) {
    return askFirst(
      withFix(
        result("fail", "TokenShare's connector is missing, so T3 Code can't start borrowed tools."),
        `Reinstall TokenShare from ${REPOSITORY}/releases/tag/v${VERSION}.`,
      ),
    );
  }
  if (found.outdated.length > 0 || found.missing.length > 0) {
    return withFix(
      result("fail", "T3 Code is missing a borrowed tool, or starts it the wrong way."),
      "Let TokenShare correct its own entries. It keeps a backup next to the file.",
      repair(),
    );
  }
  if (leftover.length > 0) {
    return withFix(
      result("warn", "T3 Code still lists a tool that isn't borrowed any more, so chats with it can't start."),
      "Let TokenShare take out its own old entries. It keeps a backup next to the file.",
      repair(),
    );
  }
  if (!found.usageConnected && found.usageSwitchedOff) {
    return withFix(
      result("warn", "T3 Code's TokenShare usage source is switched off, so it doesn't show what's left on borrowed tools."),
      "Switch TokenShare's usage source back on in T3 Code's settings, under Usage.",
    );
  }
  if (!found.usageConnected) {
    return withFix(
      result("warn", "Borrowed tools work, but T3 Code doesn't show what's left on them."),
      "Let TokenShare add its usage address.",
      repair(),
    );
  }
  if (found.switchedOff.length > 0) {
    return withFix(
      result("warn", "A borrowed tool is switched off in T3 Code."),
      "If the user wants it, they can switch it on in T3 Code's settings, under Providers.",
    );
  }
  return result("ok", "Ready");
}

/* Friends */

const friendAnswerSchema = z.object({
  quota: borrowedQuota.nullish(),
  error: z.string().max(4000).nullish(),
  connectedHere: z.boolean().default(false),
});

export interface FriendAnswer {
  quota: BorrowedQuota | null;
  error: string | null;
  connectedHere: boolean;
}

async function friendChecks(
  exam: Exam,
  state: PersistedState,
  reachable: boolean,
  now: number,
): Promise<Check[]> {
  const wanted: Array<{ id: string; name: string; lender: string }> = state.borrowedGrants.filter((b) => !b.direct).map((b) => ({
    id: b.ticket.grantId,
    name: b.ticket.displayName,
    lender: b.ticket.lenderName,
  }));
  const entries = directEntries(state, now);
  for (const [id, name] of entryNames(state, entries)) {
    wanted.push({ id, name, lender: entries.get(id)![0].ticket.lenderName });
  }
  for (const { id, name } of choices(state, now).values()) wanted.push({ id, name, lender: "Your squad" });
  if (exam.grant) {
    const grant = exam.grant;
    const filtered = wanted.filter((item) => item.id === grant);
    if (filtered.length === 0) {
      const gone = "TokenShare has no borrowed tool with this id. It was removed here.";
      const fix = "The user enters their friend's code in TokenShare again, or removes this provider in T3 Code.";
      return [withFix(check(`friend:${grant}`, "Borrowed tool", "borrow", "fail", gone), fix)];
    }
    wanted.splice(0, wanted.length, ...filtered);
  }
  const port = exam.port ?? state.daemonPort;
  const asked = wanted.map(async ({ id, name, lender }) => {
    const unknown = (why: string) => check(`friend:${id}`, name, "borrow", "unknown", why);
    if (!reachable) {
      return unknown("Can't be checked until TokenShare is open and answering here.");
    }
    try {
      const answer = await askApp(exam.dataDir, port, "askFriend", { id });
      const parsed = friendAnswerSchema.parse(answer);
      return friendCheck(
        id,
        name,
        lender,
        { quota: parsed.quota ?? null, error: parsed.error ?? null, connectedHere: parsed.connectedHere },
        now,
      );
    } catch (error) {
      return unknown(errorDetail(error));
    }
  });
  return Promise.all(asked);
}

function errorSentence(error: string): string {
  return error.replace(/^the other computer said:\s*/i, "").trim();
}

export function friendCheck(
  id: string,
  name: string,
  lender: string,
  answer: FriendAnswer,
  now: number = Date.now(),
): Check {
  const result = (status: Status, detail: string) =>
    withEvidence(check(`friend:${id}`, name, "borrow", status, detail), answer);
  const quota = answer.quota;
  if (!quota) {
    if (!answer.connectedHere) {
      return withFix(
        result("fail", "This computer can't reach the network TokenShare finds friends through."),
        "Check the internet connection, then any firewall or VPN. TokenShare needs outgoing HTTPS and UDP.",
      );
    }
    const why = answer.error ? errorSentence(answer.error) : "";
    if (/invalid grant or secret|unknownGrant/i.test(why)) {
      return withMessage(
        result("friend", `${lender} no longer recognizes this share.`),
        `My code for "${name}" is no longer valid on your computer. Could you send me a new one?`,
      );
    }
    if (/nobody (else )?in .*(has put|is online|can take)|nobody else has put/i.test(why)) {
      return result("friend", why);
    }
    const unreachable =
      why.length === 0 ||
      /can'?t reach|couldn'?t reach|no answer|timed?\s*out|timeout|offline|closed|connection|network|unreachable|relay|econnrefused|econnreset|enotfound/i.test(
        why,
      );
    if (unreachable) {
      return withMessage(
        result("friend", `${lender} can't be reached right now.`),
        `I can't reach your TokenShare, so "${name}" isn't working for me. Can you check that your computer is on and awake, TokenShare is open and sharing is switched on?`,
      );
    }
    return result("friend", `${lender} couldn't share this right now: ${clip(why)}`);
  }
  if (quota.revoked) {
    return result("friend", `${lender} stopped sharing this.`);
  }
  if (quota.expiresAt && Date.parse(quota.expiresAt) <= now) {
    return withMessage(
      result("friend", "This code has expired."),
      `My code for "${name}" has run out. Could you send me a new one?`,
    );
  }
  if (!quota.online || quota.paused === true) {
    return withMessage(
      result("friend", `${lender} has paused sharing.`),
      `TokenShare says sharing is paused on your side, so "${name}" isn't working for me. Can you switch it back on when you're ready?`,
    );
  }
  if (quota.usedPercent >= 100) {
    const back = quota.resetsAt
      ? ` It refills at ${utcText(Date.parse(quota.resetsAt))}.`
      : "";
    return result("warn", `Nothing is left to use right now.${back}`);
  }
  return result("ok", "Reached, and ready to use");
}

function utcText(ms: number): string {
  if (!Number.isFinite(ms)) return "";
  const date = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ${pad(
    date.getUTCHours(),
  )}:${pad(date.getUTCMinutes())} UTC`;
}

export interface BorrowedOptions extends ToolRunOptions {
  /** Whether the friend check already showed a problem on the friend's side. */
  friendSide?: boolean;
  friendMessage?: string | null;
}

/** Opens a session on a friend's tool the way T3 Code does. Sends no prompt, so it uses nothing. */
export async function tryBorrowed(
  connector: string,
  dataDir: string,
  grant: string,
  port: number,
  options: BorrowedOptions = {},
): Promise<Check> {
  const daemon = `http://127.0.0.1:${port}`;
  const start = connectorCommand(connector);
  const provider: LocalProvider = {
    id: "borrowed",
    displayName: "Borrowed tool",
    kind: "customAcp",
    commandPath: start.commandPath,
    commandArgs: [...start.args, "--grant", grant, "--daemon-url", daemon],
    enabled: true,
  };
  const tried: ToolCheck = await checkTool(provider, {
    dataDir,
    env: { ...(options.env ?? process.env), ...start.env },
    home: options.home,
    platform: options.platform,
    runner: options.runner,
    timeouts: options.timeouts,
    now: options.now,
  });
  let status: Status;
  let detail: string;
  switch (tried.status) {
    case "ready":
      status = "ok";
      detail = "It opened, so T3 Code can use it.";
      break;
    case "signedOut":
      status = "friend";
      detail = "The tool is signed out on your friend's computer.";
      break;
    case "missing":
      status = "fail";
      detail = "TokenShare's connector is missing. Reinstall TokenShare.";
      break;
    default: {
      const why = (tried.detail ?? "").split(/\r?\n\s*\r?\n/)[0] ?? "";
      const localProblem =
        /tokenshare isn'?t running|restart tokenshare|connector is missing|127\.0\.0\.1|localhost/i.test(why);
      const theirs =
        !localProblem &&
        (options.friendSide === true ||
          /on your friend'?s computer/i.test(why) ||
          /can'?t reach|couldn'?t reach|no answer|timed?\s*out|timeout|econnrefused|econnreset|enotfound/i.test(why) ||
          /your friend (has|stopped|paused|shared|can'?t)/i.test(why) ||
          /you'?ve used what your friend shared/i.test(why) ||
          /nobody (else )?in .*(has put|is online)/i.test(why) ||
          /invalid grant or secret/i.test(why) ||
          /connection to your friend/i.test(why));
      status = theirs ? "friend" : "fail";
      detail = why || tried.detail || "It started but didn't open a session.";
    }
  }
  const title = "Opening a session like T3 Code does";
  const result = withEvidence(check("borrowed-session", title, "borrow", status, detail), tried);
  if (status === "friend" && tried.status === "failed") {
    return withMessage(
      result,
      options.friendMessage ??
        "TokenShare can't start the tool you're sharing with me. Can you open Settings in TokenShare and press Set up and test?",
    );
  }
  if (tried.status === "signedOut") {
    return withMessage(
      result,
      "TokenShare says the tool you're sharing with me is signed out on your computer. Can you sign in again, then press Set up and test in TokenShare's settings?",
    );
  }
  if (status === "friend" && options.friendMessage) {
    return withMessage(result, options.friendMessage);
  }
  return result;
}

/* This computer's own tools */

async function toolChecks(
  exam: Exam,
  state: PersistedState,
  paths: Paths,
  options: ToolOptions,
  platform: NodeJS.Platform,
): Promise<Check[]> {
  const here = state.localProviders.filter(
    (provider) => provider.enabled && isOnThisComputer(provider, options),
  );
  if (here.length === 0) {
    const looked = state.localProviders.map((provider) => provider.commandPath);
    const disabled = state.localProviders.filter((provider) => !provider.enabled);
    if (state.localProviders.length > 0 && disabled.length === state.localProviders.length) {
      return [
        withEvidence(
          withFix(
            check(
              "tools",
              "A tool to share",
              "share",
              "fail",
              "Every tool on this computer is switched off. Switch one on to share.",
            ),
            "Turn a tool back on in TokenShare's settings.",
          ),
          { lookedFor: looked, disabled: disabled.map((provider) => provider.id) },
        ),
      ];
    }
    const none = "Claude Code and OpenCode aren't on this computer. You need one of them to share.";
    const unix = "curl -fsSL https://claude.ai/install.sh | bash";
    return [
      askFirst(
        withFix(
          withEvidence(check("tools", "A tool to share", "share", "fail", none), { lookedFor: looked }),
          "Install the one you have a plan for, then sign in. This command is for Claude Code; OpenCode is at opencode.ai.",
          install("irm https://claude.ai/install.ps1 | iex", unix, unix, platform),
        ),
      ),
    ];
  }
  const node = findProgram("node", options);
  // The app checks tools too, so Node's version can't wait for the deep CLI check.
  const needsNode = exam.deep || here.some((provider) => usesClaudeHelper(provider));
  const nodeVersion = node && needsNode ? await versionOf(node, options) : null;
  const isReady = (provider: LocalProvider) =>
    !needsHelper(provider, options) && state.toolChecks[provider.id]?.status === "ready";
  // One working tool is enough to share.
  const bad: Status = here.some(isReady) ? "warn" : "fail";
  const cli = quoted(paths.cli, platform);
  return here.map((provider) => {
    const last: ToolCheck | undefined = state.toolChecks[provider.id];
    const launch: Launch | null = findTool(provider, options);
    const claude = usesClaudeHelper(provider);
    const evidence = {
      starts: launch?.program ?? null,
      lastTest: last ?? null,
      node: claude ? { path: node ?? null, version: nodeVersion } : null,
    };
    const result = (status: Status, detail: string) =>
      withEvidence(check(`tool:${provider.id}`, provider.displayName, "share", status, detail), evidence);
    const tooOld = nodeVersion !== null && !nodeIsNewEnough(nodeVersion);
    if (claude && (node === null || tooOld)) {
      return askFirst(
        withFix(
          result(bad, `Sharing Claude Code needs Node.js ${MIN_NODE_MAJOR} or newer.`),
          "Install Node.js.",
          install("winget install --id OpenJS.NodeJS.LTS -e", "brew install node", "", platform),
        ),
      );
    }
    if (needsHelper(provider, options)) {
      if (findProgram("npm", options) === null) {
        return askFirst(
          withFix(
            result(bad, "Needs npm to download the 380 MB add-on"),
            "Install Node.js, which includes npm.",
            install("winget install --id OpenJS.NodeJS.LTS -e", "brew install node", "", platform),
          ),
        );
      }
      return askFirst(
        withFix(
          result(bad, "Needs a 380 MB add-on"),
          "Download it into TokenShare's own folder.",
          `${cli} setup --goal share --install-claude-addon`,
        ),
      );
    }
    const test = `${cli} setup --goal share`;
    switch (last?.status) {
      case "ready":
        return result("ok", "Ready");
      case undefined:
        return withFix(
          result(bad, "Not tested yet"),
          "Start it once to check. It sends no prompt and uses none of the plan.",
          test,
        );
      case "signedOut":
        return withFix(
          result(bad, "Signed out"),
          signInWhat(provider),
          signInCommand(provider),
        );
      case "missing":
        return withFix(result(bad, "It wasn't found the last time it was tested."), "Test it again.", test);
      case "failed":
        return withFix(
          result(bad, last.detail ?? "It started but didn't open a session."),
          "Test it again.",
          test,
        );
    }
  });
}

function signInWhat(provider: LocalProvider): string {
  if (provider.kind === "claudeCode") return "Open a terminal, run claude, and sign in. Then test it again.";
  if (provider.kind === "openCode") return "Open a terminal and run opencode auth login. Then test it again.";
  return `Sign in to ${provider.displayName} in a terminal, then test it again.`;
}

function signInCommand(provider: LocalProvider): string | null {
  if (provider.kind === "claudeCode") return "claude auth login";
  if (provider.kind === "openCode") return "opencode auth login";
  return null;
}

export function backgroundCheck(
  state: PersistedState,
  paths: Paths,
  start: boolean | null,
  platform: NodeJS.Platform = process.platform,
): Check {
  const evidence = { keepRunning: state.keepRunning, startWithComputer: start };
  const title = "Running in the background";
  if (state.keepRunning) {
    if (start === false) {
      return askFirst(
        withFix(
          withEvidence(
            check(
              "background",
              title,
              "share",
              "warn",
              "Stays on when you close the window, but won't start with the computer.",
            ),
            evidence,
          ),
          "Turn on starting with the computer.",
          `${quoted(paths.cli, platform)} setup --goal share --keep-running on --start-with-computer on`,
        ),
      );
    }
    return withEvidence(
      check(
        "background",
        title,
        "share",
        "ok",
        start === null
          ? "Stays on when you close the window. TokenShare's settings say whether it starts with the computer."
          : "Stays on when you close the window",
      ),
      evidence,
    );
  }
  return askFirst(
    withFix(
      withEvidence(
        check(
          "background",
          title,
          "share",
          "warn",
          "Friends are cut off when you close the window.",
        ),
        evidence,
      ),
      "Keep it running in the tray, and start it with the computer.",
      `${quoted(paths.cli, platform)} setup --goal share --keep-running on --start-with-computer on`,
    ),
  );
}
