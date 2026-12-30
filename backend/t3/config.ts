// Adds and removes TokenShare's providers in T3 Code's settings.json without disturbing anything else.
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { applyEdits, modify, parse, type FormattingOptions, type ParseError } from "jsonc-parser";
import { connectorCommand } from "../launcher";
import { sanitizeT3Id, serial, sleep, writeAtomic } from "../util";

const BOM = "\uFEFF";
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 5_000;
const USAGE_SOURCE_SENTINEL = "usageLimitSources";
const NOT_SET_UP = "T3 Code is not set up on this computer";
const READ_ERROR = "T3 Code's settings can't be read";
const INVALID_JSON = "T3 Code's settings.json isn't valid JSON";
const NOT_OBJECT = "T3 Code's settings.json isn't a JSON object";
const EDIT_ROOT_NOT_OBJECT = "T3 Code's settings.json root must be a JSON object";

export interface T3Entry {
  providerId: string;
  displayName: string;
  /** What the connector is started with: a grant or a squad's pool. */
  grantId: string;
}

export interface T3Match {
  missing: string[];
  outdated: string[];
  switchedOff: string[];
  /** Entries of ours for something that isn't borrowed any more. */
  leftover: string[];
  usageConnected: boolean;
  usageSwitchedOff: boolean;
}

type JsonObject = Record<string, unknown>;
type JsonPath = (string | number)[];

interface Doc {
  text: string;
  value: JsonObject;
}

interface ConnectorConfig {
  source: "local";
  commandPath: string;
  commandArgs: string[];
}

interface EnvironmentEntry {
  name: string;
  value: string;
  sensitive: boolean;
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(object: JsonObject, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, key);
}

/** Friends' tools use "ts-" ids and squad pools "squad-" ids. */
function isOurs(id: string): boolean {
  return id.startsWith("ts-") || id.startsWith("squad-");
}

/** Guards leftovers: a user could name their own provider "ts-…", so it must run our connector. */
function runsOurConnector(entry: unknown): boolean {
  const config = isObject(entry) ? entry.config : undefined;
  const path = isObject(config) ? config.commandPath : undefined;
  if (typeof path !== "string") return false;
  const args = isObject(config) && Array.isArray(config.commandArgs) ? config.commandArgs : [];
  // On Windows the entry runs the app's own binary on the connector script.
  if (typeof args[0] === "string" && /[\\/]dist-app[\\/]shim[.]cjs$/i.test(args[0]) && args[1] === "--grant") return true;
  return /(^|[\\/])tokenshare(-shim|-connector)?(\.cmd|\.exe)?$/i.test(path);
}

function assertOurs(id: string): void {
  if (!isOurs(id)) throw new Error("Only TokenShare's providers (ids starting with ts- or squad-) can be changed");
}

/** Resolves T3 Code's home folder from T3CODE_HOME, defaulting to ~/.t3. */
export function resolveT3Home(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.T3CODE_HOME?.trim();
  return configured ? configured : join(homedir(), ".t3");
}

export function t3SettingsPath(t3Home: string): string {
  return join(t3Home, "userdata", "settings.json");
}

/** Returns the default T3 Code v2 settings.json path (~/.t3/userdata/settings.json). */
export function defaultT3SettingsPath(env: NodeJS.ProcessEnv = process.env): string {
  return t3SettingsPath(resolveT3Home(env));
}

/** Whether T3 Code has been opened on this computer. */
export async function isT3SetUp(settingsPath: string): Promise<boolean> {
  try {
    return (await fs.stat(dirname(settingsPath))).isDirectory();
  } catch {
    return false;
  }
}

function quotasUrl(port: number): string {
  return `http://127.0.0.1:${port}/quotas`;
}

function usageSource(url: string) {
  return { kind: "http", label: "TokenShare", url, enabled: true };
}

