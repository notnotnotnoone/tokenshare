// The `tokenshare` command's side: what answers on the port, and asking the running app to do things.
import { promises as fs } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { z } from "zod";
import { peerIdOf } from "../net/iroh";
import { KEY_HEADER, readLocalKey } from "./key";

/** What answers on TokenShare's port. */
export type OnPort =
  | { kind: "tokenshare"; version: string | null; nodeId: string }
  | { kind: "somethingElse" }
  | { kind: "nothing" };

const MAX_ANSWER = 4_000_000;
const WAIT_MS: Record<string, number> = { testTool: 120_000, installClaudeAddon: 930_000 };

const health = z.object({ nodeId: z.string().max(128), version: z.string().max(64).nullish() });
const answer = z.object({ ok: z.unknown().optional(), error: z.string().max(4000).optional() });

function http(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string>,
  body: string,
  timeoutMs: number,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const asked = request(
      { host: "127.0.0.1", port, method, path, headers, agent: false, signal: AbortSignal.timeout(timeoutMs) },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          // Something else on the port could send without end.
          if ((size += chunk.length) > MAX_ANSWER) response.destroy(new Error("The answer was too long."));
          else chunks.push(chunk);
        });
        response.on("error", reject);
        response.on("end", () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    asked.on("error", reject);
    asked.end(body);
  });
}

const parse = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** The network id saved in `dataDir`, or null when this folder has never run TokenShare. */
export async function localNodeId(dataDir: string): Promise<string | null> {
  try {
    const key = await fs.readFile(join(dataDir, "identity.key"));
    return key.length === 32 ? peerIdOf(key) : null;
  } catch {
    return null;
  }
}

/**
 * What answers on TokenShare's port. Given the id saved in this folder, another TokenShare
 * (someone's real app or another test folder) doesn't count as ours.
 */
export async function whoAnswers(
  port: number,
  timeoutMs = 3000,
  expectedNodeId?: string | null,
): Promise<OnPort> {
  try {
    const { status, body } = await http(port, "GET", "/health", {}, "", timeoutMs);
    const said = health.safeParse(parse(body));
    if (status !== 200 || !said.success) return { kind: "somethingElse" };
    if (expectedNodeId != null && said.data.nodeId !== expectedNodeId) return { kind: "somethingElse" };
    return { kind: "tokenshare", version: said.data.version ?? null, nodeId: said.data.nodeId };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ECONNREFUSED" ? { kind: "nothing" } : { kind: "somethingElse" };
  }
}

/** Asks the running app to do something. */
export async function askApp(
  dataDir: string,
  port: number,
  command: string,
  args: Record<string, unknown> = {},
  timeoutMs = WAIT_MS[command] ?? 60_000,
): Promise<unknown> {
  const key = await readLocalKey(dataDir);
  if (!key) throw new Error("TokenShare hasn't made its local key yet. Quit it, open it again, then try again.");
  const headers = { [KEY_HEADER]: key, "content-type": "application/json" };
  const sent = JSON.stringify({ ...args, do: command });
  const { status, body } = await http(port, "POST", "/local", headers, sent, timeoutMs).catch((error: unknown) => {
    throw new Error("TokenShare stopped answering", { cause: error });
  });
  if (status === 404) throw new Error("The TokenShare that is open is an older version. Quit it and open the new one.");
  const said = answer.safeParse(parse(body));
  if (status === 200) {
    if (!said.success || said.data.ok === undefined) throw new Error("TokenShare's answer couldn't be read.");
    return said.data.ok;
  }
  throw new Error((said.success && said.data.error) || "TokenShare refused without saying why.");
}
