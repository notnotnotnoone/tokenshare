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
  return (
    <Sheet title="Update TokenShare" small locked={update.installing} onClose={onClose}>
      <h2>Update to {offer.version}</h2>
      <p>
        {inApp
          ? "TokenShare downloads the update, closes, installs it and opens again."
          : "TokenShare can't install updates itself on a Mac. Download the new .dmg from the release page, quit TokenShare and replace it in Applications."}{" "}
        Your codes, friends and settings stay as they are.
      </p>
      <p className="mt-3">
        {working > 0
          ? `${working === 1 ? "A friend is" : `${working} friends are`} using your tools right now. ${inApp ? "Updating" : "Quitting"} stops their work.`
          : "If you're using a friend's tool in T3 Code, let it finish first."}
      </p>
      <Problem>{update.problem}</Problem>
      <div className="actions">
        <button type="button" className="btn" disabled={update.installing} onClick={onClose}>
          Not now
        </button>
        <button type="button" className="btn solid" disabled={update.installing} onClick={() => void update.install()}>
          {!inApp ? "Open download page" : update.installing ? "Downloading" : working > 0 ? "Update anyway" : "Update and restart"}
        </button>
      </div>
    </Sheet>
  );
}
