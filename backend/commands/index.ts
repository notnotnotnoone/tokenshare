// Routes the window's commands to the code that does each one.
import { removeBorrowedGrant } from "../app/borrowed";
import { createGrant, getGrantTicket, previewCode, redeemCode, revokeGrant } from "../app/codes";
import { listExtras } from "../lender/extras";
import { details } from "../log";
import { answerOffer, shareWith } from "../app/direct";
import { choose, setChatSharing, tellChoices } from "../peer/choices";
import { answerAsk, startAsking } from "../peer/more";
import { createSquad, getSquadCode, leaveSquad, removeSquadMember } from "../app/squads";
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

/** Notes what was chosen while adding a friend's tool. Without a choice, sharing stays off and the notice comes later. */
async function noteChoice({ peer, store, now }: Runtime, lender: string | undefined, share: boolean | null | undefined): Promise<void> {
  if (!lender || share == null) return;
  choose(store.state, lender, share, now());
  await store.save();
  void tellChoices(peer).catch(() => {});
}

const QUIET_COMMANDS = new Set(["get_dashboard", "get_usage", "get_chats", "get_chat", "get_setup"]);
const SLOW_COMMAND_MS = 200;

export async function runCommand(
  runtime: Runtime,
  command: string,
  rawArgs: Record<string, unknown> = {},
): Promise<unknown> {
  const started = Date.now();
  try {
    const result = await dispatchCommand(runtime, command, rawArgs);
    const ms = Date.now() - started;
    if (command === "get_usage" && result && typeof result === "object") {
      const u = result as { providerId?: string; unit?: string; limit?: string; rows?: unknown[]; blind?: unknown[]; since?: number | null; readAt?: number | null; callAt?: number | null; estimatedFrom?: number | null; running?: unknown[] };
      const rowCount = Array.isArray(u.rows) ? u.rows.length : 0;
      const blindCount = Array.isArray(u.blind) ? u.blind.length : 0;
      if (u.unit === "percent" && rowCount === 0 && u.callAt !== null && u.callAt !== undefined) {
        runtime.log.warn("Usage returned percent with 0 rows despite recorded calls" + details({ provider: u.providerId, limit: u.limit, readAt: u.readAt, callAt: u.callAt, blind: blindCount, ms }));
      } else if (ms >= SLOW_COMMAND_MS) {
        runtime.log.warn("Command slow" + details({ command, provider: u.providerId, limit: u.limit, unit: u.unit, rows: rowCount, ms }));
      }
    } else if (ms >= SLOW_COMMAND_MS) {
      runtime.log.warn("Command slow" + details({ command, ms }));
    } else if (!QUIET_COMMANDS.has(command)) {
      runtime.log.info("Command ok" + details({ command, ms }));
    }
    return result;
  } catch (error) {
    const ms = Date.now() - started;
    runtime.log.warn("Command failed" + details({ command, ms }), error);
    throw error;
  }
}

async function dispatchCommand(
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
      const { code, autoConfigureT3, shareChats } = argsFor("redeem_code", rawArgs);
      const redeemed = await redeemCode(runtime, code, autoConfigureT3);
      if (redeemed.kind === "friend") await noteChoice(runtime, redeemed.grants[0]?.ticket.lenderNodeId, shareChats);
      return redeemed;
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
      const { offerId, accept, shareChats } = argsFor("answer_offer", rawArgs);
      const lender = runtime.store.state.offers.find((offer) => offer.id === offerId)?.lenderPeerId;
      await answerOffer(runtime, offerId, accept);
      if (accept) await noteChoice(runtime, lender, shareChats);
      return;
    }
    case "leave_squad":
      return leaveSquad(runtime, argsFor("leave_squad", rawArgs).squadId);
    case "remove_squad_member": {
      const { squadId, peerId } = argsFor("remove_squad_member", rawArgs);
      return removeSquadMember(runtime, squadId, peerId);
    }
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
    case "get_chats":
      argsFor("get_chats", rawArgs);
      return runtime.chats.list();
    case "get_chat": {
      const { chatId, epoch, since } = argsFor("get_chat", rawArgs);
      return runtime.chats.read(chatId, epoch, since);
    }
    case "get_chat_picture": {
      const { chatId, pictureId } = argsFor("get_chat_picture", rawArgs);
      return runtime.chats.picture(chatId, pictureId);
    }
    case "stop_turn":
      return runtime.live.stop(argsFor("stop_turn", rawArgs).turnId);
    case "dismiss_warning": {
      const { turnId, kind } = argsFor("dismiss_warning", rawArgs);
      return runtime.watch.dismiss(turnId, kind);
    }
    case "get_own_turns":
      return runtime.own.list(argsFor("get_own_turns", rawArgs));
    case "set_chat_sharing": {
      const { lenderPeerId, share } = argsFor("set_chat_sharing", rawArgs);
      return setChatSharing(runtime.peer, lenderPeerId, share);
    }
    case "ask_more":
      return startAsking(runtime.peer, argsFor("ask_more", rawArgs).grantId);
    case "answer_more": {
      const { grantId, peerId, size } = argsFor("answer_more", rawArgs);
      return answerAsk(runtime.peer, grantId, peerId, size);
    }
    case "set_notify":
      runtime.store.state.notify = argsFor("set_notify", rawArgs).on;
      return runtime.store.save();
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
