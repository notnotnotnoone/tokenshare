import { useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, RefreshCw, Settings } from "lucide-react";
import { BorrowedSheet, BorrowedTiles } from "./components/BorrowedTiles";
import { FriendsSheet, FriendsTile } from "./components/FriendsTile";
import { LedgerTile } from "./components/LedgerTile";
import { LiveTile } from "./components/LiveTile";
import { QuotaTile } from "./components/QuotaTile";
import { RedeemSheet } from "./components/RedeemSheet";
import { SettingsSheet } from "./components/SettingsSheet";
import { SetupSheet } from "./components/SetupSheet";
import { ShareSheet } from "./components/ShareSheet";
import { SquadSheet } from "./components/SquadSheet";
import { SquadTile, type Contribute } from "./components/SquadTile";
import { LentTile, ResetsTile } from "./components/SpendTiles";
import { UpdateSheet } from "./components/UpdateSheet";
import { AgentPrompt, Problem, SheetNoticeContext } from "./components/ui";
import { Welcome, type WelcomeNext } from "./components/Welcome";
import { agentCanHelp, api, explain, inDesktopApp } from "./lib/api";
import { hasCode } from "./lib/codes";
import { friendsFrom, poolSessions, toBorrowed } from "./lib/model";
import { ownShares } from "./lib/pool";
import { useDashboard } from "./lib/useDashboard";
import { useSetup } from "./lib/useSetup";
import { useUpdate } from "./lib/useUpdate";
import type { PoolShare } from "./types";

