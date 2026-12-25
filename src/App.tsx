import { useEffect, useMemo, useState } from "react";
import { RefreshCw, Settings } from "lucide-react";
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
import { AgentPrompt } from "./components/ui";
import { Welcome, type WelcomeNext } from "./components/Welcome";
import { agentCanHelp, api, explain, inDesktopApp } from "./lib/api";
import { friendsFrom, poolSessions, toBorrowed } from "./lib/model";
import { ownShares } from "./lib/pool";
import { useDashboard } from "./lib/useDashboard";
import { useSetup } from "./lib/useSetup";
import type { PoolShare } from "./types";

type Open = { sheet: "setup" | "share" | "settings" | "friends" | "squad" } | { sheet: "redeem"; code?: string } | { sheet: "borrowed"; id: string } | null;

/** Whether pasted text holds a friend's or squad's code. The redeem sheet picks it out. */
const holdsCode = (text: string) => /(?:TS|SQ)-[\w-]{8,}/.test(text);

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
  const [open, setOpen] = useState<Open>(null);
  const [squadId, setSquadId] = useState<string | null>(null);
  const [front, setFront] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [lendingDraft, setLendingDraft] = useState<boolean | null>(null);
  const [setupDone, setSetupDone] = useState(setupWasDone);

  const friends = useMemo(
    () => (data ? [...friendsFrom(data, now)].sort((a, b) => a.createdAt - b.createdAt) : []),
    [data, now],
  );
  const running = useMemo(() => (data ? [...friends, ...poolSessions(data, now)] : []), [data, friends, now]);
  const borrowed = useMemo(() => (data ? data.borrowedGrants.map((b) => toBorrowed(b, now, data.usingGrants)) : []), [data, now]);

  // An agent may have tested or installed something since the last look.
  const { load } = setup;
  useEffect(() => {
    if (open) load().catch(() => {});
  }, [open, load]);

  // Pasting a code anywhere on the board is enough to redeem it.
  useEffect(() => {
    const paste = (event: ClipboardEvent) => {
      if (event.target instanceof Element && event.target.closest("input, textarea, dialog")) return;
      if (document.querySelector("dialog[open]")) return;
      const text = event.clipboardData?.getData("text") ?? "";
      if (holdsCode(text)) setOpen({ sheet: "redeem", code: text });
    };
    window.addEventListener("paste", paste);
    return () => window.removeEventListener("paste", paste);
  }, []);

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
            <button type="button" className="btn solid" onClick={() => void refresh()}>
              Try again
            </button>
            <AgentPrompt goal="both" problem={offline} onError={setError} />
          </>
        ) : (
          <p className="muted">Starting TokenShare</p>
        )}
      </main>
    );
  }

  const close = () => setOpen(null);

  /** For actions on the board, where a failure shows as a message at the bottom. */
  async function attempt(action: () => Promise<unknown>) {
    try {
      await action();
      setError(null);
    } catch (reason) {
      setError(explain(reason));
    }
    await refresh();
  }

  const lending = lendingDraft ?? data.lendingEnabled;
  async function setLending(enabled: boolean) {
    setLendingDraft(enabled);
    await attempt(() => api.setLending(enabled));
    setLendingDraft(null);
  }

  const contribute: Contribute = async (input) => {
    const provider = data.localProviders.find((p) => p.id === input.localProviderId);
    if (!provider) throw new Error("That tool isn't set up on this computer any more.");
    const find = (from: typeof data) =>
      ownShares(from.squads.find((s) => s.id === input.squadId), from.nodeId, provider.displayName, input.planShare?.window ?? null, Date.now());

    if (!setup.state(provider).ready) {
      // The add-on is a big download, so it is never started by a quick tap.
      if (setup.needsDownload(provider.id) || !(await setup.prepare(provider.id))) {
        throw new Error(`${provider.displayName} isn't ready to share yet. Open Settings and press Set up and test.`);
      }
    }
    const before = find(data);
    await api.contribute(input);
    const fresh = await refresh();
    // It either made a new share or grew one that ends at the same time.
    const size = (s: PoolShare) => s.planShare?.percent ?? s.maxCostUsd ?? 0;
    const after = fresh && find(fresh).find((s) => !before.some((b) => b.grantId === s.grantId && size(b) === size(s)));
    const grown = before.find((b) => b.grantId === after?.grantId);
    // Taking back a share that is already in use would also forget what was used.
    if (!after || (grown && grown.usedPercent > 0)) return null;
    return async () => {
      await api.takeBack(input.squadId, after.grantId);
      if (grown) {
        const secs = grown.expiresAt ? Math.max(1, Math.round((Date.parse(grown.expiresAt) - Date.now()) / 1000)) : 0;
        const ends = secs ? ({ kind: "after", secs } as const) : ({ kind: "never" } as const);
        await api.contribute({ ...input, planShare: grown.planShare ?? null, usd: grown.planShare ? null : (grown.maxCostUsd ?? null), ends });
      }
      await refresh();
    };
  };

  async function createSquad(name: string) {
    const made = await api.createSquad(name);
    await refresh();
    setSquadId(made.id);
    setOpen({ sheet: "squad" });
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
    await api.setProfile(name, data?.lenderRemainingPct ?? null);
    await refresh();
    if (next === "setup") return setOpen({ sheet: "setup" });
    finishSetup();
    if (next !== "home") setOpen({ sheet: next });
  }

  function finishSetup() {
    try {
      localStorage.setItem(SETUP_KEY, "1");
    } catch {
      /* Setup shows again next time. */
    }
    setSetupDone(true);
  }

  // Sample data goes straight to the board it is there to show.
  const empty = !data.issuedGrants.length && !data.borrowedGrants.length && !data.squads.length;
  const firstRun = !setupDone && (inDesktopApp || empty);
  const squad = data.squads.find((s) => s.id === squadId) ?? data.squads[0];
  const shown = open?.sheet === "borrowed" ? borrowed.find((b) => b.id === open.id) : undefined;
  const portProblem = data.portProblem ? `${data.portProblem} Tools from friends won't work in T3 Code until it's free.` : null;
  const message = error ?? portProblem ?? (offline ? `These numbers may be old. ${offline}` : null);

  return (
    <div className="app">
      <header className="bar">
        <h1>TokenShare</h1>
        <span className="bar-note">{inDesktopApp ? "" : "Sample data"}</span>
        {!firstRun && (
          <>
            <button type="button" className="btn icon" aria-label="Refresh everything now" title="Refresh everything now" disabled={checking} onClick={() => void checkNow()}>
              <RefreshCw size={15} className={checking ? "spin" : ""} aria-hidden="true" />
            </button>
            <button type="button" className="switch" role="switch" aria-checked={lending} aria-label="Sharing" title="Pausing stops everyone from using your plans. Their codes keep." onClick={() => void setLending(!lending)}>
              <span>{lending ? "Sharing on" : "Sharing paused"}</span>
              <i aria-hidden="true" />
            </button>
            <button type="button" className="btn icon" aria-label="Settings" title="Settings" onClick={() => setOpen({ sheet: "settings" })}>
              <Settings size={16} aria-hidden="true" />
            </button>
            <button type="button" className="btn" onClick={() => setOpen({ sheet: "redeem" })}>
              Enter a code
            </button>
            <button type="button" className="btn solid" onClick={() => setOpen({ sheet: "share" })}>
              Share with a friend
            </button>
          </>
        )}
      </header>

      {firstRun ? (
        <Welcome data={data} setup={setup} onNext={leaveWelcome} />
      ) : (
        <main className="scroll">
          <div className="board">
            <QuotaTile data={data} now={now} onSave={(value) => attempt(() => api.setProfile(data.displayName, value))} />
            <SquadTile
              data={data}
              squad={squad}
              now={now}
              onPick={setSquadId}
              onContribute={contribute}
              onCreate={createSquad}
              onJoin={() => setOpen({ sheet: "redeem" })}
              onOpen={() => setOpen({ sheet: "squad" })}
              onError={setError}
            />
            <FriendsTile
              friends={friends}
              front={front}
              now={now}
              onFront={setFront}
              onRevoke={(friend) => attempt(() => api.revokeGrant(friend.id))}
              onShare={() => setOpen({ sheet: "share" })}
              onSeeAll={() => setOpen({ sheet: "friends" })}
              onError={setError}
            />
            <LiveTile friends={running} history={history} lending={lending} now={now} onLending={(enabled) => void setLending(enabled)} />
            <BorrowedTiles borrowed={borrowed} now={now} onOpen={(id) => setOpen({ sheet: "borrowed", id })} onRedeem={() => setOpen({ sheet: "redeem" })} />
            <LentTile friends={friends} />
            <ResetsTile data={data} friends={friends} borrowed={borrowed} now={now} />
            <LedgerTile members={data.leaderboard} nodeId={data.nodeId} />
          </div>
        </main>
      )}

      {open?.sheet === "setup" && (
        <SetupSheet
          tools={data.localProviders.filter((p) => p.enabled)}
          setup={setup}
          onClose={close}
          onShare={() => {
            finishSetup();
            setOpen({ sheet: "share" });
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
            setOpen({ sheet: "squad" });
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
          onJoin={() => setOpen({ sheet: "redeem" })}
          onClose={close}
        />
      )}
      {open?.sheet === "settings" && (
        <SettingsSheet
          data={data}
          setup={setup}
          onClose={close}
          onSaveName={async (name) => {
            await api.setProfile(name, data.lenderRemainingPct ?? null);
            await refresh();
          }}
          onSaveTool={async (input) => {
            await api.addProvider(input);
            await Promise.all([refresh(), setup.load()]);
          }}
        />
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

      <div role="alert">
        {message && (
          <div className="toast">
            <span>{message}</span>
            {agentCanHelp(message) && <AgentPrompt goal="both" problem={message} onError={setError} />}
            {(error || !portProblem) && (
              <button type="button" className="btn" onClick={() => (error ? setError(null) : void refresh())}>
                {error ? "Dismiss" : "Try again"}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
