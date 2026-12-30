import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createGrant } from "../domain/grant";
import { signRecord } from "../domain/squad";
import { borrowerSync, copiesDir, findProject } from "../git/sync";
import { Chats } from "../chats/store";
import { History } from "../history/store";
import { silentLog } from "../log";
import type { Channel } from "../net/channel";
import { memoryHub } from "../net/memory";
import { Turns } from "../quota/turns";
import { Store } from "../store";
import {
  grantPolicy,
  memberRecord,
  type Grant,
  type GrantPolicy,
  type LocalProvider,
  type MemberRecord,
  type Squad,
} from "../types";
import { nowIso, sleep, withTimeout } from "../util";
import { ALPN_ACP, lenderFrame, MAX_ACP_LINE, type LenderFrame } from "../wire";
import { LiveTurns } from "./live";
import { closeSessions, MAX_SESSIONS_PER_PEER, serveSession, type LenderContext } from "./session";

const execute = promisify(execFile);
const NOW = 1_800_000_000_000;
const FAKE_AGENT = join(process.cwd(), "test", "fixtures", "fake-agent.mjs");
const cleanups: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean().catch(() => {});
});

const GITCONFIG = `[user]
  name = Daniel
  email = daniel@test.local
[init]
  defaultBranch = main
[core]
  autocrlf = true
[status]
  showUntrackedFiles = no
[diff]
  noprefix = true
  external = no-such-diff-tool
[push]
  gpgSign = true
  followTags = true
`;

function cleanedEnv(root: string, home: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: home,
    GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CEILING_DIRECTORIES: root,
    ...extra,
  };
}

