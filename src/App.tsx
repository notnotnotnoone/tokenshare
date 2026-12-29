import { useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, RefreshCw, Settings } from "lucide-react";
import { ActivitySheet } from "./components/ActivitySheet";
import { ActivityTile } from "./components/ActivityTile";
import { Attention } from "./components/Attention";
import { BorrowedSheet } from "./components/BorrowedSheet";
import { ChatsSheet, type PickedChat } from "./components/ChatsSheet";
import { InviteSheet, LeaveSheet } from "./components/InviteSheet";
import { LedgerTile } from "./components/LedgerTile";
import { LiveTile } from "./components/LiveTile";
import { everyoneKey, PeopleTile } from "./components/PeopleTile";
import { PersonSheet } from "./components/PersonSheet";
import { SquadSheet } from "./components/SquadSheet";
import { QuotaTile } from "./components/QuotaTile";
import { RedeemSheet } from "./components/RedeemSheet";
import { SettingsSheet } from "./components/SettingsSheet";
import { SetupSheet } from "./components/SetupSheet";
import { ShareSheet } from "./components/ShareSheet";
import { LentTile, ResetsTile } from "./components/SpendTiles";
import { SplitSheet } from "./components/SplitSheet";
import { UpdateSheet } from "./components/UpdateSheet";
import { UsageSheet } from "./components/UsageSheet";
import { UsageTile } from "./components/UsageTile";
import { AgentPrompt, Problem, SheetNoticeContext } from "./components/ui";
import { Welcome, type WelcomeNext } from "./components/Welcome";
import { agentCanHelp, api, explain, inDesktopApp, onNotice } from "./lib/api";
import { hasCode } from "./lib/codes";
import type { ActivityFilter } from "./lib/history";
import { clientLog } from "./lib/log";
import { friendColor, friendsFrom, joinNames, running as runningNow, toBorrowed } from "./lib/model";

const log = clientLog("app");
import { forEveryone, outsiders, peopleIn, sentText, type Person } from "./lib/people";
import { useDashboard } from "./lib/useDashboard";
import { useSetup } from "./lib/useSetup";
import { useUpdate } from "./lib/useUpdate";
import type { NoticeAbout, Offer } from "./types";

type Open =
  | { sheet: "setup" | "settings" | "update" }
  | { sheet: "redeem"; code?: string }
  /** Without a peer id it goes to everyone. Without anyone it makes a code. */
  | { sheet: "share"; to: { squadId: string; peerId: string | null; name: string } | null }
  | { sheet: "invite"; squadId: string | null }
  | { sheet: "leave"; squadId: string }
  | { sheet: "person"; key: string }
  | { sheet: "squad" }
  | { sheet: "borrowed"; id: string }
  | { sheet: "usage"; providerId: string | null }
  | { sheet: "activity"; filter: ActivityFilter; yours?: boolean }
  | { sheet: "chats"; start: PickedChat }
  | { sheet: "split"; providerId: string }
  | null;

/** A new name shows setup once more to everyone, as 0.3.0 does for its new setup. */
const SETUP_KEY = "tokenshare.setup-done.0.3";

function setupWasDone() {
  try {
    return localStorage.getItem(SETUP_KEY) === "1";
  } catch {
    return false;
  }
}