/** Points TokenShare's own usage source at `url`. One that is there keeps its name and its switch. */
function putUsageSource(initial: Doc, url: string): Doc {
  const doc = ensureMap(initial, "usageLimitSources");
  const existing = (doc.value.usageLimitSources as JsonObject).tokenshare;
  if (isObject(existing) && existing.kind === "http") return setPath(doc, ["usageLimitSources", "tokenshare", "url"], url);
  return setPath(doc, ["usageLimitSources", "tokenshare"], usageSource(url));
}

function connectorConfig(shimCommandPath: string, grantId: string, port: number): ConnectorConfig {
  const { commandPath, args } = connectorCommand(shimCommandPath);
  const commandArgs = [...args, "--grant", grantId];
  if (port !== 4242) commandArgs.push("--daemon-url", `http://127.0.0.1:${port}`);
  return { source: "local", commandPath, commandArgs };
}

function connectorEnvironment(shimCommandPath: string): EnvironmentEntry[] {
  return Object.entries(connectorCommand(shimCommandPath).env).map(([name, value]) => ({ name, value, sensitive: false }));
}

/** Whether T3 Code's entry already sets everything the connector needs. */
function hasEnvironment(entry: JsonObject, wanted: readonly EnvironmentEntry[]): boolean {
  const set = Array.isArray(entry.environment) ? entry.environment : [];
  return wanted.every(({ name, value }) => set.some((one) => isObject(one) && one.name === name && one.value === value));
}

/** The entry's own variables, with the connector's put in. */
function withEnvironment(entry: JsonObject, wanted: readonly EnvironmentEntry[]): unknown[] {
  const names = new Set(wanted.map(({ name }) => name));
  const set = Array.isArray(entry.environment) ? entry.environment : [];
  return [...set.filter((one) => !(isObject(one) && names.has(String(one.name)))), ...wanted];
}

function providerInstance(displayName: string, shimCommandPath: string, grantId: string, port: number) {
  const environment = connectorEnvironment(shimCommandPath);
  return {
    driver: "acpRegistry",
    displayName,
    enabled: true,
    usageAccess: "allowed",
    ...(environment.length > 0 ? { environment } : {}),
    config: connectorConfig(shimCommandPath, grantId, port),
  };
}

function normalizeCommandPath(path: string): string {
  const slashes = path.replace(/\\/g, "/").replace(/\/+/g, "/");
  return process.platform === "win32" ? slashes.toLowerCase() : slashes;
}

function sameCommandPath(a: string, b: string): boolean {
  return normalizeCommandPath(a) === normalizeCommandPath(b);
}

function startsConnector(entry: unknown, shimCommandPath: string, grantId: string, port: number): boolean {
  if (!isObject(entry) || entry.driver !== "acpRegistry") return false;
  if (!isObject(entry.config)) return false;
  const expected = connectorConfig(shimCommandPath, grantId, port);
  return (
    entry.config.source === expected.source &&
    typeof entry.config.commandPath === "string" &&
    sameCommandPath(entry.config.commandPath, expected.commandPath) &&
    isDeepStrictEqual(entry.config.commandArgs, expected.commandArgs) &&
    hasEnvironment(entry, connectorEnvironment(shimCommandPath))
  );
}

function usageSourcesWithUrl(root: JsonObject, url: string): JsonObject[] {
  const sources = root.usageLimitSources;
  if (!isObject(sources)) return [];
  return Object.values(sources).filter((source): source is JsonObject => isObject(source) && source.url === url);
}

function hasUsageSource(root: JsonObject, url: string): boolean {
  return usageSourcesWithUrl(root, url).length > 0;
}

function parseSettingsBody(body: string, invalidMessage: string, rootMessage: string): JsonObject {
  if (body.trim() === "") return {};
  const errors: ParseError[] = [];
  const value = parse(body, errors, { allowTrailingComma: true });
  if (errors.length > 0) throw new Error(invalidMessage);
  if (!isObject(value)) throw new Error(rootMessage);
  return value;
}

function formattingFor(text: string): FormattingOptions {
  const indent = /\n([ \t]+)\S/.exec(text)?.[1];
  const insertSpaces = indent ? indent.startsWith(" ") : true;
  return {
    insertSpaces,
    tabSize: insertSpaces ? Math.min(indent?.length ?? 2, 8) : 2,
    eol: text.includes("\r\n") ? "\r\n" : "\n",
  };
}

