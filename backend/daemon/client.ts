// The `tokenshare` command's side: what answers on the port, and asking the running app to do things.
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { peerIdOf } from "../net/iroh";
import { http, parse } from "./ask";

export { askApp } from "./ask";

/** What answers on TokenShare's port. */
export type OnPort =
  | { kind: "tokenshare"; version: string | null; nodeId: string }
  | { kind: "somethingElse" }
  | { kind: "nothing" };

const health = z.object({ nodeId: z.string().max(128), version: z.string().max(64).nullish() });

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
