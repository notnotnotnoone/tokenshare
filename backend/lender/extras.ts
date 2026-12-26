// The lender's own skills and connectors that a friend's Claude may use, chosen per friend or per
// group. Skills are copied into the session's own folder, so the originals stay out of reach.
import { existsSync, promises as fs } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { Extra } from "../../src/types";
import type { Grant, PersistedState } from "../types";

/** Connectors that hold nothing personal, and the tools of theirs that spend and publish nothing. */
const CONNECTORS = [
  {
    id: "connector:21st",
    name: "21st.dev",
    description: "Search and copy UI components, and check UI code. Uses your account's allowance.",
    host: "21st.dev",
    allow: ["find", "show", "check"],
    deny: ["create", "more"],
  },
];

/** Well-known design and coding skills, on until the lender chooses for themselves. */
const RECOMMENDED = new Set([
  "skill:apple-design", "skill:copy-design", "skill:diagnose", "skill:emil-design-eng", "skill:find-animation-opportunities",
  "skill:impeccable", "skill:mermaid", "skill:ui-research", "skill:unslop", "connector:21st",
]);

interface Found extends Extra {
  /** Folders that each hold a SKILL.md. */
  folders: string[];
  /** The name its commands start with. */
  prefix: string;
  server?: { key: string; config: Json; allow: string[]; deny: string[] };
}

type Json = Record<string, unknown>;
const objectOf = (value: unknown): Json => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : {});
const readJson = async (path: string): Promise<Json> => {
  try {
    return objectOf(JSON.parse(await fs.readFile(path, "utf8")));
  } catch {
    return {};
  }
};

/** Folder names become part of commands and paths, so only plain ones are offered. */
const PLAIN = /^[A-Za-z0-9][\w.-]{0,63}$/;

async function skillFolders(dir: string): Promise<string[]> {
  const names = await fs.readdir(dir).catch(() => [] as string[]);
  return names.filter((name) => PLAIN.test(name) && existsSync(join(dir, name, "SKILL.md"))).map((name) => join(dir, name));
}

