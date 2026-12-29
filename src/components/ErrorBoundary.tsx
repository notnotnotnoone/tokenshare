import { Component, type ErrorInfo, type ReactNode } from "react";
import { clientLog } from "../lib/log";

const log = clientLog("react");

interface State {
  error: Error | null;
}

/** Catches render errors, logs the full stack to client.log, and offers a reload instead of a blank window. */
export class ErrorBoundary extends Component<{ children: ReactNode }, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    log.error("Render error", { componentStack: info.componentStack?.replace(/\s+/g, " ").trim().slice(0, 600) }, error);
  }

  render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <main className="waiting">
        <p className="text-base" style={{ fontWeight: 600 }}>
          TokenShare's window hit an error
        </p>
        <p className="muted max-w-[52ch]" role="alert">
          {error.message || "Something went wrong while drawing the window."}
        </p>
        <p className="muted text-[12px]">Details were saved to TokenShare's logs/client.log.</p>
        <button type="button" className="btn solid" onClick={() => window.location.reload()}>
          Reload window
        </button>
      </main>
    );
  }
}
