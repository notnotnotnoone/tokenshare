// What the window may see: saved secrets stay on this computer.
import type {
  BorrowedGrant as BorrowedGrantView,
  Grant as GrantView,
} from "../../src/types";
import type { BorrowedGrant, Grant } from "../types";

/** A grant for the dashboard, without its bearer secret. */
export function grantView(grant: Grant): GrantView {
  const { secret: _secret, ...shown } = grant;
  return structuredClone(shown) as unknown as GrantView;
}

/** A borrowed grant for the window, without the ticket secret. */
export function borrowedView(borrowed: BorrowedGrant): BorrowedGrantView {
  const { secret: _secret, version: _version, ...ticket } = borrowed.ticket;
  return structuredClone({
    ticket,
    quota: borrowed.quota,
    t3Configured: borrowed.t3Configured,
    addedAt: borrowed.addedAt,
  }) as unknown as BorrowedGrantView;
}
