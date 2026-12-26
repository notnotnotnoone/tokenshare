import { useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, X } from "lucide-react";
import { api } from "../lib/api";
import type { ChatPicture } from "../types";

/** Pictures already loaded, the ones looked at last. */
const loaded = new Map<string, Promise<string>>();
const KEEP = 40;

function load(chatId: string, id: string): Promise<string> {
  const key = `${chatId}/${id}`;
  const known = loaded.get(key);
  loaded.delete(key);
  const source =
    known ??
    api.chatPicture(chatId, id).then(({ type, data }) => {
      if (!/^image\/[a-z+-]+$/.test(type)) throw new Error("Not a picture");
      // Inside an img nothing in it can run, not even in an SVG.
      return `data:${type};base64,${data}`;
    });
  if (!known) source.catch(() => loaded.delete(key));
  loaded.set(key, source);
  for (const old of loaded.keys()) {
    if (loaded.size <= KEEP) break;
    loaded.delete(old);
  }
  return source;
}

function usePicture(chatId: string, id: string): { source: string | null; failed: boolean; fail: () => void } {
  const [state, setState] = useState<{ id: string; source: string | null; failed: boolean }>({ id, source: null, failed: false });
  useEffect(() => {
    let alive = true;
    load(chatId, id).then(
      (source) => alive && setState({ id, source, failed: false }),
      () => alive && setState({ id, source: null, failed: true }),
    );
    return () => {
      alive = false;
    };
  }, [chatId, id]);
  const mine = state.id === id;
  return { source: mine ? state.source : null, failed: mine && state.failed, fail: () => setState({ id, source: null, failed: true }) };
}

function Thumb({ chatId, picture, label, onOpen }: { chatId: string; picture: ChatPicture; label: string; onOpen: () => void }) {
  const { source, failed, fail } = usePicture(chatId, picture.id);
  return (
    <button type="button" className="chat-thumb" aria-label={failed ? `${label}, couldn't be shown` : label} disabled={!source} onClick={onOpen}>
      {source && <img src={source} alt="" draggable={false} onError={fail} />}
      {failed && <span>Can't show it</span>}
    </button>
  );
}

/** A row of small pictures. One opens large, with the arrow keys going through the rest. */
export function Pictures({ chatId, pictures }: { chatId: string; pictures: ChatPicture[] }) {
  const [open, setOpen] = useState<number | null>(null);
  if (!pictures.length) return null;
  const name = (i: number) => (pictures.length > 1 ? `Picture ${i + 1} of ${pictures.length}` : "Picture");
  return (
    <>
      <div className="chat-thumbs">
        {pictures.map((picture, i) => (
          <Thumb key={picture.id} chatId={chatId} picture={picture} label={name(i)} onOpen={() => setOpen(i)} />
        ))}
      </div>
      {open !== null && pictures[open] && <Large chatId={chatId} picture={pictures[open]} at={open} count={pictures.length} label={name(open)} onMove={setOpen} onClose={() => setOpen(null)} />}
    </>
  );
}

function Large({ chatId, picture, at, count, label, onMove, onClose }: { chatId: string; picture: ChatPicture; at: number; count: number; label: string; onMove: (to: number) => void; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const { source, failed, fail } = usePicture(chatId, picture.id);
  useEffect(() => {
    const dialog = ref.current;
    const opener = document.activeElement;
    dialog?.showModal();
    return () => {
      dialog?.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);
  const move = (by: number) => onMove(Math.max(0, Math.min(count - 1, at + by)));
  return (
    <dialog
      ref={ref}
      className="chat-large"
      aria-label={label}
      onCancel={(event) => {
        event.preventDefault();
        // The sheet under it stays open.
        event.stopPropagation();
        onClose();
      }}
      onMouseDown={(event) => {
        event.stopPropagation();
        if (!(event.target instanceof Element) || !event.target.closest("img, button")) onClose();
      }}
      onKeyDown={(event) => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        move(event.key === "ArrowLeft" ? -1 : 1);
      }}
    >
      <div className="chat-large-stage">{failed ? <p>This picture couldn't be shown.</p> : source && <img src={source} alt={label} onError={fail} />}</div>
      {/* aria-disabled, so focus stays on the button at either end. */}
      {count > 1 && (
        <div className="chat-large-bar">
          <button type="button" className="btn icon" aria-label="Previous picture" aria-disabled={at === 0} onClick={() => move(-1)}>
            <ChevronLeft size={17} aria-hidden="true" />
          </button>
          <span className="fig" aria-live="polite">
            {at + 1} of {count}
          </span>
          <button type="button" className="btn icon" aria-label="Next picture" aria-disabled={at === count - 1} onClick={() => move(1)}>
            <ChevronRight size={17} aria-hidden="true" />
          </button>
        </div>
      )}
      <button type="button" className="btn icon chat-large-close" aria-label="Close picture" onClick={onClose}>
        <X size={17} aria-hidden="true" />
      </button>
    </dialog>
  );
}
