import type { AppUpdate } from "../lib/useUpdate";
import type { UpdateOffer } from "../types";
import { Problem, Sheet } from "./ui";

export function UpdateSheet({
  update,
  offer,
  working,
  onClose,
}: {
  update: AppUpdate;
  offer: UpdateOffer;
  /** Friends using this computer right now. */
  working: number;
  onClose: () => void;
}) {
  const inApp = offer.install === "app";
  const progress = update.installing && inApp ? update.progress : null;
  const percent = progress?.percent ?? null;
  const stageText =
    progress?.stage === "installing"
      ? "Installing update… TokenShare will close and reopen in about 30 seconds."
      : progress?.stage === "downloading"
        ? percent !== null
          ? `Downloading update… ${percent}%`
          : "Downloading update…"
        : "Preparing update…";
  const buttonText = !inApp
    ? "Open download page"
    : !update.installing
      ? working > 0
        ? "Update anyway"
        : "Update and restart"
      : progress?.stage === "installing"
        ? "Installing…"
        : percent !== null
          ? `Downloading ${percent}%`
          : "Downloading…";
  return (
    <Sheet title="Update TokenShare" small locked={update.installing} onClose={onClose}>
      <h2>Update to {offer.version}</h2>
      <p>
        {inApp
          ? "TokenShare downloads the update, closes, installs it and opens again."
          : "TokenShare can't install updates itself on a Mac. Download the new .dmg from the release page, quit TokenShare and replace it in Applications."}{" "}
        Your squads, codes and settings stay as they are.
      </p>
      <p className="mt-3">
        {working > 0
          ? `${working === 1 ? "A friend is" : `${working} friends are`} using your tools right now. ${inApp ? "Updating" : "Quitting"} stops their work.`
          : "If you're using a friend's tool in T3 Code, let it finish first."}
      </p>
      {update.installing && inApp && (
        <div className="update-progress" role="status" aria-live="polite">
          <div className="update-progress-row">
            <span>{stageText}</span>
            {percent !== null && <span>{percent}%</span>}
          </div>
          <div
            className={`progress${percent === null ? " indeterminate" : ""}`}
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent ?? undefined}
          >
            <i style={percent !== null ? { width: `${percent}%` } : undefined} />
          </div>
        </div>
      )}
      <Problem>{update.problem}</Problem>
      <div className="actions">
        <button type="button" className="btn" disabled={update.installing} onClick={onClose}>
          Not now
        </button>
        <button type="button" className="btn solid" disabled={update.installing} onClick={() => void update.install()}>
          {buttonText}
        </button>
      </div>
    </Sheet>
  );
}