/** The first sentence of what a skill says it is for. */
async function describe(folder: string): Promise<string> {
  const text = await fs.readFile(join(folder, "SKILL.md"), "utf8").catch(() => "");
  const head = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? "";
  const found = /^description:[ \t]*(?:[>|][+-]?[ \t]*)?(.*(?:\r?\n[ \t]+.*)*)/m.exec(head)?.[1] ?? "";
  const line = found.replace(/\s+/g, " ").trim().replace(/^(["'])(.*)\1$/, "$2");
  const sentence = /^.*?[.!?](?=\s|$)/.exec(line)?.[0] ?? line;
  return sentence.length > 160 ? `${sentence.slice(0, 157).trimEnd()}...` : sentence;
}

async function find(env: NodeJS.ProcessEnv): Promise<Found[]> {
  const home = env.USERPROFILE || env.HOME || homedir();
  const claude = env.CLAUDE_CONFIG_DIR || join(home, ".claude");
  const found: Found[] = [];
  for (const folder of await skillFolders(join(claude, "skills"))) {
    const name = basename(folder);
    found.push({ id: `skill:${name}`, name, kind: "skill", description: await describe(folder), recommended: false, folders: [folder], prefix: "skills" });
  }
  const enabled = objectOf((await readJson(join(claude, "settings.json"))).enabledPlugins);
  const installed = objectOf((await readJson(join(claude, "plugins", "installed_plugins.json"))).plugins);
  for (const [id, copies] of Object.entries(installed)) {
    const name = id.split("@")[0];
    const at = objectOf(Array.isArray(copies) ? copies[0] : null).installPath;
    if (enabled[id] !== true || !PLAIN.test(name) || name === "skills" || typeof at !== "string") continue;
    const folders = await skillFolders(join(at, "skills"));
    if (!folders.length) continue;
    const description = folders.length === 1 ? await describe(folders[0]) : `${folders.length} skills from this plugin.`;
    found.push({ id: `plugin:${id}`, name, kind: "skill", description, recommended: false, folders, prefix: name });
  }
  const servers = objectOf((await readJson(join(env.CLAUDE_CONFIG_DIR || home, ".claude.json"))).mcpServers);
  for (const { id, name, description, host, allow, deny } of CONNECTORS) {
    // Its own key matters: Claude Code finds the saved sign-in by it.
    const entry = Object.entries(servers).find(([, config]) => {
      const { url } = objectOf(config);
      return typeof url === "string" && URL.canParse(url) && new URL(url).hostname === host && new URL(url).protocol === "https:";
    });
    if (!entry || !PLAIN.test(entry[0])) continue;
    const server = { key: entry[0], config: objectOf(entry[1]), allow, deny };
    found.push({ id, name, kind: "connector", description, recommended: false, folders: [], prefix: "", server });
  }
  for (const one of found) one.recommended = RECOMMENDED.has(one.id);
  return found;
}

/** What this computer has to offer, for the window. */
export async function listExtras(env: NodeJS.ProcessEnv): Promise<Extra[]> {
  return (await find(env)).map(({ id, name, kind, description, recommended }) => ({ id, name, kind, description, recommended }));
}

export const groupKey = (squadId: string) => `everyone:${squadId}`;

/**
 * What was chosen for whoever uses a grant: for them, else for the group it was sent in. Null means
 * the recommended ones. The keys are the ones the window knows people by. Someone who came by code
 * is known by the name the lender gave them, never by one their computer sent.
 */
export function chosenExtras(state: PersistedState, grant: Grant | undefined, peerId: string): string[] | null {
  if (!grant) return [];
  const { extras } = state;
  if (!grant.direct) return extras[`code:${grant.borrowerName.trim().toLowerCase()}`] ?? null;
  return extras[peerId] ?? extras[groupKey(grant.direct.squadId)] ?? null;
}

export interface SessionExtras {
  names: string[];
  /** Folders the guard lets through, each one a plugin for Claude Code to load. */
  plugins: string[];
  servers: Record<string, Json>;
  allow: string[];
  deny: string[];
  commands: string[];
}

export const NO_EXTRAS: SessionExtras = { names: [], plugins: [], servers: {}, allow: [], deny: [], commands: [] };

/** Puts the chosen skills in the session's folder. Null picks the recommended ones. */
export async function prepareExtras(env: NodeJS.ProcessEnv, chosen: string[] | null, box: string): Promise<SessionExtras> {
  if (chosen?.length === 0) return NO_EXTRAS;
  const using = (await find(env)).filter((one) => (chosen ? chosen.includes(one.id) : one.recommended));
  const ready: SessionExtras = { names: using.map(({ name }) => name), plugins: [], servers: {}, allow: [], deny: [], commands: [] };
  for (const { folders, prefix, server } of using) {
    if (server) {
      ready.servers[server.key] = server.config;
      ready.allow.push(...server.allow.map((tool) => `mcp__${server.key}__${tool}`));
      ready.deny.push(...server.deny.map((tool) => `mcp__${server.key}__${tool}`));
    }
    if (!folders.length) continue;
    const plugin = join(box, "plugins", prefix);
    if (!ready.plugins.includes(plugin)) {
      await fs.mkdir(join(plugin, ".claude-plugin"), { recursive: true });
      await fs.writeFile(join(plugin, ".claude-plugin", "plugin.json"), JSON.stringify({ name: prefix, version: "1.0.0" }));
      ready.plugins.push(plugin);
    }
    for (const folder of folders) {
      await fs.cp(folder, join(plugin, "skills", basename(folder)), { recursive: true, dereference: true });
      ready.commands.push(basename(folder), `${prefix}:${basename(folder)}`);
    }
  }
  return ready;
}
