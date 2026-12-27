// Asking the running app something over its own port. The connector uses this too, so it can't load the network.
import { request } from "node:http";
import { z } from "zod";
import { KEY_HEADER, readLocalKey } from "./key";

const MAX_ANSWER = 4_000_000;
const WAIT_MS: Record<string, number> = { testTool: 120_000, installClaudeAddon: 930_000 };

const answer = z.object({ ok: z.unknown().optional(), error: z.string().max(4000).optional() });

export function http(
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

export const parse = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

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
