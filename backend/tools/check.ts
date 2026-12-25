// Tests a tool by starting it and opening an empty ACP session.
import { toolCheck as toolCheckSchema, type LocalProvider, type ToolCheck } from "../types";
import { findTool } from "./locate";
import { checkLaunch } from "./session";
import type { ToolOptions } from "./types";

export async function checkTool(provider: LocalProvider, options: ToolOptions): Promise<ToolCheck> {
  const launch = findTool(provider, options);
  if (!launch) {
    const now = options.now ?? Date.now;
    return toolCheckSchema.parse({ status: "missing", detail: null, checkedAt: new Date(now()).toISOString() });
  }
  return checkLaunch(launch, options);
}
