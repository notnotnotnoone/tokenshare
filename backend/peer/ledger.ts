// Which usage records go to whom. `squad` is null for a friend known only through a code.
import { acceptRecords, recordsToSend } from "../domain/scoreboard";
import type { PersistedState, Squad, UsageRecord } from "../types";

/**
 * Only records this computer lent, since nobody accepts any other kind: those lent to the peer,
 * and for a squad also those lent to others in it. Nothing from unrelated friends.
 */
export function recordsFor(state: PersistedState, me: string, peerId: string, squad: Squad | null): UsageRecord[] {
  const lent = recordsToSend(state.ledger, me, { peerId, squad: squad !== null }).filter((r) => r.lenderPeerId === me);
  const inSquad = new Set(
    state.issuedGrants.filter((g) => squad && (g.direct?.squadId ?? g.squadId) === squad.id).map((g) => g.id),
  );
  return lent.filter((r) => r.borrowerPeerId === peerId || inSquad.has(r.grantId));
}

/** Keeps what the peer may tell this computer: their own lending, to it or within the squad. */
export function takeRecords(
  state: PersistedState,
  me: string,
  peerId: string,
  squad: Squad | null,
  records: UsageRecord[],
  now: number,
): number {
  const relevant = records.filter(
    (r) => r.borrowerPeerId === me || (squad !== null && Object.hasOwn(squad.members, r.borrowerPeerId)),
  );
  return acceptRecords(state.ledger, relevant, peerId, now);
}
