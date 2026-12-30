// One connector session: joins the WebSocket from the connector to a channel to a friend's computer.
import { WebSocket, type RawData } from "ws";
import { isEntryId } from "../domain/direct";
import { OwnSession } from "../history/own";
import { details, silentLog } from "../log";
import type { Channel } from "../net/channel";
import { choiceFor } from "../peer/choices";
import type { BorrowedQuota, GrantTicket } from "../types";
import { errorText, randomHex, serial, withTimeout } from "../util";
import {
  ALPN_ACP, borrowerFrame, lenderFrame, MAX_ACP_LINE, type AcpHello, type BorrowerFrame, type LenderFrame,
} from "../wire";
import type { DaemonContext } from "./server";

const CONNECT_MS = 15_000;
const ANSWER_MS = 30_000;
/** T3 Code gives up on opening a thread after 90 seconds. */
const OPEN_MS = 45_000;
const AFTER_MS = 30_000;
const MAX_PICKS = 3;
const MAX_QUEUED = 2 * MAX_ACP_LINE;

const REMOVED = "This plan was removed from TokenShare. Ask your friend for a new code.";
const CLOSED = "The connection to your friend's computer closed.";
const UNEXPECTED = "Your friend's TokenShare gave an unexpected answer. Update both apps.";
const TOO_LARGE = "Your friend's computer sent a message that was too large.";

class Unexpected extends Error {}

type Adopted = { channel: Channel; ticket: GrantTicket; first: LenderFrame | null } | { refusal: LenderFrame };

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

async function next(channel: Channel): Promise<LenderFrame | null> {
  const message = await channel.receive(MAX_ACP_LINE);
  if (message === null) return null;
  const frame = lenderFrame.safeParse(message);
  if (!frame.success) throw new Unexpected("not a frame");
  return frame.data;
}

