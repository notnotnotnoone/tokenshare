// Answers the two things another computer can open: control questions and ACP sessions.
import { serveSession, type LenderContext } from "../lender/session";
import { ALPN_ACP, ALPN_CONTROL } from "../wire";
import type { PeerContext } from "./context";
import { answerControl } from "./serve";

/** Starts answering `ALPN_CONTROL` and `ALPN_ACP` on this computer's network. */
export function startPeer(context: PeerContext): void {
  context.network.listen({
    [ALPN_CONTROL]: (channel) => answerControl(channel, context),
    [ALPN_ACP]: (channel) => serveSession(channel, context as PeerContext & LenderContext),
  });
}