function setPath(doc: Doc, path: JsonPath, value: unknown): Doc {
  const edits = modify(doc.text, path, value, { formattingOptions: formattingFor(doc.text) });
  const text = applyEdits(doc.text, edits);
  const errors: ParseError[] = [];
  const parsed = parse(text, errors, { allowTrailingComma: true });
  if (errors.length > 0 || !isObject(parsed)) throw new Error(INVALID_JSON);
  return { text, value: parsed };
}

function ensureMap(doc: Doc, key: string): Doc {
  const current = doc.value[key];
  if (isObject(current)) return doc;
  // A null map slot is effectively missing, not a corrupt file.
  if (current === undefined || current === null) return setPath(doc, [key], {});
  throw new Error(`${key} must be a JSON object`);
}

async function readOptional(path: string, readErrorMessage: string): Promise<string | null> {
  try {
    return await fs.readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(readErrorMessage, { cause: error });
  }
}

async function acquireLock(lockPath: string): Promise<() => Promise<void>> {
  const deadline = Date.now() + LOCK_WAIT_MS;
  const token = `${process.pid}-${Math.random().toString(36).slice(2)}-${Date.now()}`;
  for (let attempt = 0; ; attempt++) {
    try {
      const handle = await fs.open(lockPath, "wx", 0o600);
      try {
        await handle.writeFile(`${token}\n`);
      } catch (error) {
        await handle.close().catch(() => {});
        await fs.rm(lockPath, { force: true }).catch(() => {});
        throw error;
      }
      await handle.close();
      return async () => {
        try {
          const held = await fs.readFile(lockPath, "utf8");
          if (held.trim() === token) await fs.rm(lockPath, { force: true }).catch(() => {});
        } catch {
          // Already removed.
        }
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // On Windows, opening a lockfile as another process deletes or holds it can report EPERM/EACCES.
      if (code !== "EEXIST" && code !== "EPERM" && code !== "EACCES") {
        throw new Error("Couldn't lock T3 Code's settings.json", { cause: error });
      }
      if (code === "EEXIST") {
        try {
          const info = await fs.stat(lockPath);
          if (Date.now() - info.mtimeMs > LOCK_STALE_MS) {
            const removed = await fs.rm(lockPath, { force: true }).then(() => true, () => false);
            if (removed && Date.now() < deadline) continue;
          }
        } catch (statError) {
          if ((statError as NodeJS.ErrnoException).code === "ENOENT" && Date.now() < deadline) continue;
        }
      }
      if (Date.now() >= deadline) {
        throw new Error(
          code === "EEXIST"
            ? "T3 Code's settings.json is being edited by another program; try again"
            : "Couldn't lock T3 Code's settings.json",
          { cause: error },
        );
      }
      await sleep(Math.min(20 + attempt * 10, 150));
    }
  }
}

const editQueue = serial();

async function editT3<T>(settingsPath: string, change: (doc: Doc) => { doc: Doc; value: T }): Promise<T> {
  return editQueue(async () => {
    const parent = dirname(settingsPath);
    const hasParent = await fs.stat(parent).then((info) => info.isDirectory(), () => false);
    // Creating the folder would report success with no T3 Code there to read it.
    if (!hasParent) throw new Error(NOT_SET_UP);

    const release = await acquireLock(`${settingsPath}.tokenshare.lock`);
    try {
      const raw = await readOptional(settingsPath, "Couldn't read T3 Code's settings.json");
      const hadBom = raw?.startsWith(BOM) ?? false;
      const body = raw === null ? "" : hadBom ? raw.slice(1) : raw;
      const before =
        raw === null
          ? {}
          : parseSettingsBody(body, INVALID_JSON, EDIT_ROOT_NOT_OBJECT);
      const text = body.trim() === "" ? "{}" : body;
      const doc: Doc = { text, value: before };
      const { doc: next, value } = change(doc);
      if (isDeepStrictEqual(before, next.value)) return value;

      if (raw !== null) {
        const backupPath = `${settingsPath}.tokenshare.bak`;
        const exists = await fs.access(backupPath).then(() => true, () => false);
        // Keep the first pre-TokenShare backup so later edits can't clobber it.
        if (!exists) {
          await writeAtomic(backupPath, raw).catch((error) => {
            throw new Error("Couldn't back up T3 Code's settings.json", { cause: error });
          });
        }
      }
      const output = (hadBom ? BOM : "") + next.text;
      await writeAtomic(settingsPath, output).catch((error) => {
        throw new Error("Couldn't save T3 Code's settings.json", { cause: error });
      });
      return value;
    } finally {
      await release();
    }
  });
}

/** Entries that start our connector for something not in `wanted`. */
function leftovers(instances: unknown, wanted: ReadonlySet<string>): string[] {
  if (!isObject(instances)) return [];
  return Object.keys(instances).filter((id) => isOurs(id) && !wanted.has(id) && runsOurConnector(instances[id]));
}

/** Compares T3 Code's settings with what TokenShare needs there. Changes nothing. */
export async function inspectT3(
  settingsPath: string,
  entries: readonly T3Entry[],
  shimCommandPath: string,
  port: number,
): Promise<T3Match> {
  const raw = await readOptional(settingsPath, READ_ERROR);
  let root: JsonObject = {};
  if (raw !== null) {
    const body = raw.startsWith(BOM) ? raw.slice(1) : raw;
    root = parseSettingsBody(body, INVALID_JSON, NOT_OBJECT);
  }
  const url = quotasUrl(port);
  const sources = usageSourcesWithUrl(root, url);
  const found: T3Match = {
    missing: [],
    outdated: [],
    switchedOff: [],
    leftover: leftovers(root.providerInstances, new Set(entries.map((entry) => sanitizeT3Id(entry.providerId)))),
    usageConnected: sources.some((source) => source.enabled !== false),
    usageSwitchedOff: sources.some((source) => source.enabled === false),
  };
  const instances = isObject(root.providerInstances) ? root.providerInstances : {};
  for (const entry of entries) {
    const id = sanitizeT3Id(entry.providerId);
    if (!hasOwn(instances, id)) {
      found.missing.push(id);
      continue;
    }
    const at = instances[id];
    if (!startsConnector(at, shimCommandPath, entry.grantId, port)) found.outdated.push(id);
    if (isObject(at) && at.enabled === false) found.switchedOff.push(id);
  }
  return found;
}

/** Adds or corrects TokenShare's own entries, in one edit with one backup. Names and switches the user changed stay. */
export async function repairT3(
  settingsPath: string,
  entries: readonly T3Entry[],
  shimCommandPath: string,
  port: number,
  {
    existingOnly = false,
    keepOthers = false,
  }: {
    /** Correct what is there, without adding or removing anything. */
    existingOnly?: boolean;
    /** `entries` isn't all of them, so the rest aren't leftovers. */
    keepOthers?: boolean;
  } = {},
): Promise<string[]> {
  const ids = entries.map((entry) => {
    const id = sanitizeT3Id(entry.providerId);
    assertOurs(id);
    return id;
  });
  const wanted = new Set(ids);
  return editT3(settingsPath, (initial) => {
    let doc = initial;
    const changed: string[] = [];
    if (entries.length > 0 && !existingOnly) doc = ensureMap(doc, "providerInstances");
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index];
      const id = ids[index];
      const instances = (doc.value.providerInstances ?? {}) as JsonObject;
      const existing = isObject(instances) && hasOwn(instances, id) ? instances[id] : undefined;
      if (existingOnly && existing === undefined) continue;
      if (existing !== undefined && startsConnector(existing, shimCommandPath, entry.grantId, port)) {
        continue;
      }
      const expectedConfig = connectorConfig(shimCommandPath, entry.grantId, port);
      if (isObject(existing)) {
        if (existing.driver !== "acpRegistry") {
          doc = setPath(doc, ["providerInstances", id, "driver"], "acpRegistry");
        }
        const environment = connectorEnvironment(shimCommandPath);
        if (!hasEnvironment(existing, environment)) {
          doc = setPath(doc, ["providerInstances", id, "environment"], withEnvironment(existing, environment));
        }
        if (isObject(existing.config)) {
          const config = existing.config;
          if (config.source !== expectedConfig.source) {
            doc = setPath(doc, ["providerInstances", id, "config", "source"], expectedConfig.source);
          }
          if (typeof config.commandPath !== "string" || !sameCommandPath(config.commandPath, expectedConfig.commandPath)) {
            doc = setPath(doc, ["providerInstances", id, "config", "commandPath"], expectedConfig.commandPath);
          }
          if (!isDeepStrictEqual(config.commandArgs, expectedConfig.commandArgs)) {
            doc = setPath(doc, ["providerInstances", id, "config", "commandArgs"], expectedConfig.commandArgs);
          }
        } else {
          doc = setPath(doc, ["providerInstances", id, "config"], expectedConfig);
        }
      } else {
        doc = setPath(
          doc,
          ["providerInstances", id],
          providerInstance(entry.displayName, shimCommandPath, entry.grantId, port),
        );
      }
      changed.push(id);
    }

    // Revoked or expired grants drop out of `entries`; remove only TokenShare's leftover providers.
    if (!existingOnly && !keepOthers) {
      for (const key of leftovers(doc.value.providerInstances, wanted)) {
        doc = setPath(doc, ["providerInstances", key], undefined);
        changed.push(key);
      }
    }

    const url = quotasUrl(port);
    const sources = doc.value.usageLimitSources;
    if (existingOnly) {
      if (isObject(sources) && hasOwn(sources, "tokenshare") && !hasUsageSource(doc.value, url)) {
        doc = putUsageSource(doc, url);
        changed.push(USAGE_SOURCE_SENTINEL);
      }
    } else if (entries.length > 0) {
      if (!hasUsageSource(doc.value, url)) {
        doc = putUsageSource(doc, url);
        changed.push(USAGE_SOURCE_SENTINEL);
      }
    } else if (isObject(sources) && hasOwn(sources, "tokenshare")) {
      doc = setPath(doc, ["usageLimitSources", "tokenshare"], undefined);
      changed.push(USAGE_SOURCE_SENTINEL);
    }
    return { doc, value: changed };
  });
}

