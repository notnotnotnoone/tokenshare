// The connector and the `tokenshare` command, as small scripts that run the app's own binary as Node.
import { promises as fs, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Launcher } from "./host";
import { writeAtomic } from "./util";

export interface LauncherPaths {
  connector: string;
  cli: string;
}

function checkText(label: string, value: string): void {
  if (value.includes("\0") || value.includes("\n") || value.includes("\r")) {
    throw new Error(`${label} can't contain line breaks or null characters.`);
  }
}

function checkEnv(env: Record<string, string>): void {
  for (const [key, value] of Object.entries(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`Invalid environment variable name: ${key}`);
    checkText(key, value);
  }
}

/** `%` is expanded even inside quotes in a batch file, so double it for a literal percent sign. */
const batchValue = (value: string) => value.replace(/%/g, "%%");

function batchScript(launcher: Launcher, script: string): string {
  checkEnv(launcher.env);
  checkText("nodeExec", launcher.nodeExec);
  checkText("script", script);
  const values: [string, string][] = [["nodeExec", launcher.nodeExec], ["script", script], ...Object.entries(launcher.env)];
  for (const [label, value] of values) {
    if (value.includes('"')) throw new Error(`${label} can't contain a double quote.`);
  }
  const env = Object.entries(launcher.env).map(([key, value]) => `set "${key}=${batchValue(value)}"`);
  // cmd.exe reads this file in the computer's own code page, which garbles a name like "José".
  const ascii = values.every(([, value]) => /^[\x00-\x7f]*$/.test(value));
  return [
    "@echo off",
    "setlocal",
    ...(ascii ? [] : ["chcp 65001 >nul"]),
    ...env,
    `"${batchValue(launcher.nodeExec)}" "${batchValue(script)}" %*`,
    "exit /b %ERRORLEVEL%",
    "",
  ].join("\r\n");
}

export interface ConnectorCommand {
  commandPath: string;
  args: string[];
  env: Record<string, string>;
}

/**
 * What the connector at `path` runs. T3 Code starts programs without a shell and refuses `.cmd`
 * files, so a Windows wrapper is read back into the program, script and environment inside it.
 * Anything else is run as it is.
 */
export function connectorCommand(path: string): ConnectorCommand {
  const asIs = { commandPath: path, args: [], env: {} };
  if (!/[.]cmd$/i.test(path)) return asIs;
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return asIs;
  }
  const literal = (value: string) => value.replace(/%%/g, "%");
  const run = /^"([^"]+)" "([^"]+)" %[*]/m.exec(text);
  if (!run) return asIs;
  const env: Record<string, string> = {};
  for (const [, key, value] of text.matchAll(/^set "([A-Za-z0-9_]+)=([^"]*)"/gm)) env[key] = literal(value);
  return { commandPath: literal(run[1]), args: [literal(run[2])], env };
}

function shQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function shScript(launcher: Launcher, script: string): string {
  checkEnv(launcher.env);
  checkText("nodeExec", launcher.nodeExec);
  checkText("script", script);
  const lines = ["#!/bin/sh"];
  for (const [key, value] of Object.entries(launcher.env)) lines.push(`export ${key}=${shQuote(value)}`);
  lines.push(`exec ${shQuote(launcher.nodeExec)} ${shQuote(script)} "$@"`);
  return `${lines.join("\n")}\n`;
}

/**
 * Writes `<dataDir>/bin/tokenshare-connector` and `<dataDir>/bin/tokenshare`
 * (`.cmd` on Windows) and returns their paths.
 */
export async function writeLaunchers(
  dataDir: string,
  launcher: Launcher,
  platform: NodeJS.Platform = process.platform,
): Promise<LauncherPaths> {
  const windows = platform === "win32";
  const suffix = windows ? ".cmd" : "";
  const binDir = join(dataDir, "bin");
  await fs.mkdir(binDir, { recursive: true, mode: 0o700 });
  const connector = join(binDir, `tokenshare-connector${suffix}`);
  const cli = join(binDir, `tokenshare${suffix}`);
  const render = (script: string) => (windows ? batchScript(launcher, script) : shScript(launcher, script));
  await writeAtomic(connector, render(launcher.shimScript), windows ? 0o600 : 0o755);
  await writeAtomic(cli, render(launcher.cliScript), windows ? 0o600 : 0o755);
  if (!windows) {
    await fs.chmod(connector, 0o755);
    await fs.chmod(cli, 0o755);
  }
  return { connector, cli };
}