export default function App() {
  const { data, now, history, offline, refresh } = useDashboard();
  const setup = useSetup();
  const update = useUpdate();
  const [open, setOpen] = useState<Open>(null);
  const [squadId, setSquadId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [lendingDraft, setLendingDraft] = useState<boolean | null>(null);
  const [lendingBusy, setLendingBusy] = useState(false);
  const [setupDone, setSetupDone] = useState(setupWasDone);
  const [portBannerDismissed, setPortBannerDismissed] = useState(false);
  const [recoveryDismissed, setRecoveryDismissed] = useState(false);

  const sheetOpener = useRef<HTMLElement | null>(null);
  const openRef = useRef<Open>(null);
  openRef.current = open;
  const dataRef = useRef(data);
  dataRef.current = data;
  const wasOpen = useRef(false);
  const noticeTimer = useRef<number>(undefined);

  useEffect(() => () => clearTimeout(noticeTimer.current), []);

  function openSheet(next: Open) {
    const current = openRef.current;
    log.info(next ? "Sheet opened" : "Sheet closed", {
      sheet: next?.sheet ?? current?.sheet,
      providerId: next && "providerId" in next ? next.providerId : undefined,
    });
    if (next && !current) {
      const active = document.activeElement;
      if (active instanceof HTMLElement && !active.closest("dialog")) {
        sheetOpener.current = active;
      }
    }
    setOpen(next);
  }

  // Restore focus to the original board control once all sheets close (even after sheet-to-sheet transitions).
  useEffect(() => {
    if (wasOpen.current && !open) {
      const target = sheetOpener.current;
      sheetOpener.current = null;
      if (target && target.isConnected) target.focus();
    }
    wasOpen.current = open !== null;
  }, [open]);

  const friends = useMemo(
    () => (data ? [...friendsFrom(data, now)].sort((a, b) => a.createdAt - b.createdAt) : []),
    [data, now],
  );
  const running = useMemo(() => (data ? runningNow(data, friends) : []), [data, friends]);
  const borrowed = useMemo(() =>
      (data ? data.borrowedGrants : [])
        .map((b) => toBorrowed(b, now, data!.usingGrants))
        // A share someone sent just goes away once it ends. A code stays until it is removed.
        .filter((b) => !b.source.direct || !(b.source.quota.revoked || (b.expiresAt !== null && b.expiresAt <= now))), [data, now]);

  // Sample data goes straight to the board it is there to show.
  const empty = !!data && !data.issuedGrants.length && !data.borrowedGrants.length && !data.squads.length;
  const firstRun = !!data && !setupDone && (inDesktopApp || empty);

  // An agent may have tested or installed something since the last look.
  const { load } = setup;
  useEffect(() => {
    if (open) load().catch(() => {});
  }, [open, load]);

  // Pasting a code anywhere on the board is enough to redeem it (disabled during first-run Welcome so typed names aren't discarded).
  useEffect(() => {
    if (firstRun) return;
    const paste = (event: ClipboardEvent) => {
      if (event.target instanceof Element && event.target.closest("input, textarea, dialog")) return;
      if (document.querySelector("dialog[open]")) return;
      const text = event.clipboardData?.getData("text") ?? "";
      if (hasCode(text)) openSheet({ sheet: "redeem", code: text });
    };
    window.addEventListener("paste", paste);
    return () => window.removeEventListener("paste", paste);
  }, [firstRun]);

  // Clicking a desktop notification opens what it was about.
  const openNotice = useRef<(about: NoticeAbout) => void>(() => {});
  useEffect(() => onNotice((about) => openNotice.current(about)), []);

  // Reset dismissed banners if the underlying condition clears and later recurs.
  useEffect(() => {
    if (!data?.portProblem) setPortBannerDismissed(false);
  }, [data?.portProblem]);

  useEffect(() => {
    if (!data?.stateLoadError) setRecoveryDismissed(false);
  }, [data?.stateLoadError]);

  const squad = data ? (data.squads.find((s) => s.id === squadId) ?? data.squads[0]) : undefined;
  const squadPeople = data && squad ? peopleIn(data, squad, friends, borrowed) : [];
  let person: Person | undefined;
  if (data && open?.sheet === "person") {
    if (squad && open.key === everyoneKey(squad)) {
      person = { key: open.key, peerId: null, name: "Everyone", online: null, color: friendColor("Everyone"), gives: [], gets: forEveryone(squad, friends), plans: [], plansAt: null };
    } else person = [...squadPeople, ...outsiders(data, friends, borrowed)].find((p) => p.key === open.key);
  }
  const leaving = data && open?.sheet === "leave" ? data.squads.find((s) => s.id === open.squadId) : undefined;
  const shown = data && open?.sheet === "borrowed" ? borrowed.find((b) => b.id === open.id) : undefined;
  const missingSheetTarget =
    !!data &&
    ((open?.sheet === "person" && !person) ||
      (open?.sheet === "leave" && !leaving) ||
      (open?.sheet === "borrowed" && !shown) ||
      (open?.sheet === "squad" && data.squadChoices.length === 0) ||
      (open?.sheet === "update" && !update.offer));
  useEffect(() => {
    if (missingSheetTarget) openSheet(null);
  }, [missingSheetTarget]);

  if (!data) {
    return (
      <main className="waiting">
        {offline ? (
          <>
            <p className="text-base" style={{ fontWeight: 600 }}>
              TokenShare isn't answering
            </p>
            <p className="muted max-w-[46ch]" role="alert">
              {offline}
            </p>
            <button
              type="button"
              className="btn solid"
              disabled={retrying}
              onClick={async () => {
                if (retrying) return;
                setRetrying(true);
                await refresh();
                setRetrying(false);
              }}
            >
              {retrying ? "Trying again..." : "Try again"}
            </button>
            <AgentPrompt goal="both" problem={offline} onError={setError} />
            <Problem>{error}</Problem>
          </>
        ) : (
          <p className="muted">Starting TokenShare</p>
        )}
      </main>
    );
  }

  const close = () => openSheet(null);
  openNotice.current = (about) => {
    if (about.kind === "turn") return openSheet({ sheet: "chats", start: { turnId: about.turnId } });
    if (about.kind === "borrowed") {
      const share = borrowed.find((b) => b.source.ticket.grantId === about.grantId);
      if (share) return openSheet({ sheet: "borrowed", id: share.id });
    }
    // The rest is answered on the board.
    close();
  };
  const showTurns = (filter: ActivityFilter) => openSheet({ sheet: "activity", filter });
  const invite = () => openSheet({ sheet: "invite", squadId: squad?.id ?? null });

  function showNotice(text: string) {
    log.info("Notice shown", { text });
    setNotice(text);
    clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => setNotice(null), 4500);
  }

  /** For actions on the board, where a failure shows as a message at the bottom. */
  async function attempt(action: () => Promise<unknown>): Promise<boolean> {
    let ok = false;
    try {
      await action();
      setError(null);
      ok = true;
    } catch (reason) {
      const message = explain(reason);
      log.warn("Board action failed", { message }, reason);
      setError(message);
    }
    await refresh();
    return ok;
  }

  const lending = lendingDraft ?? data.lendingEnabled;
  async function setLending(enabled: boolean) {
    if (lendingBusy) return;
    setLendingBusy(true);
    setLendingDraft(enabled);
    const ok = await attempt(() => api.setLending(enabled));
    setLendingDraft(null);
    setLendingBusy(false);
    if (ok) {
      showNotice(enabled ? "Sharing resumed." : "Sharing paused for all friends. Current turns can finish.");
    }
  }

  async function answer(offer: Offer, accept: boolean, shareChats: boolean | null) {
    let ok = false;
    try {
      await api.answerOffer(offer.id, accept, shareChats);
      setError(null);
      ok = true;
    } catch (reason) {
      const message = explain(reason);
      log.warn("Board action failed", { message }, reason);
      setError(message);
    }
    const latest = await refresh();
    if (!ok || !accept) return;
    const added = (latest ?? dataRef.current)?.borrowedGrants.filter((b) => b.ticket.lenderNodeId === offer.lenderPeerId && offer.tools.includes(b.direct?.tool ?? "")) ?? [];
    const names = [...new Set(added.filter((b) => b.t3Configured).map((b) => `"${b.ticket.displayName}"`))];
    showNotice(names.length ? `Added. Pick ${joinNames(names)} in T3 Code.` : "Added, but it isn't in T3 Code yet. Open it on the board for help.");
  }

  async function revoke(id: string) {
    await api.revokeGrant(id);
    await refresh();
  }

  async function checkNow() {
    setChecking(true);
    await attempt(api.syncPeers);
    setChecking(false);
  }

  async function leaveWelcome(name: string, next: WelcomeNext) {
    if (name.trim()) {
      await api.setProfile(name.trim(), data?.lenderRemainingPct ?? null);
      await refresh();
    }
    if (next === "setup") return openSheet({ sheet: "setup" });
    finishSetup();
    if (next === "invite") invite();
    else if (next === "redeem") openSheet({ sheet: "redeem" });
  }

  function finishSetup() {
    try {
      localStorage.setItem(SETUP_KEY, "1");
    } catch {
      /* Setup shows again next time. */
    }
    setSetupDone(true);
  }

  async function dismissRecovery() {
    setRecoveryDismissed(true);
    await api.acknowledgeStateRecovery().catch(() => {});
    await refresh();
  }

  const canShare = !!squad && !!person && (person.peerId !== null || (person.key === everyoneKey(squad) && squadPeople.length > 1));
  const portProblem = data.portProblem && !portBannerDismissed ? `${data.portProblem} Tools from friends won't work in T3 Code until it's free.` : null;
  const recoveryWarning = data.stateLoadError && !recoveryDismissed ? data.stateLoadError : null;
  const offlineMessage = offline ? `These numbers may be old. ${offline}` : null;
  const sheetNotice = offlineMessage ?? (data.portProblem ? `${data.portProblem} Tools from friends won't work in T3 Code until it's free.` : null);

  return (
    <div className="app">
      <header className="bar">
        <h1>TokenShare</h1>
        <span className="bar-note">{inDesktopApp ? "" : "Sample data"}</span>
        {update.offer && (
          <button type="button" className="btn" onClick={() => openSheet({ sheet: "update" })}>
            Update to {update.offer.version}
          </button>
        )}
        {!firstRun && (
          <>
            <button type="button" className="btn icon" aria-label="Refresh everything now" title="Refresh everything now" disabled={checking} onClick={() => void checkNow()}>
              <RefreshCw size={15} className={checking ? "spin" : ""} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="switch"
              role="switch"
              aria-checked={lending}
              aria-label="Sharing"
              disabled={lendingBusy}
              title="Pausing stops everyone from using your plans. Current turns can finish."
              onClick={() => void setLending(!lending)}
            >
              <span>{lendingBusy ? (lending ? "Resuming..." : "Pausing...") : lending ? "Sharing on" : "Sharing paused"}</span>
              <i aria-hidden="true" />
            </button>
            <button type="button" className="btn icon" aria-label="Settings" title="Settings" onClick={() => openSheet({ sheet: "settings" })}>
              <Settings size={16} aria-hidden="true" />
            </button>
            <button type="button" className="btn" onClick={() => openSheet({ sheet: "redeem" })}>
              Enter a code
            </button>
            <button type="button" className="btn solid" onClick={invite}>
              Invite a friend
            </button>
          </>
        )}
      </header>

      {firstRun ? (
        <Welcome data={data} setup={setup} onNext={leaveWelcome} />
      ) : (
        <main className="scroll">
          {(recoveryWarning || portProblem || offlineMessage) && (
            <div className="system-banners" role="region" aria-label="System notices">
              {recoveryWarning && (
                <div className="system-banner" role="alert">
                  <AlertCircle size={16} aria-hidden="true" />
                  <span>{recoveryWarning}</span>
                  <div className="system-banner-actions">
                    <AgentPrompt goal="both" problem={recoveryWarning} onError={setError} />
                    <button type="button" className="btn" onClick={() => void dismissRecovery()}>
                      Dismiss
                    </button>
                  </div>
                </div>
              )}
              {portProblem && (
                <div className="system-banner" role="alert">
                  <AlertCircle size={16} aria-hidden="true" />
                  <span>{portProblem}</span>
                  <div className="system-banner-actions">
                    <AgentPrompt goal="both" problem={portProblem} onError={setError} />
                    <button type="button" className="btn" onClick={() => setPortBannerDismissed(true)}>
                      Hide
                    </button>
                  </div>
                </div>
              )}
              {offlineMessage && (
                <div className="system-banner" role="alert">
                  <AlertCircle size={16} aria-hidden="true" />
                  <span>{offlineMessage}</span>
                  <div className="system-banner-actions">
                    {agentCanHelp(offlineMessage) && <AgentPrompt goal="both" problem={offlineMessage} onError={setError} />}
                    <button type="button" className="btn" onClick={() => void refresh()}>
                      Try again
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          <Attention data={data} refresh={refresh} onError={setError} onWatch={(turn) => openSheet({ sheet: "chats", start: { turnId: turn.id } })} />

          <div className="board">
            <QuotaTile data={data} now={now} onSave={(value) => attempt(() => api.setProfile(data.displayName, value)).then(() => {})} onSplit={(providerId) => openSheet({ sheet: "split", providerId })} />
            <PeopleTile
              data={data}
              squad={squad}
              friends={friends}
              borrowed={borrowed}
              onPick={setSquadId}
              onShare={(from, to) => openSheet({ sheet: "share", to: { squadId: from.id, peerId: to?.peerId ?? null, name: to?.name ?? "Everyone" } })}
              onOpen={(key) => openSheet({ sheet: "person", key })}
              onOpenSquad={() => openSheet({ sheet: "squad" })}
              onAnswer={answer}
              onInvite={(to) => openSheet({ sheet: "invite", squadId: to?.id ?? null })}
              onOneTime={() => openSheet({ sheet: "share", to: null })}
              onLeave={(from) => openSheet({ sheet: "leave", squadId: from.id })}
              onEnterCode={() => openSheet({ sheet: "redeem" })}
            />
            <LiveTile friends={running} turns={data.runningTurns} onWatch={(turnId) => openSheet({ sheet: "chats", start: { turnId } })} history={history} lending={lending} lendingBusy={lendingBusy} now={now} onLending={(enabled) => void setLending(enabled)} />
            <LentTile friends={friends} />
            <ResetsTile data={data} friends={friends} borrowed={borrowed} now={now} />
            <UsageTile data={data} now={now} onOpen={(providerId) => openSheet({ sheet: "usage", providerId })} />
            <ActivityTile data={data} now={now} onOpen={showTurns} onYours={() => openSheet({ sheet: "activity", filter: {}, yours: true })} onChats={() => openSheet({ sheet: "chats", start: null })} />
            <LedgerTile members={data.leaderboard} nodeId={data.nodeId} />
          </div>
        </main>
      )}

      <SheetNoticeContext.Provider value={sheetNotice}>
        {open?.sheet === "setup" && (
          <SetupSheet
            tools={data.localProviders.filter((p) => p.enabled)}
            setup={setup}
            onClose={close}
            onDone={() => {
              finishSetup();
              close();
            }}
            onInvite={() => {
              finishSetup();
              invite();
            }}
          />
        )}
        {open?.sheet === "share" && (
          <ShareSheet
            data={data}
            setup={setup}
            onClose={close}
            to={open.to && { name: open.to.name, everyone: !open.to.peerId }}
            onSend={async (limits, name) => {
              if (!open.to) {
                const { ticketCode } = await api.createGrant({ ...limits, borrowerName: name });
                await refresh();
                return ticketCode;
              }
              const { grants } = await api.shareWith({ ...limits, squadId: open.to.squadId, to: open.to.peerId });
              await refresh();
              close();
              showNotice(sentText(grants));
              return null;
            }}
          />
        )}
        {open?.sheet === "redeem" && (
          <RedeemSheet
            quotasUrl={data.quotasUrl}
            nodeId={data.nodeId}
            keepChatsDays={data.keepChatsDays}
            initialCode={open.code}
            onClose={close}
            onRedeem={async (code, addToT3, shareChats) => {
              const added = await api.redeem(code, addToT3, shareChats);
              await refresh();
              if (added.kind === "squad") setSquadId(added.squad.id);
              return added;
            }}
          />
        )}
        {open?.sheet === "invite" && (
          <InviteSheet
            key={open.squadId ?? "new"}
            squad={data.squads.find((s) => s.id === open.squadId) ?? null}
            nodeId={data.nodeId}
            onCreate={async (name) => {
              const made = await api.createSquad(name);
              await refresh();
              setSquadId(made.id);
              openSheet({ sheet: "invite", squadId: made.id });
            }}
            onClose={close}
          />
        )}
        {leaving && (
          <LeaveSheet
            key={leaving.id}
            squad={leaving}
            nodeId={data.nodeId}
            onLeave={async () => {
              await api.leaveSquad(leaving.id);
              close();
              await refresh();
            }}
            onClose={close}
          />
        )}
        {open?.sheet === "squad" && data.squadChoices.length > 0 && <SquadSheet choices={data.squadChoices} now={now} onClose={close} />}
        {person && (
          <PersonSheet
            key={person.key}
            person={person}
            everyone={person.key.startsWith("everyone:")}
            now={now}
            extras={data.extras}
            onExtras={refresh}
            group={squad && person.peerId && squad.members.length > 2 ? { key: everyoneKey(squad), name: squad.name || "the squad" } : null}
            onShare={canShare ? () => openSheet({ sheet: "share", to: { squadId: squad.id, peerId: person.peerId, name: person.name } }) : undefined}
            onRemove={
              squad && !person.key.startsWith("everyone:") && person.online === false && person.peerId
                ? async () => {
                    const peerId = person.peerId!;
                    await api.removeSquadMember(squad.id, peerId);
                    await refresh();
                    close();
                    showNotice(`Removed ${person.name} from the squad.`);
                  }
                : undefined
            }
            onStop={revoke}
            onChats={(chatId) => openSheet({ sheet: "chats", start: { chatId } })}
            onOpenBorrowed={(id) => openSheet({ sheet: "borrowed", id })}
            onClose={close}
          />
        )}
        {open?.sheet === "settings" && (
          <SettingsSheet
            data={data}
            setup={setup}
            update={update}
            onUpdate={() => openSheet({ sheet: "update" })}
            onClose={close}
            onNotify={async (on) => {
              await api.setNotify(on);
              await refresh();
            }}
            onSaveName={async (name) => {
              await api.setProfile(name, data.lenderRemainingPct ?? null);
              await refresh();
            }}
            onSaveTool={async (input) => {
              const added = await api.addProvider(input);
              await Promise.all([refresh(), setup.load()]);
              return added;
            }}
            onRemoveTool={async (providerId) => {
              await api.removeProvider(providerId);
              await Promise.all([refresh(), setup.load()]);
            }}
          />
        )}
        {open?.sheet === "update" && update.offer && (
          <UpdateSheet update={update} offer={update.offer} working={new Set(data.activeSessions.map((s) => s.borrowerPeerId ?? s.grantId)).size} onClose={close} />
        )}
        {open?.sheet === "usage" && <UsageSheet key={open.providerId ?? "default"} data={data} providerId={open.providerId} onTurns={showTurns} onClose={close} />}
        {open?.sheet === "activity" && <ActivitySheet data={data} now={now} filter={open.filter} yours={open.yours} onClose={close} />}
        {open?.sheet === "chats" && <ChatsSheet data={data} now={now} start={open.start} onClose={close} />}
        {open?.sheet === "split" && <SplitSheet key={open.providerId} data={data} now={now} providerId={open.providerId} onTurns={showTurns} onClose={close} />}
        {shown && (
          <BorrowedSheet
            key={shown.id}
            borrowed={shown}
            data={data}
            now={now}
            refresh={refresh}
            onClose={close}
            onRemove={async (id) => {
              try {
                await api.removeBorrowed(id);
              } catch (reason) {
                // It can be gone here and still be in T3 Code. This sheet goes with it, so the board has to say so.
                const after = await refresh();
                if (!after || after.borrowedGrants.some((b) => b.ticket.grantId === id)) throw reason;
                setError(explain(reason));
                return close();
              }
              close();
              await refresh();
            }}
          />
        )}
      </SheetNoticeContext.Provider>

      <div role="alert">
        {error && (
          <div className="toast">
            <span>{error}</span>
            {agentCanHelp(error) && <AgentPrompt goal="both" problem={error} onError={setError} />}
            <button type="button" className="btn" onClick={() => setError(null)}>
              Dismiss
            </button>
          </div>
        )}
      </div>
      <div role="status" aria-live="polite">
        {!error && notice && (
          <div className="toast">
            <span>{notice}</span>
            <button type="button" className="btn" onClick={() => setNotice(null)}>
              Dismiss
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