/** Adds TokenShare to T3 Code's usage providers, unless one already reads this address. */
export async function upsertT3UsageSource(settingsPath: string, url: string): Promise<void> {
  await editT3(settingsPath, (initial) => {
    if (hasUsageSource(initial.value, url)) return { doc: initial, value: undefined };
    return { doc: putUsageSource(initial, url), value: undefined };
  });
}

/** Upserts a TokenShare Local ACP provider into T3 Code's settings.json. */
export async function upsertT3AcpProvider(
  settingsPath: string,
  providerInstanceId: string,
  displayName: string,
  shimCommandPath: string,
  grantId: string,
  daemonPort: number,
): Promise<void> {
  const safeId = sanitizeT3Id(providerInstanceId);
  assertOurs(safeId);
  await editT3(settingsPath, (initial) => {
    let doc = ensureMap(initial, "providerInstances");
    doc = setPath(
      doc,
      ["providerInstances", safeId],
      providerInstance(displayName, shimCommandPath, grantId, daemonPort),
    );
    return { doc, value: undefined };
  });
}

/** Removes a TokenShare provider instance from T3 Code's settings.json. */
export async function removeT3AcpProvider(settingsPath: string, providerInstanceId: string): Promise<boolean> {
  const safeId = sanitizeT3Id(providerInstanceId);
  if (!isOurs(safeId)) return false;
  const exists = await fs.access(settingsPath).then(() => true, () => false);
  if (!exists) return false;
  return editT3(settingsPath, (initial) => {
    const instances = initial.value.providerInstances;
    if (!isObject(instances) || !hasOwn(instances, safeId)) return { doc: initial, value: false };
    const doc = setPath(initial, ["providerInstances", safeId], undefined);
    return { doc, value: true };
  });
}
