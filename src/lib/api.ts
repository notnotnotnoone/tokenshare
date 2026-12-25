import { invoke, isTauri } from "@tauri-apps/api/core";
import type { AddedGrant, DashboardSnapshot, Grant, LocalProvider, PolicyMode, ProviderKind, Setup, ToolCheck } from "../types";

export const inDesktopApp = isTauri();

async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  if (inDesktopApp) return invoke<T>(command, args);
  if (import.meta.env.DEV) {
    const { sampleInvoke } = await import("./sample");
    return (await sampleInvoke(command, args ?? {})) as T;
  }
  throw new Error("This page only works inside the TokenShare desktop app.");
}

export interface CreateGrantInput {
  borrowerName: string;
  localProviderId: string;
  mode: PolicyMode;
  maxCostUsd: number | null;
  maxTokens: number | null;
  lenderMinRemainingPct: number | null;
  windowSecs: number | null;
}

export interface AddProviderInput {
  displayName: string;
  kind: ProviderKind;
  commandPath: string;
  commandArgs: string[];
}

export const api = {
  dashboard: () => call<DashboardSnapshot>("get_dashboard"),
  /** Overwrites both values, so callers always pass the current one for whichever they are not changing. */
  setProfile: (displayName: string, lenderRemainingPct: number | null) =>
    call<void>("set_profile", { displayName, lenderRemainingPct }),
  setLending: (enabled: boolean) => call<void>("set_lending_enabled", { enabled }),
  addProvider: (input: AddProviderInput) => call<LocalProvider>("add_local_provider", { input }),
  createGrant: (input: CreateGrantInput) => call<{ grant: Grant; ticketCode: string }>("create_grant", { input }),
  grantCode: (grantId: string) => call<string>("get_grant_ticket", { grantId }),
  revokeGrant: (grantId: string) => call<void>("revoke_grant", { grantId }),
  acceptCode: (ticketCode: string, autoConfigureT3: boolean) =>
    call<AddedGrant>("accept_ticket", { ticketCode, autoConfigureT3 }),
  removeBorrowed: (grantId: string) => call<void>("remove_borrowed_grant", { grantId }),
  syncPeers: () => call<void>("sync_all_peers"),
  setup: () => call<Setup>("get_setup"),
  installClaudeHelper: () => call<void>("install_claude_helper"),
  testTool: (providerId: string) => call<ToolCheck>("test_tool", { providerId }),
  setBackground: (keepRunning: boolean, startWithComputer: boolean) =>
    call<void>("set_background", { keepRunning, startWithComputer }),
};

/** Turns backend errors into something a person can act on. */
export function explain(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  if (/ticket must start with|base64url|ticket JSON|missing required fields/i.test(raw)) {
    return "That code isn't valid. Check you copied all of it.";
  }
  if (/unsupported ticket version/i.test(raw)) {
    return "This code came from a different version of TokenShare. You both need the same one.";
  }
  if (/Grant not found/i.test(raw)) return "That code no longer exists.";
  if (/Local provider .* not found/i.test(raw)) return "That tool isn't set up on this computer any more.";
  return raw;
}
