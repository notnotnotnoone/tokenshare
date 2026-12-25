import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { AlertCircle } from "lucide-react";
import { api, explain, type AgentPromptInput } from "../lib/api";
import type { Limit } from "../lib/model";

export function Line({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="line">
      <span>{label}</span>
      <span className="fig">{children}</span>
    </div>
  );
}

export function Avatar({ name, color }: { name: string; color: CSSProperties }) {
  return (
    <span className="avatar" style={color} aria-hidden="true">
      {(Array.from(name.trim())[0] ?? "?").toUpperCase()}
    </span>
  );
}

/** One mark per dollar where that stays readable, otherwise twenty equal parts. */
export function Units({ limit }: { limit: Limit }) {
  if (limit.kind === "open") return null;
  const perDollar = limit.kind === "usd" && Number.isInteger(limit.cap) && limit.cap >= 5 && limit.cap <= 20;
  const count = perDollar ? limit.cap : 20;
  const left = (limit.left / limit.cap) * count;
  return (
    <span className="units" aria-hidden="true">
      {Array.from({ length: count }, (_, i) => (
        <i key={i} style={{ "--w": `${Math.max(0, Math.min(1, left - i)) * 100}%` } as CSSProperties} />
      ))}
    </span>
  );
}

interface OptionsProps<T extends string | number> {
  label: string;
  value: T;
  options: { value: T; label: string }[];
  onChange: (value: T) => void;
  className?: string;
}

export function Options<T extends string | number>({ label, value, options, onChange, className = "options" }: OptionsProps<T>) {
  return (
    <div className={className} role="group" aria-label={label}>
      {options.map((option) => (
        <button key={option.value} type="button" aria-pressed={option.value === value} onClick={() => onChange(option.value)}>
          {option.label}
        </button>
      ))}
    </div>
  );
}

/** Copies text that may need fetching first, and says so on the button. */
export function CopyButton({
  text,
  children,
  className = "btn",
  onError,
}: {
  text: string | (() => Promise<string>);
  children: ReactNode;
  className?: string;
  onError: (message: string) => void;
}) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  async function copy() {
    let failure: unknown;
    try {
      if (typeof text === "string") {
        await navigator.clipboard.writeText(text);
      } else {
        // Started right on the click, because a slow answer would outlast the browser's permission to copy.
        const blob = text().then(
          (value) => new Blob([value], { type: "text/plain" }),
          (error: unknown) => {
            failure = error;
            throw error;
          },
        );
        await navigator.clipboard.write([new ClipboardItem({ "text/plain": blob })]);
      }
    } catch {
      return onError(failure ? explain(failure) : "Couldn't reach the clipboard. Click the window and try again.");
    }
    setCopied(true);
    clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(false), 1600);
  }

  return (
    <button type="button" className={className} onClick={() => void copy()}>
      <span aria-live="polite">{copied ? "Copied" : children}</span>
    </button>
  );
}

/** Hands the problem, and what TokenShare knows about it, to whichever agent the user has. */
export function AgentPrompt({ className, onError, ...about }: AgentPromptInput & { className?: string; onError: (message: string) => void }) {
  return (
    <CopyButton text={() => api.agentPrompt(about)} className={className} onError={onError}>
      Copy prompt for agent
    </CopyButton>
  );
}

export function Problem({ children }: { children: ReactNode }) {
  return (
    <div role="alert">
      {children && (
        <p className="problem">
          <AlertCircle size={16} aria-hidden="true" />
          <span>{children}</span>
        </p>
      )}
    </div>
  );
}

export function Sheet({
  title,
  small,
  split,
  onClose,
  children,
}: {
  title: string;
  small?: boolean;
  split?: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    const opener = document.activeElement;
    dialog.showModal();
    dialog.querySelector<HTMLElement>("[data-first]")?.focus();
    return () => {
      dialog.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);

  return (
    <dialog
      ref={ref}
      className={`sheet on-glass ${small ? "small" : ""}`}
      aria-label={title}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className={`sheet-body ${split ? "split" : ""}`}>{children}</div>
    </dialog>
  );
}
