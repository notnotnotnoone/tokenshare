// Setup checks, downloads, tool tests and the background/autostart switches.
import { setBackground } from "../daemon/local";
import { VERSION } from "../doctor/version";
import {
  defaultT3SettingsPath,
  isT3SetUp,
} from "../t3/config";
import {
  checkTool,
  installClaudeHelper as installHelper,
  isOnThisComputer,
  needsHelper,
  type ToolOptions,
} from "../tools";
import type { Setup } from "../../src/types";
import type { ToolCheck } from "../types";
import { told, type Runtime } from "./context";
import type { argsFor } from "./schemas";

type Args<K extends Parameters<typeof argsFor>[0]> = ReturnType<typeof argsFor<K>>;

export function toolOptions(runtime: Runtime): ToolOptions {
  const env = runtime.env;
  return {
    dataDir: runtime.dataDir,
    env,
    home: env.HOME ?? env.USERPROFILE,
    log: runtime.log,
    now: runtime.now,
  };
}

function autostartState(runtime: Runtime): boolean | null {
  if (!runtime.host.autostart) return null;
  try {
    return runtime.host.autostart.get();
  } catch (error) {
    // A settings read can fail on locked-down machines; the UI hides the switch then.
    runtime.log.warn("Couldn't tell whether TokenShare starts with the computer", error);
    return null;
  }
}

export async function getSetup(runtime: Runtime): Promise<Setup> {
  const options = toolOptions(runtime);
  const { state } = runtime.store;
  const tools = state.localProviders.map((provider) => ({
    id: provider.id,
    found: isOnThisComputer(provider, options),
    needsDownload: needsHelper(provider, options),
    check: (state.toolChecks[provider.id] ?? null) as ToolCheck | null,
  }));
  let t3Installed = false;
  try {
    t3Installed = await isT3SetUp(defaultT3SettingsPath(runtime.env));
  } catch (error) {
    runtime.log.warn("Couldn't check whether T3 Code is set up", error);
  }
  return {
    version: VERSION,
    tools,
    t3Installed,
    keepRunning: state.keepRunning,
    startWithComputer: autostartState(runtime),
  };
}

export async function installClaudeHelper(runtime: Runtime): Promise<void> {
  try {
    await installHelper(toolOptions(runtime));
  } catch (error) {
    throw new Error(told(error));
  }
}

export async function testTool(
  runtime: Runtime,
  args: Args<"test_tool">,
): Promise<ToolCheck> {
  return runToolTest(runtime, args.providerId);
}

/** Also used by `POST /local`, where the argument is called `id`. */
export async function runToolTest(runtime: Runtime, providerId: string): Promise<ToolCheck> {
  const provider = runtime.store.state.localProviders.find((p) => p.id === providerId);
  if (!provider) throw new Error(`There's no tool called ${providerId}.`);
  const check = await checkTool(provider, toolOptions(runtime));
  await runtime.store.update((state) => {
    state.toolChecks[provider.id] = check;
  });
  return check;
}

export async function applyBackground(
  runtime: Runtime,
  keepRunning: boolean | undefined,
  startWithComputer: boolean | undefined,
): Promise<void> {
  try {
    await setBackground(runtime.store, runtime.host.autostart, keepRunning, startWithComputer);
  } catch (error) {
    throw new Error(told(error));
  }
}

export async function setBackgroundCommand(
  runtime: Runtime,
  args: Args<"set_background">,
): Promise<void> {
  // Where the app can't start itself with the computer, the switch is left alone.
  const start = runtime.host.autostart ? args.startWithComputer : undefined;
  await applyBackground(runtime, args.keepRunning, start);
}