type Open = { sheet: "setup" | "share" | "settings" | "friends" | "squad" | "update" } | { sheet: "redeem"; code?: string } | { sheet: "borrowed"; id: string } | null;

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
  const [front, setFront] = useState<string | null>(null);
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
  const wasOpen = useRef(false);
  const noticeTimer = useRef<number>(undefined);

  useEffect(() => () => clearTimeout(noticeTimer.current), []);

  function openSheet(next: Open) {
    if (next && !open) {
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
  const running = useMemo(() => (data ? [...friends, ...poolSessions(data, now)] : []), [data, friends, now]);
  const borrowed = useMemo(() => (data ? data.borrowedGrants.map((b) => toBorrowed(b, now, data.usingGrants)) : []), [data, now]);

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

  // Reset dismissed banners if the underlying condition clears and later recurs.
  useEffect(() => {
    if (!data?.portProblem) setPortBannerDismissed(false);
  }, [data?.portProblem]);

  useEffect(() => {
    if (!data?.stateLoadError) setRecoveryDismissed(false);
  }, [data?.stateLoadError]);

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

  function showNotice(text: string) {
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
      setError(explain(reason));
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

  const contribute: Contribute = async (input) => {
    const provider = data.localProviders.find((p) => p.id === input.localProviderId);
    if (!provider) throw new Error("That tool isn't set up on this computer any more.");
    const find = (from: typeof data) =>
      ownShares(from.squads.find((s) => s.id === input.squadId), from.nodeId, provider.displayName, input.planShare?.window ?? null, Date.now());

    if (!setup.state(provider).ready) {
      // The add-on is a big download, so it is never started by a quick tap.
      if (setup.needsDownload(provider.id) || !(await setup.prepare(provider.id))) {
        throw new Error(`${provider.displayName} isn't ready to share yet. Open Settings and press Test.`);
      }
    }
    // Always fetch a fresh snapshot after prepare() so `before` is never stale.
    const baseline = (await api.dashboard().catch(() => null)) ?? data;
    const before = find(baseline);
    await api.contribute(input);
    const fresh = await refresh();
    // It either made a new share or grew one that ends at the same time.
    const size = (s: PoolShare) => s.planShare?.percent ?? s.maxCostUsd ?? 0;
    const after = fresh && find(fresh).find((s) => !before.some((b) => b.grantId === s.grantId && size(b) === size(s)));
    const grown = before.find((b) => b.grantId === after?.grantId);
    // Taking back a share that is already in use would forget what was used; dollar merges can't be shrunk by percent.
    if (!after || (grown && (grown.usedPercent > 0 || !grown.planShare))) return null;
    const previousPercent = grown ? (grown.planShare?.percent ?? null) : null;

    return async () => {
      // Re-verify fresh state before undoing so we never interrupt an active squadmate or wipe new usage.
      const latest = await api.dashboard();
      const current = find(latest).find((s) => s.grantId === after.grantId);
      if (!current) {
        await refresh();
        return;
      }
      if (current.usedPercent > 0 || current.users.length > 0) {
        await refresh();
        throw new Error("Someone has already started using that share, so it can't be undone.");
      }
      try {
        await api.undoContribution(input.squadId, after.grantId, previousPercent);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const unsupported = /unknown command|not found|not implemented|No sample answer/i.test(msg);
        if (!unsupported) throw err;
        // Safe fallback only for brand-new shares (never delete-and-recreate an existing share).
        if (!grown) {
          await api.takeBack(input.squadId, after.grantId);
        } else {
          throw new Error("Open the squad sheet to adjust your existing share.");
        }
      }
      await refresh();
    };
  };

  async function createSquad(name: string) {
    const made = await api.createSquad(name);
    await refresh();
    setSquadId(made.id);
    openSheet({ sheet: "squad" });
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
    if (next !== "home") openSheet({ sheet: next });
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

  const squad = data.squads.find((s) => s.id === squadId) ?? data.squads[0];
  const shown = open?.sheet === "borrowed" ? borrowed.find((b) => b.id === open.id) : undefined;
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
              title="Pausing stops everyone from using your plans. Current turns can finish and codes keep."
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
            <button type="button" className="btn solid" onClick={() => openSheet({ sheet: "share" })}>
              Share with a friend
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

          <div className="board">
            <QuotaTile data={data} now={now} onSave={(value) => attempt(() => api.setProfile(data.displayName, value)).then(() => {})} />
            <SquadTile
              data={data}
              squad={squad}
              now={now}
              onPick={setSquadId}
              onContribute={contribute}
              onCreate={createSquad}
              onJoin={() => openSheet({ sheet: "redeem" })}
              onOpen={() => openSheet({ sheet: "squad" })}
              onError={setError}
            />
            <FriendsTile
              friends={friends}
              front={front}
              now={now}
              onFront={setFront}
              onRevoke={(friend) => attempt(() => api.revokeGrant(friend.id)).then(() => {})}
              onShare={() => openSheet({ sheet: "share" })}
              onSeeAll={() => openSheet({ sheet: "friends" })}
              onError={setError}
            />
            <LiveTile friends={running} history={history} lending={lending} lendingBusy={lendingBusy} now={now} onLending={(enabled) => void setLending(enabled)} />
            <BorrowedTiles borrowed={borrowed} now={now} onOpen={(id) => openSheet({ sheet: "borrowed", id })} onRedeem={() => openSheet({ sheet: "redeem" })} />
            <LentTile data={data} friends={friends} now={now} />
            <ResetsTile data={data} friends={friends} borrowed={borrowed} now={now} />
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
            onShare={() => {
              finishSetup();
              openSheet({ sheet: "share" });
            }}
          />
        )}
        {open?.sheet === "share" && (
          <ShareSheet
            data={data}
            setup={setup}
            onClose={close}
            onCreate={async (input) => {
              const { grants, ticketCode } = await api.createGrant(input);
              setFront(grants[0]?.id ?? null);
              await refresh();
              return ticketCode;
            }}
          />
        )}
        {open?.sheet === "redeem" && (
          <RedeemSheet
            quotasUrl={data.quotasUrl}
            initialCode={open.code}
            onClose={close}
            onOpenSquad={(id) => {
              setSquadId(id);
              openSheet({ sheet: "squad" });
            }}
            onRedeem={async (code, addToT3) => {
              const added = await api.redeem(code, addToT3);
              await refresh();
              return added;
            }}
          />
        )}
        {open?.sheet === "squad" && (
          <SquadSheet
            data={data}
            setup={setup}
            squad={squad}
            now={now}
            onPick={setSquadId}
            onContribute={contribute}
            onTakeBack={async (id, grantId) => {
              await api.takeBack(id, grantId);
              await refresh();
            }}
            onCreate={createSquad}
            onLeave={async (id) => {
              await api.leaveSquad(id);
              close();
              await refresh();
            }}
            onJoin={() => openSheet({ sheet: "redeem" })}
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
        {open?.sheet === "friends" && <FriendsSheet friends={friends} now={now} onRevoke={revoke} onClose={close} />}
        {shown && (
          <BorrowedSheet
            borrowed={shown}
            data={data}
            now={now}
            onClose={close}
            onRemove={async (id) => {
              await api.removeBorrowed(id);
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