/** Resolves once the session is over. */
export async function relay(ws: WebSocket, id: string, context: DaemonContext): Promise<void> {
  const log = context.log ?? silentLog;
  const sessionId = `sess-${randomHex(6)}`;
  let channel: Channel | null = null;
  let release: (() => void) | null = null;
  let gone = false;
  let queued = 0;
  const since = Date.now();
  let sent = 0;
  let received = 0;
  let ending: string | null = null;
  const note = (what: string, fields: Parameters<typeof details>[0] = {}) => what + details({ session: sessionId, ...fields });
  log.info(note("T3 Code opened a borrowed tool", { share: id }));

  const own = context.own ? new OwnSession(context.own) : null;
  let open!: (to: Channel | null) => void;
  const opened = new Promise<Channel | null>((resolve) => (open = resolve));
  let leave!: () => void;
  const left = new Promise<void>((resolve) => (leave = resolve));
  const unlessLeft = <T>(work: Promise<T>) =>
    Promise.race([work, left.then(() => Promise.reject(new Error("The connector left")))]);

  const tell = (frame: LenderFrame) =>
    new Promise<void>((done) => {
      if (ws.readyState !== WebSocket.OPEN) return done();
      ws.send(JSON.stringify(frame), () => done());
    });
  let failed = false;
  const fail = (message: string) => {
    if (failed) return;
    failed = true;
    ending ??= message;
    gone = true;
    leave();
    open(null);
    void tell({ type: "error", message }).finally(() => ws.close(1000));
    void channel?.close().catch(() => {});
  };

  const outgoing = serial();
  const pass = (frame: BorrowerFrame, size: number) =>
    outgoing(async () => {
      const to = await opened;
      if (to) own?.sent(frame);
      await to?.send(frame);
      sent++;
      queued -= size;
    }).catch((error) => {
      log.warn("Couldn't pass a message to a friend's computer", error);
      fail(CLOSED);
    });

  ws.on("message", (data: RawData, binary: boolean) => {
    const raw = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
    const frame = binary ? null : borrowerFrame.safeParse(parseJson(raw.toString("utf8")));
    if (!frame?.success) return fail("TokenShare didn't understand its connector. Restart T3 Code.");
    const size = raw.length;
    if ((queued += size) > MAX_QUEUED) return fail("Your friend's computer isn't keeping up. Try again.");
    void pass(frame.data, size);
  });
  ws.on("error", (error) => log.warn("The connector's connection failed", error));
  ws.once("close", () => {
    ending ??= "T3 Code closed the connector";
    gone = true;
    leave();
    open(null);
    void channel?.close().catch(() => {});
  });

  const observe = (frame: LenderFrame, ticket: GrantTicket) => {
    // The shared ref is named after this id, so it isn't the other computer's to choose.
    if (frame.type === "ready") frame.sessionId = sessionId;
    if (frame.type === "ready" || frame.type === "quotaUpdate" || frame.type === "denied") {
      noteQuota(ticket, frame.quota);
    }
  };

  const noteQuota = (ticket: GrantTicket, said: BorrowedQuota) => {
    // Which tool this is about comes from the code, not from what their computer says now.
    const { grantId, providerInstanceId, displayName } = ticket;
    const quota = { ...said, grantId, providerInstanceId, displayName };
    const borrowed = context.store.state.borrowedGrants.find((b) => b.ticket.grantId === grantId);
    if (!borrowed) return;
    const stateChanged = quota.revoked !== borrowed.quota.revoked || quota.paused !== borrowed.quota.paused;
    borrowed.quota = quota;
    if (stateChanged) void context.store.save().catch((error) => log.warn("Couldn't save that a code changed", error));
  };

  const reach = async (ticket: GrantTicket, ms: number) => {
    const to = { id: ticket.lenderNodeId, relayUrl: ticket.lenderRelayUrl, directAddrs: ticket.lenderDirectAddrs };
    const connecting = context.network.connect(to, ALPN_ACP, ms);
    try {
      return await unlessLeft(connecting);
    } catch (error) {
      // One that gets through after we gave up must not stay open.
      void connecting.then((late) => late.close()).catch(() => {});
      throw error;
    }
  };

  /** Finds whose share this is and gets their first answer. An entry for someone in a squad tries their next on failure. */
  async function adopt(): Promise<Adopted> {
    // An entry is always looked up by whose it is, in case a share was given its name before that was refused.
    const direct = isEntryId(id) ? undefined : context.store.state.borrowedGrants.find((b) => b.ticket.grantId === id)?.ticket;
    const skip = new Set<string>();
    const until = Date.now() + OPEN_MS;
    let refusal: LenderFrame = { type: "error", message: REMOVED };
    let missed: (() => void) | null = null;
    while (!gone && skip.size < MAX_PICKS && Date.now() < until) {
      let ticket: GrantTicket;
      if (direct) ticket = direct;
      else {
        let picked: { ticket: GrantTicket } | { error: string } | null;
        try {
          picked = await context.pickShare(id, skip);
        } catch (error) {
          refusal = { type: "error", message: errorText(error) || REMOVED };
          break;
        }
        if (!picked || "error" in picked) {
          // What went wrong with the share just tried says more than "nobody is left".
          if (!skip.size && picked) refusal = { type: "error", message: picked.error };
          break;
        }
        if (skip.has(picked.ticket.grantId)) break;
        ({ ticket } = picked);
      }
      let to: Channel | null = null;
      const tried = Date.now();
      try {
        to = await reach(ticket, Math.max(1, Math.min(CONNECT_MS, until - Date.now())));
        own?.connected(tried, to.isRelayed());
        const said = Date.now();
        const borrowerName = context.store.state.displayName;
        const hello: AcpHello = { grantId: ticket.grantId, secret: ticket.secret, sessionId, borrowerName, squad: null, chats: choiceFor(context.store.state, ticket.lenderNodeId) };
        await to.send(hello);
        const first = await unlessLeft(withTimeout(next(to), ANSWER_MS, "No answer"));
        if (first) observe(first, ticket);
        const why = first && "message" in first ? first.message : undefined;
        const answer = { lender: ticket.lenderName, grant: ticket.grantId, answer: first?.type ?? "nothing", ms: Date.now() - tried, relayed: to.isRelayed(), why };
        own?.answered(said, first?.type === "ready", why);
        if (first?.type === "ready") log.info(note("Friend's computer answered", answer));
        else log.warn(note("Friend's computer answered", answer));
        if (first && first.type !== "denied" && first.type !== "error") {
          return { channel: to, ticket, first };
        }
        void to.close();
        refusal = first ?? { type: "error", message: CLOSED };
        missed = () => own?.failed(ticket, tried, true, why ?? CLOSED);
        if (direct) break;
      } catch (error) {
        void to?.close();
        log.warn(note(`Couldn't reach ${ticket.lenderName}`, { grant: ticket.grantId, ms: Date.now() - tried }), error);
        const name = ticket.lenderName;
        const message =
          error instanceof Unexpected
            ? UNEXPECTED
            : `Can't reach ${name}'s computer. ${name} needs to have it on, with TokenShare running.`;
        refusal = { type: "error", message };
        const reached = to !== null;
        if (!reached && !gone) {
          // Nothing else of theirs will answer either, so the next pick doesn't try it.
          for (const one of context.store.state.borrowedGrants) if (one.ticket.lenderNodeId === ticket.lenderNodeId) Object.assign(one.quota, { online: false, paused: false });
        }
        missed = () => own?.failed(ticket, tried, reached, message);
      }
      if (direct) break;
      skip.add(ticket.grantId);
    }
    // Only when none of them opened: another friend's share may have.
    if (!gone) missed?.();
    return { refusal };
  }

  let ticket: GrantTicket | null = null;
  let started = false;
  try {
    const adopted = await adopt();
    if ("refusal" in adopted) {
      ending ??= "message" in adopted.refusal ? adopted.refusal.message : "refused";
      await tell(adopted.refusal);
      return;
    }
    ({ channel, ticket } = adopted);
    if (adopted.first?.type === "ready") own?.opened(ticket);
    else if (!gone) own?.failed(ticket, since, true, adopted.first && "message" in adopted.first ? adopted.first.message : CLOSED);
    if (gone) return;
    open(channel);
    let frame = adopted.first;
    let observed = true;
    while (frame) {
      if (!observed) observe(frame, ticket);
      received++;
      if (frame.type === "denied" || frame.type === "error") {
        ending ??= frame.message;
        log.warn(note("Friend's computer sent a problem", { type: frame.type, why: frame.message }));
      }
      own?.received(frame);
      if (frame.type === "ready") {
        started = true;
        release ??= context.store.useShare(ticket.grantId);
      }
      await tell(frame);
      frame = await next(channel);
      observed = false;
    }
  } catch (error) {
    if (!gone) {
      log.warn(note("A session with a friend failed"), error);
      const long = error instanceof Error && /too long/.test(error.message);
      fail(long ? TOO_LARGE : error instanceof Unexpected || error instanceof SyntaxError ? UNEXPECTED : CLOSED);
    }
  } finally {
    ending ??= "the friend's computer ended it";
    own?.ended(gone, ending);
    log.info(note("Borrowed session ended", { why: ending, ms: Date.now() - since, sent, received }));
    open(null);
    release?.();
    if (!failed) ws.close(1000);
    if (channel) await withTimeout(Promise.resolve().then(() => channel?.close()), 2000, "Closing took too long").catch(() => {});
    if (ticket && started) {
      const ending = ticket;
      void withTimeout(Promise.resolve().then(() => context.afterSession(ending)), AFTER_MS, "It took too long").catch(
        (error) => log.warn("Couldn't swap usage records after a session", error),
      );
    }
  }
}
