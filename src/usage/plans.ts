import type { DashboardSnapshot } from "../types";

/** The plans there can be usage for: those whose limits are read, and those shared with someone. */
export function plansOf(data: DashboardSnapshot): { id: string; name: string }[] {
  const ids = new Set([...Object.keys(data.providerQuotas), ...data.issuedGrants.map((grant) => grant.localProviderId)]);
  return [...ids].map((id) => ({ id, name: data.localProviders.find((provider) => provider.id === id)?.displayName ?? id }));
}
