import { useEffect, useMemo, useState, type CSSProperties } from "react";
import { RefreshCw } from "lucide-react";
import { Backdrop, type Band } from "./components/Backdrop";
import { BorrowedSheet, BorrowedTiles } from "./components/BorrowedTiles";
import { FriendsSheet, FriendsTile } from "./components/FriendsTile";
import { Drops, Glass } from "./components/Glass";
import { LedgerTile } from "./components/LedgerTile";
import { LiveTile } from "./components/LiveTile";
import { QuotaTile } from "./components/QuotaTile";
import { RedeemSheet } from "./components/RedeemSheet";
import { SettingsSheet } from "./components/SettingsSheet";
import { SetupSheet } from "./components/SetupSheet";
import { ShareSheet } from "./components/ShareSheet";
import { LentTile, ResetsTile } from "./components/SpendTiles";
import { Welcome, type WelcomeNext } from "./components/Welcome";
import { api, explain, inDesktopApp } from "./lib/api";
import { startGlass } from "./lib/glass";
import { colorName, toBorrowed, toFriend } from "./lib/model";
import { useDashboard } from "./lib/useDashboard";
import { useSetup } from "./lib/useSetup";

type Open = { sheet: "setup" | "share" | "redeem" | "settings" | "friends" } | { sheet: "borrowed"; id: string } | null;

const SETUP_KEY = "tokenshare.setup-done";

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
  const [front, setFront] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [scrolled, setScrolled] = useState(false);
  const [lendingDraft, setLendingDraft] = useState<boolean | null>(null);
  const [setupDone, setSetupDone] = useState(setupWasDone);

  const friends = useMemo(
    () => (data ? data.issuedGrants.map((g) => toFriend(g, data, now)).sort((a, b) => a.createdAt - b.createdAt) : []),
    [data, now],
  );
  const bands = useMemo<Band[]>(() => {
    const used = friends.filter((f) => !f.revoked);
    const spent = used.reduce((sum, f) => sum + f.spent, 0);
    return [
      { color: "you", weight: 1 },
      ...used
        .sort((a, b) => b.spent - a.spent)
        .slice(0, 5)
        // Rounded, so the picture behind the board does not shift with every cent.
        .map((f) => ({ color: colorName(f.name), weight: 0.6 + Math.round((spent ? f.spent / spent : 0) * 10) / 10 })),
    ];
  }, [friends]);
  const borrowed = useMemo(() => (data ? data.borrowedGrants.map((b) => toBorrowed(b, now)) : []), [data, now]);

  useEffect(startGlass, []);

  if (!data) {
    return (
      <main className="waiting">
        {offline ? (
          <>
            <p className="text-(length:--lead)" style={{ fontWeight: 600 }}>
              TokenShare isn't answering
            </p>
            <p className="muted max-w-[46ch]" role="alert">
              {offline}
            </p>
            <button type="button" className="btn solid" onClick={() => void refresh()}>
              Try again
            </button>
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

  async function revoke(id: string) {
    await api.revokeGrant(id);
    await refresh();
  }

  async function checkNow() {
    setChecking(true);
    await attempt(api.syncPeers);
    setChecking(false);
  }

  async function finishSetup(name: string, remaining: number | null, next: WelcomeNext) {
    await api.setProfile(name, remaining);
    await refresh();
    try {
      localStorage.setItem(SETUP_KEY, "1");
    } catch {
      /* Setup shows again next time if nothing has been shared by then. */
    }
    setSetupDone(true);
    if (next !== "home") setOpen({ sheet: next });
  }

  const firstRun = !setupDone && !data.issuedGrants.length && !data.borrowedGrants.length;
  const shown = open?.sheet === "borrowed" ? borrowed.find((b) => b.id === open.id) : undefined;
  const message = error ?? (offline ? `These numbers may be old. ${offline}` : null);

  return (
    <div className="app">
      <Backdrop bands={bands} />
      <header className="bar">
        <Drops>
          <div className="brand">
            <h1>TokenShare</h1>
            {!inDesktopApp && <span>Sample data</span>}
          </div>
        </Drops>
        {!firstRun && (
          <div className="bar-group">
            <Drops>
              <button type="button" className="btn icon" aria-label="Refresh everything now" title="Refresh everything now" disabled={checking} onClick={() => void checkNow()}>
                <RefreshCw size={15} className={checking ? "spin" : ""} aria-hidden="true" />
              </button>
              <button type="button" className="switch" role="switch" aria-checked={lending} aria-label="Lending" onClick={() => void setLending(!lending)}>
                <span>{lending ? "Lending on" : "Lending paused"}</span>
                <i aria-hidden="true" />
              </button>
              <button type="button" className="btn" onClick={() => setOpen({ sheet: "settings" })}>
                Settings
              </button>
              <button type="button" className="btn" onClick={() => setOpen({ sheet: "redeem" })}>
                Redeem a code
              </button>
            </Drops>
            <button type="button" className="btn solid" onClick={() => setOpen({ sheet: "share" })}>
              Share with a friend
            </button>
          </div>
        )}
      </header>
      <div className="edge" data-shown={scrolled || undefined} aria-hidden="true">
        {[1.5, 4, 10].map((soft, i) => (
          <i key={soft} style={{ "--soft": `${soft}px`, "--from": `${60 - i * 24}%`, "--to": `${100 - i * 22}%` } as CSSProperties} />
        ))}
      </div>

      {firstRun ? (
        <Welcome data={data} onDone={finishSetup} />
      ) : (
        <main className="scroll" onScroll={(event) => event.target === event.currentTarget && setScrolled(event.currentTarget.scrollTop > 2)}>
          <div className="board">
            <QuotaTile data={data} now={now} onSave={(value) => attempt(() => api.setProfile(data.displayName, value))} />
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
            <LiveTile friends={friends} history={history} lending={lending} now={now} onLending={(enabled) => void setLending(enabled)} />
            <LentTile friends={friends} />
            <ResetsTile data={data} friends={friends} borrowed={borrowed} now={now} />
            <LedgerTile members={data.leaderboard} nodeId={data.nodeId} />
            <BorrowedTiles borrowed={borrowed} now={now} onOpen={(id) => setOpen({ sheet: "borrowed", id })} onRedeem={() => setOpen({ sheet: "redeem" })} />
          </div>
        </main>
      )}

      {open?.sheet === "setup" && (
        <SetupSheet tools={data.localProviders.filter((p) => p.enabled)} setup={setup} onClose={close} onShare={() => setOpen({ sheet: "share" })} />
      )}
      {open?.sheet === "share" && (
        <ShareSheet
          providers={data.localProviders}
          setup={setup}
          onClose={close}
          onCreate={async (input) => {
            const { grant, ticketCode } = await api.createGrant(input);
            setFront(grant.id);
            await refresh();
            return ticketCode;
          }}
        />
      )}
      {open?.sheet === "redeem" && (
        <RedeemSheet
          quotasUrl={data.quotasUrl}
          onClose={close}
          onRedeem={async (code, addToT3) => {
            const added = await api.acceptCode(code, addToT3);
            await refresh();
            return added;
          }}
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
            <Glass kind="panel" />
            <span>{message}</span>
            <button type="button" className="btn" onClick={() => (error ? setError(null) : void refresh())}>
              {error ? "Dismiss" : "Try again"}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
