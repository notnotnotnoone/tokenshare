// Routes the window's commands to the code that does each one.
import { removeBorrowedGrant } from "../app/borrowed";
import { createGrant, getGrantTicket, previewCode, redeemCode, revokeGrant } from "../app/codes";
import { listExtras } from "../lender/extras";
import { answerOffer, shareWith } from "../app/direct";
import { createSquad, getSquadCode, leaveSquad } from "../app/squads";
import type { Runtime } from "./context";
import { dashboardSnapshot } from "./dashboard";
import { getAgentPrompt, getChecks } from "./doctor";
import { syncAllPeers } from "./local";
import { argsFor } from "./schemas";
import {
  acknowledgeStateRecovery,
  addLocalProvider,
  removeLocalProvider,
  setExtras,
  setLendingEnabled,
  setProfile,
} from "./settings";
import { getSetup, installClaudeHelper, setBackgroundCommand, testTool } from "./setup";

export { runLocalCommand } from "./local";

const MAX_BLOCKED = 500;

export async function runCommand(
  runtime: Runtime,
  command: string,
  rawArgs: Record<string, unknown> = {},
): Promise<unknown> {
  switch (command) {
    case "get_dashboard":
      argsFor("get_dashboard", rawArgs);
      return dashboardSnapshot(runtime);
    case "set_profile":
      return setProfile(runtime, argsFor("set_profile", rawArgs));
    case "set_lending_enabled":
      return setLendingEnabled(runtime, argsFor("set_lending_enabled", rawArgs));
    case "add_local_provider":
      return addLocalProvider(runtime, argsFor("add_local_provider", rawArgs));
    case "remove_local_provider":
      return removeLocalProvider(runtime, argsFor("remove_local_provider", rawArgs));
    case "create_grant": {
      const { input } = argsFor("create_grant", rawArgs);
      return createGrant(runtime, input);
    }
    case "get_grant_ticket":
      return getGrantTicket(runtime, argsFor("get_grant_ticket", rawArgs).grantId);
    case "revoke_grant":
      return revokeGrant(runtime, argsFor("revoke_grant", rawArgs).grantId);
    case "redeem_code": {
      const { code, autoConfigureT3 } = argsFor("redeem_code", rawArgs);
      return redeemCode(runtime, code, autoConfigureT3);
    }
    case "preview_code":
      return previewCode(runtime, argsFor("preview_code", rawArgs).code);
    case "create_squad":
      return createSquad(runtime, argsFor("create_squad", rawArgs).name);
    case "get_squad_code":
      return getSquadCode(runtime, argsFor("get_squad_code", rawArgs).squadId);
    case "share_with":
      return shareWith(runtime, argsFor("share_with", rawArgs).input);
    case "answer_offer": {
      const { offerId, accept } = argsFor("answer_offer", rawArgs);
      return answerOffer(runtime, offerId, accept);
    }
    case "leave_squad":
      return leaveSquad(runtime, argsFor("leave_squad", rawArgs).squadId);
    case "remove_borrowed_grant":
      return removeBorrowedGrant(runtime, argsFor("remove_borrowed_grant", rawArgs).grantId);
    case "sync_all_peers":
      argsFor("sync_all_peers", rawArgs);
      return syncAllPeers(runtime);
    case "get_setup":
      argsFor("get_setup", rawArgs);
      return getSetup(runtime);
    case "install_claude_helper":
      argsFor("install_claude_helper", rawArgs);
      return installClaudeHelper(runtime);
    case "test_tool":
      return testTool(runtime, argsFor("test_tool", rawArgs));
    case "get_checks":
      return getChecks(runtime, argsFor("get_checks", rawArgs));
    case "get_agent_prompt":
      return getAgentPrompt(runtime, argsFor("get_agent_prompt", rawArgs));
    case "set_background":
      return setBackgroundCommand(runtime, argsFor("set_background", rawArgs));
    case "check_update":
      argsFor("check_update", rawArgs);
      return (await runtime.host.updates?.check()) ?? null;
    case "install_update":
      argsFor("install_update", rawArgs);
      if (!runtime.host.updates) throw new Error("This copy of TokenShare can't update itself.");
      return runtime.host.updates.install();
    case "acknowledge_state_recovery":
      argsFor("acknowledge_state_recovery", rawArgs);
      return acknowledgeStateRecovery(runtime);
    case "get_turns":
      return runtime.history.data.listTurns(argsFor("get_turns", rawArgs));
    case "get_blocked":
      argsFor("get_blocked", rawArgs);
      return runtime.history.data.blocked.slice(-MAX_BLOCKED).reverse();
    case "get_split":
      return runtime.history.data.split(argsFor("get_split", rawArgs).providerId, runtime.now());
    case "get_usage":
      return runtime.history.data.usage(argsFor("get_usage", rawArgs), runtime.now());
    case "list_extras":
      argsFor("list_extras", rawArgs);
      return listExtras(runtime.env);
    case "set_extras":
      return setExtras(runtime, argsFor("set_extras", rawArgs));
    default:
      throw new Error(`Unknown command: ${command}`);
  }
}
