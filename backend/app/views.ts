// What the window may see: saved secrets stay on this computer.
import type {
  BorrowedGrant as BorrowedGrantView,
  Grant as GrantView,
  Offer as OfferView,
} from "../../src/types";
import type { BorrowedGrant, Grant, Offer } from "../types";

/** A grant for the dashboard, without its bearer secret. */
export function grantView(grant: Grant): GrantView {
  const { secret: _secret, ...shown } = grant;
  return structuredClone(shown) as unknown as GrantView;
}

/** Shares waiting for an answer, without what it takes to use them. */
export function offerView(offer: Offer, lenderName: string): OfferView {
  const { policy } = offer.items[0].ticket;
  return structuredClone({
    id: offer.id,
    squadId: offer.squadId,
    lenderPeerId: offer.lenderPeerId,
    lenderName,
    tools: offer.items.map(({ tool }) => tool),
    policy,
    startSecs: offer.startSecs,
    receivedAt: offer.receivedAt,
  });
}

/** A borrowed grant for the window, without the ticket secret. */
export function borrowedView(borrowed: BorrowedGrant): BorrowedGrantView {
  const { secret: _secret, version: _version, ...ticket } = borrowed.ticket;
  return structuredClone({
    ticket,
    quota: borrowed.quota,
    t3Configured: borrowed.t3Configured,
    addedAt: borrowed.addedAt,
    direct: borrowed.direct ?? null,
  }) as unknown as BorrowedGrantView;
}