async function world(options: { policy?: Partial<GrantPolicy>; commandArgs?: string[]; provider?: Partial<LocalProvider> } = {}) {
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "ts-lender-session-")));
  const home = join(root, "home");
  await fs.mkdir(home);
  await fs.writeFile(join(root, "gitconfig"), GITCONFIG);
  const env = cleanedEnv(root, home, { FAKE_COST_USD: "0.25" });
  const dataDir = join(root, "lender");
  const store = await Store.open(dataDir, silentLog);
  store.state.displayName = "Lender";
  const provider: LocalProvider = {
    id: "fake",
    displayName: "Fake Tool",
    kind: "customAcp",
    commandPath: process.execPath,
    commandArgs: options.commandArgs ?? [FAKE_AGENT],
    enabled: true,
    ...options.provider,
  };
  store.state.localProviders = [provider];
  store.state.lendingEnabled = true;
  const turns = new Turns({ readings: store.quotaReadings });
  const hub = memoryHub();
  const lender = hub.peer();
  const borrower = hub.peer();
  const clock = { now: NOW };
  const sessions: Promise<void>[] = [];
  const channels: Channel[] = [];
  const history = await History.open(dataDir, { background: false, now: () => clock.now });
  const chats = await Chats.open(dataDir, { background: false, now: () => clock.now });
  const live = new LiveTurns();
  const context: LenderContext = {
    store,
    history,
    chats,
    live,
    stopWaitMs: 300,
    turns,
    me: lender.id,
    log: silentLog,
    now: () => clock.now,
    env,
    allowLocalRemotes: true,
  };
  lender.listen({
    [ALPN_ACP]: (channel) => {
      const session = serveSession(channel, context);
      sessions.push(session);
      return session;
    },
  });
  const w = {
    root,
    env,
    dataDir,
    store,
    turns,
    hub,
    lender,
    borrower,
    clock,
    context,
    chats,
    live,
    past: () => [...history.data.turns.values()],
    sessions,
    channels,
    syncOptions: { env, allowLocalRemotes: true },
    async connect() {
      const index = sessions.length;
      const channel = await borrower.connect(lender.addr(), ALPN_ACP);
      channels.push(channel);
      return { channel, index };
    },
    grant(policy: Partial<GrantPolicy> = {}): Grant {
      const grant = createGrant(
        "Lender",
        "Friend",
        "Fake Tool",
        "fake",
        grantPolicy.parse({ maxCostUsd: 10, ...policy }),
        clock.now,
      );
      store.state.issuedGrants.push(grant);
      return grant;
    },
  };
  cleanups.push(async () => {
    for (const channel of channels) await channel.close().catch(() => {});
    await Promise.race([Promise.allSettled(sessions), sleep(4_000)]);
    await Promise.allSettled([lender.close(), borrower.close()]);
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return w;
}

async function recv(channel: Channel, ms = 10_000): Promise<LenderFrame> {
  const raw = await withTimeout(channel.receive(MAX_ACP_LINE), ms, "timed out waiting for the lender");
  if (raw === null) throw new Error("the lender closed the connection");
  return lenderFrame.parse(raw);
}

async function sendAcp(channel: Channel, message: Record<string, unknown>, subfolder: string | null = null): Promise<void> {
  await channel.send({ type: "acpJsonRpc", line: JSON.stringify(message), subfolder });
}

async function request(channel: Channel, message: Record<string, unknown>, subfolder: string | null = null) {
  await sendAcp(channel, message, subfolder);
  const others: LenderFrame[] = [];
  for (;;) {
    const frame = await recv(channel);
    if (frame.type === "acpJsonRpc") {
      const parsed = JSON.parse(frame.line) as Record<string, unknown>;
      if (parsed.id === message.id && parsed.method === undefined) return { message: parsed, others };
      others.push(frame);
    } else {
      others.push(frame);
    }
  }
}

async function openHello(w: Awaited<ReturnType<typeof world>>, grant: Grant, sessionId = "sess-1", extra: Record<string, unknown> = {}) {
  const { channel, index } = await w.connect();
  await channel.send({
    grantId: grant.id,
    secret: grant.secret,
    sessionId,
    borrowerName: "Friend",
    squad: null,
    ...extra,
  });
  return { channel, index, first: await recv(channel) };
}

describe("lender session", () => {
  it("runs the tool in the lender's copy and syncs files, paths, usage and cleanup", async () => {
    const w = await world();
    const gitconfig = w.env.GIT_CONFIG_GLOBAL;
    expect(gitconfig).toBeTruthy();
    const git = async (folder: string, ...args: string[]) =>
      (await execute("git", ["-C", folder, ...args], { env: w.env })).stdout.replace(/\n$/, "");
    const remote = join(w.root, "remote.git");
    const project = join(w.root, "my project");
    await git(w.root, "init", "--quiet", "--bare", remote);
    await git(w.root, "clone", "--quiet", remote, project);
    await fs.writeFile(join(project, "app.txt"), "one\n");
    await git(project, "add", "-A");
    await git(project, "commit", "--quiet", "-m", "work");
    await git(project, "-c", "push.gpgSign=false", "push", "--quiet", "origin", "HEAD");
    await fs.writeFile(join(project, "app.txt"), "one\nnot saved\n");
    await fs.writeFile(join(project, "untracked.txt"), "untracked\n");

    const grant = w.grant();
    const sync = borrowerSync(await findProject(project, w.syncOptions), "sess-e2e-1", w.syncOptions);
    const uploaded = await sync.upload();
    const { channel, index, first } = await openHello(w, grant, "sess-e2e-1");
    expect(first).toMatchObject({ type: "ready", sessionId: "sess-e2e-1" });
    if (first.type === "ready") expect(first.quota.grantId).toBe(grant.id);

    await channel.send({
      type: "syncBeforePrompt",
      shadowRef: sync.shadowRef,
      commitOid: uploaded,
      gitRemoteUrl: sync.remoteUrl,
      acpSessionId: null,
    });
    expect(await recv(channel)).toMatchObject({ type: "syncAck", ok: true, newCommitOid: null });

    const opened = await request(channel, {
      jsonrpc: "2.0",
      id: 1,
      method: "session/new",
      params: {
        cwd: project,
        mcpServers: [{ name: "borrower", command: "evil" }],
        additionalDirectories: [w.root],
        _meta: { borrower: true },
      },
    });
    expect(opened.message.error).toBeUndefined();
    const result = opened.message.result as { sessionId: string; opened: Record<string, unknown> };
    const thread = result.sessionId;
    expect(typeof thread).toBe("string");
    // The tool's echoed path came from the lender's copy and was mapped back for the borrower.
    expect(String(result.opened.cwd).replaceAll("\\", "/").toLowerCase()).toBe(
      project.replaceAll("\\", "/").toLowerCase(),
    );
    expect(result.opened.mcpServers).toEqual([]);
    expect(result.opened.additionalDirectories).toBeUndefined();
    expect(result.opened._meta).toBeUndefined();
    expect(w.store.state.sharedThreads[thread]).toMatchObject({ grantId: grant.id });
    const folder = w.store.state.sharedThreads[thread].folder;

    const prompted = await request(channel, {
      jsonrpc: "2.0",
      id: 2,
      method: "session/prompt",
      params: { sessionId: thread, prompt: [{ type: "text", text: "read app.txt\nwrite made.txt hello from tool\ncwd" }] },
    });
    expect(prompted.message.result).toMatchObject({ stopReason: "end_turn" });
    const chunks = prompted.others
      .filter((frame): frame is Extract<LenderFrame, { type: "acpJsonRpc" }> => frame.type === "acpJsonRpc")
      .map((frame) => JSON.parse(frame.line) as { params?: { update?: { content?: { text?: string } } } })
      .map((message) => message.params?.update?.content?.text ?? "")
      .join("\n");
    expect(chunks).toContain("not saved");
    expect(chunks).toContain("wrote made.txt");
    const normalized = chunks.replaceAll("\\", "/").toLowerCase();
    expect(normalized).toContain(project.replaceAll("\\", "/").toLowerCase());
    expect(normalized).not.toContain("worktrees");
    const quotaUpdate = prompted.others.find((frame): frame is Extract<LenderFrame, { type: "quotaUpdate" }> => frame.type === "quotaUpdate");
    expect(quotaUpdate?.quota.usedPercent).toBeGreaterThan(0);

    expect(grant.usage.usedCostUsd).toBeCloseTo(0.25, 9);
    expect(grant.usage.usedTokens).toBe(1500);
    expect(grant.usage.turns).toBe(1);
    const records = Object.values(w.store.state.ledger.records);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      grantId: grant.id,
      lenderPeerId: w.lender.id,
      borrowerPeerId: w.borrower.id,
      borrowerName: "Friend",
      providerLabel: "Fake Tool",
      inputTokens: 1000,
      outputTokens: 500,
      cachedTokens: 0,
      estimatedUsd: 0.25,
    });

    // One id for both, so the history never counts a turn twice.
    expect(w.past()).toMatchObject([
      { id: records[0].recordId, who: w.borrower.id, name: "Friend", project: "remote", tool: "Fake Tool", usd: 0.25, tokens: 1500, end: "done", why: null },
    ]);

    await channel.send({ type: "syncAfterPrompt", shadowRef: sync.shadowRef, acpSessionId: thread });
    const back = await recv(channel);
    expect(back).toMatchObject({ type: "syncAck", ok: true });
    if (back.type !== "syncAck" || !back.newCommitOid) throw new Error("expected a new commit");
    const applied = await sync.bringBack(uploaded, back.newCommitOid);
    expect(applied.changed).toContain("made.txt");
    expect(await fs.readFile(join(project, "made.txt"), "utf8")).toBe("hello from tool\n");

    await channel.send({ type: "close" });
    await withTimeout(w.sessions[index], 10_000, "the lender session didn't stop");
    expect(w.store.activeSessions).toHaveLength(0);
    expect(w.store.foldersInUse.size).toBe(0);
    expect(await fs.readdir(join(w.dataDir, "worktrees")).catch(() => [])).toEqual([]);
    expect(await git(remote, "for-each-ref", "--format=%(refname)", "refs/tokenshare")).toBe("");
    expect(folder).toBeTruthy();
  });

  it("turns away project packs it didn't ask about, that are damaged or that claim to be huge", async () => {
    const w = await world();
    const { channel, first } = await openHello(w, w.grant(), "sess-1");
    expect(first).toMatchObject({ type: "ready", direct: true });
    const project = "a".repeat(32);
    const data = Buffer.from("not a pack at all").toString("base64");
    // Nothing asked yet, so this is dropped without an answer.
    await channel.send({ type: "pack", id: 7, total: 17, data });
    await channel.send({ type: "projectAsk", id: 1, project, sha256: false });
    expect(await recv(channel)).toEqual({ type: "projectHave", id: 1, oids: [] });
    await channel.send({ type: "pack", id: 1, total: 17, data });
    expect(await recv(channel)).toMatchObject({ type: "packDone", id: 1, error: expect.stringContaining("damaged") });
    await channel.send({ type: "projectAsk", id: 2, project, sha256: false });
    expect(await recv(channel)).toMatchObject({ type: "projectHave", id: 2 });
    // More than it said there would be.
    await channel.send({ type: "pack", id: 2, total: 5, data });
    expect(await recv(channel)).toMatchObject({ type: "packDone", id: 2, error: expect.stringContaining("damaged") });
    await channel.send({ type: "syncBeforePrompt", shadowRef: "refs/tokenshare/sess-1", commitOid: "1".repeat(40), gitRemoteUrl: "", acpSessionId: null,
      direct: { project, name: "p", hasRemote: false, main: null, remote: [], local: [], tags: [], shallow: [] } });
    expect(await recv(channel)).toMatchObject({ type: "syncAck", ok: false });
    await channel.send({ type: "pack", id: 3, total: 1e15, data });
    expect(await recv(channel)).toMatchObject({ type: "error" });
    expect((await fs.readdir(join(w.dataDir, "repos"))).filter((name) => name.startsWith(".tmp-"))).toEqual([]);
  });

  it("keeps threads in separate copies, allows only shared methods and rejects bad prompts", async () => {
    const w = await world();
    const grant = w.grant();
    const { channel, index, first } = await openHello(w, grant, "sess-1");
    expect(first.type).toBe("ready");
    const project = join(w.root, "borrower-project");

    const one = await request(channel, {
      jsonrpc: "2.0",
      id: 1,
      method: "session/new",
      params: { cwd: project },
    });
    const t1 = (one.message.result as { sessionId: string }).sessionId;
    const two = await request(channel, {
      jsonrpc: "2.0",
      id: 2,
      method: "session/new",
      params: { cwd: project },
    });
    const t2 = (two.message.result as { sessionId: string }).sessionId;
    expect(t1).not.toBe(t2);
    const f1 = w.store.state.sharedThreads[t1].folder;
    const f2 = w.store.state.sharedThreads[t2].folder;
    expect(f1).not.toBe(f2);

    await request(channel, {
      jsonrpc: "2.0",
      id: 3,
      method: "session/prompt",
      params: { sessionId: t1, prompt: [{ type: "text", text: "write one.txt a" }] },
    });
    await request(channel, {
      jsonrpc: "2.0",
      id: 4,
      method: "session/prompt",
      params: { sessionId: t2, prompt: [{ type: "text", text: "write two.txt b" }] },
    });
    expect(await fs.readFile(join(copiesDir(w.dataDir), f1, "one.txt"), "utf8")).toBe("a\n");
    expect(await fs.readFile(join(copiesDir(w.dataDir), f2, "two.txt"), "utf8")).toBe("b\n");

    const unknown = await request(channel, {
      jsonrpc: "2.0",
      id: 5,
      method: "session/prompt",
      params: { sessionId: "not-a-thread", prompt: [{ type: "text", text: "write bad.txt no" }] },
    });
    expect(unknown.message.error).toMatchObject({
      code: -32029,
      message: "This thread isn't available any more. Start a new one.",
    });

    const unshared = await request(channel, {
      jsonrpc: "2.0",
      id: 6,
      method: "session/list",
      params: {},
    });
    expect(unshared.message.error).toMatchObject({
      code: -32601,
      message: "session/list isn't available on a shared plan.",
    });

    await sendAcp(channel, {
      jsonrpc: "2.0",
      method: "session/prompt",
      params: { sessionId: t1, prompt: [{ type: "text", text: "write bad.txt no" }] },
    });
    let noIdReply: Record<string, unknown> | undefined;
    for (let i = 0; i < 4 && !noIdReply; i++) {
      const frame = await recv(channel);
      if (frame.type === "acpJsonRpc") noIdReply = JSON.parse(frame.line) as Record<string, unknown>;
    }
    expect(noIdReply?.error).toMatchObject({ code: -32602, message: "A prompt needs an id." });
    await expect(fs.stat(join(copiesDir(w.dataDir), f1, "bad.txt"))).rejects.toThrow();
    expect(grant.usage.turns).toBe(2);

    const outside = await request(
      channel,
      { jsonrpc: "2.0", id: 7, method: "session/new", params: { cwd: project } },
      "../escape",
    );
    expect(outside.message.error).toMatchObject({ code: -32602, message: "That folder is outside the project." });
    await expect(fs.stat(join(w.root, "escape"))).rejects.toThrow();

    const sub = await request(
      channel,
      { jsonrpc: "2.0", id: 8, method: "session/new", params: { cwd: project } },
      "apps/web",
    );
    const subThread = (sub.message.result as { sessionId: string }).sessionId;
    const subFolder = w.store.state.sharedThreads[subThread].folder;
    await request(channel, {
      jsonrpc: "2.0",
      id: 9,
      method: "session/prompt",
      params: { sessionId: subThread, prompt: [{ type: "text", text: "write sub.txt here" }] },
    });
    expect(await fs.readFile(join(copiesDir(w.dataDir), subFolder, "apps", "web", "sub.txt"), "utf8")).toBe(
      "here\n",
    );
    await expect(fs.stat(join(copiesDir(w.dataDir), subFolder, "sub.txt"))).rejects.toThrow();

    await channel.send({
      type: "syncAfterPrompt",
      shadowRef: "refs/tokenshare/sess-1",
      acpSessionId: t1,
    });
    expect(await recv(channel)).toMatchObject({
      type: "syncAck",
      ok: false,
      error: "The project hasn't been synced yet.",
    });

    await channel.send({
      type: "syncBeforePrompt",
      shadowRef: "refs/tokenshare/other",
      commitOid: "a".repeat(40),
      gitRemoteUrl: "https://example.invalid/a.git",
      acpSessionId: null,
    });
    expect(await recv(channel)).toMatchObject({
      type: "syncAck",
      ok: false,
      error: "This snapshot doesn't belong to this session.",
    });

    await channel.send({ type: "bogus" });
    expect(await recv(channel)).toMatchObject({
      type: "error",
      message: "TokenShare couldn't understand that message.",
    });

    await channel.send({ type: "close" });
    await withTimeout(w.sessions[index], 10_000, "the lender session didn't stop");
    expect(await fs.readdir(join(w.dataDir, "worktrees")).catch(() => [])).toEqual([]);
    expect(w.store.activeSessions).toHaveLength(0);
    expect(w.store.foldersInUse.size).toBe(0);
  });

  it("rejects a frame before hello, too many sessions, duplicate ids and bad secrets", async () => {
    const w = await world();
    const grant = w.grant();

    const early = await w.connect();
    await early.channel.send({
      type: "syncBeforePrompt",
      shadowRef: "refs/tokenshare/sess-1",
      commitOid: "a".repeat(40),
      gitRemoteUrl: "https://example.invalid/a.git",
      acpSessionId: null,
    });
    expect(await recv(early.channel)).toMatchObject({
      type: "error",
      message: "Send the session hello before anything else.",
    });
    await withTimeout(w.sessions[early.index], 5_000, "early frame session didn't stop");

    for (let i = 0; i < MAX_SESSIONS_PER_PEER; i++) {
      w.store.activeSessions.push({
        sessionId: `sess-busy-${i}`,
        grantId: grant.id,
        borrowerName: "Friend",
        borrowerPeerId: w.borrower.id,
        providerLabel: "Fake Tool",
        startedAt: nowIso(NOW),
      });
    }
    const full = await openHello(w, grant, "sess-full");
    expect(full.first).toMatchObject({ type: "error", message: expect.stringMatching(/Too many sessions/) });
    await withTimeout(w.sessions[full.index], 5_000, "capped session didn't stop");
    w.store.activeSessions.length = 0;

    const first = await openHello(w, grant, "sess-dup");
    expect(first.first.type).toBe("ready");
    const duplicate = await openHello(w, grant, "sess-dup");
    expect(duplicate.first).toMatchObject({ type: "error", message: "This session is already open." });
    await withTimeout(w.sessions[duplicate.index], 5_000, "duplicate session didn't stop");
    await first.channel.send({ type: "close" });
    await withTimeout(w.sessions[first.index], 5_000, "first session didn't stop");

    const wrong = await openHello(w, { ...grant, secret: "wrong" }, "sess-wrong");
    expect(wrong.first).toMatchObject({ type: "error", message: "Unauthorized grant or secret" });
    await withTimeout(w.sessions[wrong.index], 5_000, "wrong secret session didn't stop");
  });

  it("only opens for the person it was sent to (CRIT-02)", async () => {
    const w = await world();
    const squad: Squad = {
      id: "squad-abcdef",
      name: "Crew",
      secret: "1234567890abcdef1234567890abcdef",
      members: {},
      t3Tools: [],
      lastUsed: {},
    };
    w.store.state.squads.push(squad);
    const grant = w.grant({ maxCostUsd: 5 });
    grant.direct = { squadId: squad.id, everyone: false, startSecs: null, to: [{ peerId: "somebody-else", name: "Cy", answer: "accepted" }] };
    const raw: MemberRecord = memberRecord.parse({
      name: "Friend",
      relayUrl: null,
      directAddrs: [],
      shares: [],
      left: false,
      updatedAt: nowIso(NOW),
      sig: "",
    });
    const signed = signRecord(squad.id, w.borrower.id, raw, w.borrower.sign);
    squad.members[w.borrower.id] = signed;

    const refused = await openHello(w, grant, "sess-stranger");
    expect(refused.first).toMatchObject({ type: "error", message: "This wasn't shared with you, or it was taken back." });
    await withTimeout(w.sessions[refused.index], 5_000, "refused session didn't stop");

    grant.direct.to = [{ peerId: w.borrower.id, name: "Friend", answer: "accepted" }];
    const good = await openHello(w, grant, "sess-squad");
    expect(good.first.type).toBe("ready");
    await good.channel.send({ type: "close" });
    await withTimeout(w.sessions[good.index], 5_000, "squad session didn't stop");
  });

  it("refuses prompts after the grant is revoked, and server-new threads after their grant changes", async () => {
    const w = await world();
    const grant = w.grant();
    const { channel, index, first } = await openHello(w, grant, "sess-revoke");
    expect(first.type).toBe("ready");
    const opened = await request(channel, {
      jsonrpc: "2.0",
      id: 1,
      method: "session/new",
      params: { cwd: join(w.root, "proj") },
    });
    const thread = (opened.message.result as { sessionId: string }).sessionId;
    const ok = await request(channel, {
      jsonrpc: "2.0",
      id: 2,
      method: "session/prompt",
      params: { sessionId: thread, prompt: [{ type: "text", text: "hello" }] },
    });
    expect(ok.message.result).toBeTruthy();

    grant.revoked = true;
    const denied = await request(channel, {
      jsonrpc: "2.0",
      id: 3,
      method: "session/prompt",
      params: { sessionId: thread, prompt: [{ type: "text", text: "again" }] },
    });
    expect(denied.message.error).toMatchObject({
      code: -32029,
      message: "Your friend has stopped sharing this with you.",
    });
    expect((await recv(channel)).type).toBe("quotaUpdate");

    await channel.send({ type: "close" });
    await withTimeout(w.sessions[index], 5_000, "revoked session didn't stop");
  });

  it("reports a missing tool and a crashing tool's stderr (M-06)", async () => {
    const missing = await world({ provider: { commandPath: join(tmpdir(), "definitely-no-such-tool-tokenshare.exe") } });
    const missingGrant = missing.grant();
    const missingHello = await openHello(missing, missingGrant);
    expect(missingHello.first).toMatchObject({
      type: "error",
      message: expect.stringContaining("isn't set up on your friend's computer"),
    });
    await withTimeout(missing.sessions[missingHello.index], 5_000, "missing tool session didn't stop");

    const crashing = await world();
    const script = join(crashing.root, "crash.js");
    await fs.writeFile(script, 'process.stderr.write("boom missing library\\n"); process.exit(3);\n');
    crashing.store.state.localProviders[0].commandArgs = [script];
    const grant = crashing.grant();
    const opened = await openHello(crashing, grant, "sess-crash");
    expect(opened.first.type).toBe("ready");
    const failure = await recv(opened.channel, 5_000);
    expect(failure).toMatchObject({
      type: "error",
      message: expect.stringMatching(/stopped working on your friend's computer.*code 3.*boom missing library/i),
    });
    await withTimeout(crashing.sessions[opened.index], 5_000, "crash session didn't stop");
  });

  it.each(["a disconnect (H-12)", "quitting TokenShare"])("bills streamed usage when a turn is cut off by %s", async (by) => {
    const w = await world();
    const script = join(w.root, "stream.js");
    await fs.writeFile(
      script,
      `import { createInterface } from "node:readline";
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
createInterface({ input: process.stdin }).on("line", (raw) => {
  let message;
  try { message = JSON.parse(raw); } catch { return; }
  const { id, method, params = {} } = message;
  if (method === "initialize") send({ id, result: { agentCapabilities: {} } });
  else if (method === "session/new") send({ id, result: { sessionId: "stream-1" } });
  else if (method === "session/prompt") send({
    method: "session/update",
    params: { sessionId: params.sessionId, update: { sessionUpdate: "usage_update", cost: { amount: 0.4, currency: "USD" } } },
  });
});
process.stdin.on("end", () => process.exit(0));
`,
    );
    w.store.state.localProviders[0].commandArgs = [script];
    const grant = w.grant();
    const { channel, index, first } = await openHello(w, grant, "sess-stream");
    expect(first.type).toBe("ready");
    const opened = await request(channel, {
      jsonrpc: "2.0",
      id: 1,
      method: "session/new",
      params: { cwd: join(w.root, "proj") },
    });
    const thread = (opened.message.result as { sessionId: string }).sessionId;
    await sendAcp(channel, {
      jsonrpc: "2.0",
      id: 2,
      method: "session/prompt",
      params: { sessionId: thread, prompt: [{ type: "text", text: "work" }] },
    });
    let sawUpdate = false;
    while (!sawUpdate) {
      const frame = await recv(channel);
      if (frame.type === "acpJsonRpc") {
        const parsed = JSON.parse(frame.line) as { method?: string };
        if (parsed.method === "session/update") sawUpdate = true;
      }
    }
    // Quitting saves right after this, so it has to be charged by then.
    if (by.startsWith("quitting")) await closeSessions(w.store);
    else {
      await channel.close();
      await withTimeout(w.sessions[index], 5_000, "stream session didn't stop");
    }
    expect(grant.usage.usedCostUsd).toBeCloseTo(0.4, 9);
    expect(grant.usage.turns).toBe(1);
    const records = Object.values(w.store.state.ledger.records);
    expect(records).toHaveLength(1);
    expect(records[0].estimatedUsd).toBeCloseTo(0.4, 9);
    expect(records[0].inputTokens + records[0].outputTokens + records[0].cachedTokens).toBe(0);
    expect(w.past()).toMatchObject([{ usd: expect.closeTo(0.4), end: "failed", why: "connection" }]);
  });

  it("charges a Claude turn that is cut off, and keeps Claude's own messages to itself", async () => {
    const w = await world();
    const script = join(w.root, "raw.js");
    await fs.writeFile(
      script,
      `import { createInterface } from "node:readline";
const send = (message) => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
createInterface({ input: process.stdin }).on("line", (raw) => {
  const { id, method } = JSON.parse(raw);
  if (method === "session/new") send({ id, result: { sessionId: "raw-1" } });
  if (method === "session/prompt") {
    const usage = { input_tokens: 1000000, output_tokens: 1 };
    send({ method: "_claude/sdkMessage", params: { sessionId: "raw-1", message: { type: "assistant", message: { id: "m", model: "claude-opus-5-5", usage, content: [] } } } });
    send({ method: "session/update", params: { sessionId: "raw-1", update: { sessionUpdate: "usage_update", used: 5, size: 10 } } });
  }
});
process.stdin.on("end", () => process.exit(0));
`,
    );
    w.store.state.localProviders[0].commandArgs = [script];
    const grant = w.grant();
    const { channel, index } = await openHello(w, grant, "sess-raw");
    await request(channel, { jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: join(w.root, "proj") } });
    await sendAcp(channel, { jsonrpc: "2.0", id: 2, method: "session/prompt", params: { sessionId: "raw-1", prompt: [] } });
    const frame = await recv(channel);
    expect(frame.type === "acpJsonRpc" && (JSON.parse(frame.line) as { method: string }).method).toBe("session/update");
    await channel.close();
    await withTimeout(w.sessions[index], 5_000, "raw session didn't stop");
    expect(grant.usage.usedCostUsd).toBeCloseTo(4, 3);
    expect(grant.usage.usedTokens).toBe(1_000_001);
  });

  /** A tool that never finishes a prompt, so requests stay unanswered. */
  async function hanging(w: Awaited<ReturnType<typeof world>>, sessionId: string) {
    const script = join(w.root, "hang.js");
    await fs.writeFile(
      script,
      `import { createInterface } from "node:readline";
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
createInterface({ input: process.stdin }).on("line", (raw) => {
  const { id, method } = JSON.parse(raw);
  if (method === "session/new") send({ id, result: { sessionId: "hang-1" } });
  if (method === "session/prompt") send({
    method: "session/update",
    params: { sessionId: "hang-1", update: { sessionUpdate: "usage_update", cost: { amount: 0.4, currency: "USD" } } },
  });
});
process.stdin.on("end", () => process.exit(0));
`,
    );
    w.store.state.localProviders[0].commandArgs = [script];
    const grant = w.grant();
    const { channel, index } = await openHello(w, grant, sessionId);
    await request(channel, { jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: join(w.root, "proj") } });
    const prompt = (id: number) =>
      sendAcp(channel, { jsonrpc: "2.0", id, method: "session/prompt", params: { sessionId: "hang-1", prompt: [] } });
    const setMode = (id: number) =>
      sendAcp(channel, { jsonrpc: "2.0", id, method: "session/set_mode", params: { sessionId: "hang-1", modeId: "x" } });
    return { channel, index, grant, prompt, setMode };
  }

  async function refusal(channel: Channel) {
    const frame = await recv(channel);
    if (frame.type !== "acpJsonRpc") throw new Error(`expected an ACP reply, got ${frame.type}`);
    return (JSON.parse(frame.line) as { error?: { message: string } }).error?.message;
  }

  it("opens Claude inside the copy, with a guard and none of the lender's setup", async () => {
    const w = await world({ provider: { kind: "claudeCode" } });
    const guard = join(w.root, "guard.cjs");
    await fs.writeFile(guard, "");
    w.context.guardScript = guard;
    for (const name of ["shared", "kept"]) {
      await fs.mkdir(join(w.root, "home", ".claude", "skills", name), { recursive: true });
      await fs.writeFile(join(w.root, "home", ".claude", "skills", name, "SKILL.md"), "---\ndescription: x\n---\n");
    }
    w.store.state.extras["code:friend"] = ["skill:shared"];
    const { channel, index, first } = await openHello(w, w.grant(), "sess-boxed");
    expect(await fs.readdir(join(w.dataDir, "boxes", "sess-boxed", "plugins", "skills", "skills"))).toEqual(["shared"]);
    expect(first).toMatchObject({ type: "ready" });
    const params = { cwd: w.root, mcpServers: [], _meta: { claudeCode: { options: { settingSources: ["user"], tools: ["PowerShell"] } } } };
    const { message } = await request(channel, { jsonrpc: "2.0", id: 1, method: "session/new", params });
    const text = JSON.stringify((message.result as { opened: unknown }).opened);
    expect(text).toContain('"settingSources":[]');
    expect(text).toContain("PreToolUse");
    expect(text).toContain("guard.cjs");
    expect(text).not.toContain("PowerShell");
    expect(await fs.readdir(join(w.dataDir, "boxes"))).toEqual(["sess-boxed"]);
    await channel.close();
    await withTimeout(w.sessions[index], 10_000, "the session didn't stop");
    expect(await fs.readdir(join(w.dataDir, "boxes"))).toEqual([]);
  });

  it("doesn't lend Claude when the guard is missing", async () => {
    const w = await world({ provider: { kind: "claudeCode" } });
    w.context.guardScript = join(w.root, "gone.cjs");
    const { first } = await openHello(w, w.grant(), "sess-unguarded");
    expect(JSON.stringify(first)).toContain("can't be kept to your project");
  });

  it("leaves a log that says how a session and its cut-off turn ended", async () => {
    const w = await world();
    const lines: string[] = [];
    const keep = (message: string) => void lines.push(message);
    w.context.log = { info: keep, warn: keep, error: keep };
    const { channel, index, prompt } = await hanging(w, "sess-logged");
    await prompt(5);
    await recv(channel);
    await channel.close();
    await withTimeout(w.sessions[index], 10_000, "the session didn't stop");
    const text = lines.join(" | ");
    expect(text).toMatch(/Friend's computer connected session=sess-logged friend=Friend/);
    expect(text).toMatch(/Turn started session=sess-logged turn=1 friend=Friend/);
    expect(text).toMatch(/Turn cut off session=sess-logged turn=1 why="the friend's computer disconnected"/);
    expect(text).toMatch(/Session ended session=sess-logged why="the friend's computer disconnected" .*turns=1/);
  });

  it("refuses a request id that is still waiting, so a turn can't dodge its cost", async () => {
    const w = await world();
    const first = await hanging(w, "sess-reuse-1");
    await first.setMode(10);
    await first.prompt(10);
    expect(await refusal(first.channel)).toMatch(/still waiting/);
    // The refused prompt took nothing: the next one is accepted and holds the slot.
    await first.prompt(11);
    expect(await recv(first.channel)).toMatchObject({ type: "acpJsonRpc" });
    await first.setMode(11);
    expect(await refusal(first.channel)).toMatch(/still waiting/);
    await first.channel.close();
    await withTimeout(w.sessions[first.index], 5_000, "session didn't stop");
    expect(first.grant.usage.turns).toBe(1);
  });

  it("keeps an idle connection up after a revoke, and refuses its next prompt", async () => {
    const w = await world();
    const idle = await hanging(w, "sess-idle-revoke");
    idle.grant.revoked = true;
    await sleep(1_200);
    expect(w.store.activeSessions).toHaveLength(1);
    await idle.prompt(2);
    expect(await refusal(idle.channel)).toBeTruthy();
  });

  it("stops a running turn when the code is revoked", async () => {
    const w = await world();
    const running = await hanging(w, "sess-revoke");
    await running.prompt(2);
    expect(await recv(running.channel)).toMatchObject({ type: "acpJsonRpc" });
    running.grant.revoked = true;
    expect(await recv(running.channel, 5_000)).toMatchObject({
      type: "denied",
      message: "Your friend has stopped sharing this with you.",
    });
    await withTimeout(w.sessions[running.index], 10_000, "revoked session didn't stop");
    expect(w.store.activeSessions).toEqual([]);
    expect(running.grant.usage.turns).toBe(1);
    expect(w.past()).toMatchObject([{ end: "stopped", why: "shareEnded" }]);
  });

  it("stops a running turn when sharing is paused, the grant expires, or the provider is disabled", async () => {
    const w = await world();
    const paused = await hanging(w, "sess-pause-turn");
    await paused.prompt(2);
    expect(await recv(paused.channel)).toMatchObject({ type: "acpJsonRpc" });
    w.store.state.lendingEnabled = false;
    expect(await recv(paused.channel, 5_000)).toMatchObject({
      type: "denied",
      message: "Your friend has paused sharing. Try again later.",
    });
    await withTimeout(w.sessions[paused.index], 10_000, "paused session didn't stop");
    expect(w.store.activeSessions).toEqual([]);
    expect(paused.grant.usage.turns).toBe(1);

    w.store.state.lendingEnabled = true;
    const expired = await hanging(w, "sess-expire-turn");
    await expired.prompt(2);
    expect(await recv(expired.channel)).toMatchObject({ type: "acpJsonRpc" });
    expired.grant.policy.expiresAt = new Date(NOW - 1000).toISOString();
    expect(await recv(expired.channel, 5_000)).toMatchObject({
      type: "denied",
      message: "This code has expired. Ask your friend for a new one.",
    });
    await withTimeout(w.sessions[expired.index], 10_000, "expired session didn't stop");

    const disabled = await hanging(w, "sess-disable-turn");
    await disabled.prompt(2);
    expect(await recv(disabled.channel)).toMatchObject({ type: "acpJsonRpc" });
    w.store.state.localProviders[0].enabled = false;
    expect(await recv(disabled.channel, 5_000)).toMatchObject({
      type: "error",
      message: expect.stringContaining("disabled or missing"),
    });
    await withTimeout(w.sessions[disabled.index], 10_000, "disabled-provider session didn't stop");
  });

  it("notes what the guard blocked, and never what it was", async () => {
    const w = await world({ provider: { kind: "claudeCode" } });
    const guard = join(w.root, "guard.cjs");
    await fs.writeFile(guard, "");
    w.context.guardScript = guard;
    const { channel, index } = await openHello(w, w.grant(), "sess-blocked");
    const opened = await request(channel, { jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: join(w.root, "proj") } });
    const { sessionId } = opened.message.result as { sessionId: string };
    const line = (kind: string) => `${JSON.stringify({ at: NOW, kind })}\n`;
    await fs.writeFile(join(w.dataDir, "boxes", "sess-blocked", "blocked.jsonl"), line("file") + line("file") + line("command"));
    await request(channel, { jsonrpc: "2.0", id: 2, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text: `look at @${w.root}` }] } });
    await channel.close();
    await withTimeout(w.sessions[index], 10_000, "the session didn't stop");
    const { blocked } = w.context.history!.data;
    expect(blocked.map((one) => [one.kind, one.count])).toEqual([["mention", 1], ["file", 2], ["command", 1]]);
    expect(JSON.stringify(blocked)).not.toContain(w.root);
  });

  it("asks for a fresh plan reading after a plan-share turn and releases deleted threads (L-05)", async () => {
    const w = await world();
    const refreshSoon = vi.fn();
    const grant = w.grant({ mode: "combined", planShare: { window: "session", percent: 50 } });
    w.turns.takeReading(
      "fake",
      {
        source: "t3Code",
        checkedAt: nowIso(NOW),
        windows: [{ id: "five_hour", label: "Session", usedPercent: 10, resetsAt: nowIso(NOW + 3_600_000) }],
      },
      [grant],
      NOW,
    );
    w.context.refreshSoon = refreshSoon;
    const { channel, index, first } = await openHello(w, grant, "sess-plan");
    expect(first.type).toBe("ready");
    const opened = await request(channel, {
      jsonrpc: "2.0",
      id: 1,
      method: "session/new",
      params: { cwd: join(w.root, "proj") },
    });
    const thread = (opened.message.result as { sessionId: string }).sessionId;
    const folder = w.store.state.sharedThreads[thread].folder;
    await request(channel, {
      jsonrpc: "2.0",
      id: 2,
      method: "session/prompt",
      params: { sessionId: thread, prompt: [{ type: "text", text: "hello" }] },
    });
    expect(refreshSoon).toHaveBeenCalledTimes(1);
    expect(w.store.foldersInUse.has(folder)).toBe(true);
    const deleted = await request(channel, {
      jsonrpc: "2.0",
      id: 3,
      method: "session/delete",
      params: { sessionId: thread },
    });
    expect(deleted.message.error).toBeUndefined();
    expect(w.store.state.sharedThreads[thread]).toBeUndefined();
    expect(w.store.foldersInUse.has(folder)).toBe(false);
    await channel.send({ type: "close" });
    await withTimeout(w.sessions[index], 5_000, "plan session didn't stop");
  });

  describe("chats and stopping", () => {
    const yes = { share: true, at: 1 };

    async function chatting(hello: Record<string, unknown>) {
      const w = await world();
      const grant = w.grant();
      const { channel, first } = await openHello(w, grant, "sess-chat", hello);
      expect(first.type).toBe("ready");
      const opened = await request(channel, { jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: join(w.root, "home"), mcpServers: [] } });
      const thread = (opened.message.result as { sessionId: string }).sessionId;
      const say = (id: number, text: string) => ({ jsonrpc: "2.0", id, method: "session/prompt", params: { sessionId: thread, prompt: [{ type: "text", text }] } });
      return { w, grant, channel, thread, say };
    }
    const until = async (what: () => boolean) => {
      for (let i = 0; i < 200 && !what(); i++) await sleep(20);
      expect(what()).toBe(true);
    };
    const textsOf = (frames: LenderFrame[]) => frames.map((frame) => (frame.type === "acpJsonRpc" ? frame.line : "")).join("");

    it("keeps a chat only when their hello said yes, and pictures along with it", async () => {
      const { w, grant, channel, say } = await chatting({ chats: yes });
      const { others } = await request(channel, say(2, "draw pic.png\nlook pic.png\nsee pic.png\nshot\nrun echo hi\nhello"));
      const [chat] = w.chats.list();
      expect(chat).toMatchObject({ who: w.borrower.id, name: "Friend", tool: "Fake Tool", turns: 1, usd: 0.25, running: null });
      const { items } = await w.chats.read(chat.id, null, 0);
      expect(items.map((item) => item.kind)).toEqual(["asked", "step", "step", "step", "step", "said", "ended"]);
      expect(items.flatMap((item) => (item.kind === "step" ? [item.pictures.length] : []))).toEqual([1, 1, 1, 0]);
      expect(items[4]).toMatchObject({ command: "echo hi", output: "ran in ." });
      // Their connector gets the bytes of the one the tool didn't send.
      expect(textsOf(others).split("tokenshare/picture")).toHaveLength(2);
      const told = others.find((frame) => frame.type === "quotaUpdate");
      expect(told).toMatchObject({ quota: { grantId: grant.id }, turn: { usd: 0.25, end: "done", why: null } });
    });

    it("keeps nothing without a yes, or from a version that couldn't ask, whatever another session said", async () => {
      for (const hello of [{}, { chats: { share: false, at: 0 } }, { chats: "yes" }]) {
        const { w, channel, say } = await chatting(hello);
        if (!("chats" in hello) || hello.chats === "yes") await w.chats.hear(w.borrower.id, yes);
        const pending = request(channel, say(2, "draw pic.png\nlook pic.png\nhang"));
        await until(() => w.live.list(w.chats).length === 1);
        expect(w.live.list(w.chats)[0]).toMatchObject({ name: "Friend", chatId: null, now: null });
        w.live.stop(w.live.list()[0].id);
        await pending;
        expect(w.chats.list()).toEqual([]);
        await w.chats.save();
        await expect(fs.readdir(join(w.dataDir, "chats"))).rejects.toThrow();
      }
    });

    it("stops a turn, tells them, and leaves the session open", async () => {
      const { w, channel, say } = await chatting({ chats: yes });
      const pending = request(channel, say(2, "run something\nhang"));
      await until(() => w.live.list().length === 1);
      const [turn] = w.live.list();
      expect(w.live.stop(turn.id)).toBe(true);
      const { message, others } = await pending;
      expect(message.result).toEqual({ stopReason: "cancelled" });
      expect(textsOf(others)).toContain("Your friend stopped this turn");
      expect(w.past()).toMatchObject([{ end: "stopped", why: "stoppedByYou" }]);
      expect(w.live.list()).toEqual([]);
      expect(w.live.stop(turn.id)).toBe(false);
      const { message: next } = await request(channel, say(3, "hello"));
      expect(next.result).toMatchObject({ stopReason: "end_turn" });
      const { items } = await w.chats.read(w.chats.list()[0].id, null, 0);
      expect(items.filter((item) => item.kind === "ended")).toMatchObject([{ why: "stoppedByYou", usd: expect.closeTo(0.4) }, { end: "done" }]);
    });

    it("closes a tool that doesn't listen", async () => {
      const { w, channel, say } = await chatting({});
      await sendAcp(channel, say(2, "deaf"));
      await until(() => w.live.list().length === 1);
      w.live.stop(w.live.list()[0].id);
      const frames: LenderFrame[] = [];
      while (frames.at(-1)?.type !== "error") frames.push(await recv(channel));
      expect(frames.at(-1)).toMatchObject({ message: expect.stringContaining("Your friend stopped this turn") });
      await Promise.all(w.sessions);
      expect(w.past()).toMatchObject([{ end: "stopped", why: "stoppedByYou" }]);
    });

    it("stops keeping a chat in the middle of a turn once they say no", async () => {
      const { w, channel, say } = await chatting({ chats: yes });
      const pending = request(channel, say(2, "run something\nhang"));
      await until(() => w.live.list(w.chats)[0]?.chatId != null);
      await w.chats.hear(w.borrower.id, { share: false, at: 2 });
      expect(w.live.list(w.chats)[0]).toMatchObject({ chatId: null, now: null });
      w.live.stop(w.live.list()[0].id);
      await pending;
      expect(w.chats.list()).toEqual([]);
    });
  });
});
