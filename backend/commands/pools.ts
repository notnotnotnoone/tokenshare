// Swapping ledger records after a session.
import { gossipSync, ticketAddr } from "../peer/client";
import { recordsFor, takeRecords } from "../peer/ledger";
import type { GrantTicket } from "../types";
import type { Runtime } from "./context";

/** Swaps ledger records with the computer a borrowed tool runs on. */
export async function gossipWithTicket(runtime: Runtime, ticket: GrantTicket): Promise<void> {
  const { store, network } = runtime;
  const auth = { kind: "grant" as const, grantId: ticket.grantId, secret: ticket.secret };
  const sent = recordsFor(store.state, network.id, ticket.lenderNodeId, null);
  const theirs = await gossipSync(network, ticketAddr(ticket), auth, sent);
  const added = takeRecords(store.state, network.id, ticket.lenderNodeId, null, theirs, runtime.now());
  if (added > 0) await store.save();
}
