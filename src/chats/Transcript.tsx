import { memo, useMemo, useState } from "react";
import { ChevronRight, FilePen, FileText, Globe, Search, SquareTerminal, Wrench, type LucideIcon } from "lucide-react";
import { clockText, dayLabel, startOfDay } from "../activity/dates";
import { endText, reasonLong, tookText } from "../lib/history";
import { usd } from "../lib/model";
import type { ChatDiff, ChatItem, StepKind } from "../types";
import { diffLines, type FileDiff } from "./diff";
import { Pictures } from "./Pictures";
import { blocksOf, type Span } from "./text";

type Of<K extends ChatItem["kind"]> = Extract<ChatItem, { kind: K }>;

const ICONS: Record<StepKind, LucideIcon> = { read: FileText, edit: FilePen, delete: FilePen, move: FilePen, search: Search, execute: SquareTerminal, think: Wrench, fetch: Globe, other: Wrench };

const Spans = ({ spans }: { spans: Span[] }) =>
  spans.map(({ kind, text }, i) => (kind === "code" ? <code key={i}>{text}</code> : kind === "bold" ? <b key={i}>{text}</b> : <span key={i}>{text}</span>));

const Said = memo(function Said({ text }: { text: string }) {
  const blocks = useMemo(() => blocksOf(text), [text]);
  return (
    <div className="chat-text">
      {blocks.map((block, i) => {
        if (block.kind === "code") {
          return (
            <pre key={i} tabIndex={0}>
              {block.text}
            </pre>
          );
        }
        if (block.kind === "list") {
          return (
            <ul key={i}>
              {block.items.map((item, n) => (
                <li key={n} style={{ paddingLeft: item.depth * 16 }}>
                  <span aria-hidden={item.mark === "•"}>{item.mark}</span>
                  <span>
                    <Spans spans={item.spans} />
                  </span>
                </li>
              ))}
            </ul>
          );
        }
        return (
          <p key={i} className={block.kind === "heading" ? "chat-heading" : undefined}>
            <Spans spans={block.spans} />
          </p>
        );
      })}
    </div>
  );
});

function Diff({ diff, change }: { diff: ChatDiff; change: FileDiff }) {
  return (
    <div className="chat-diff">
      <p className="chat-diff-name">
        <b>{diff.path}</b> <span className="muted">{diff.before === null ? "New file" : ""}</span>
      </p>
      <pre tabIndex={0} aria-label={`Changes in ${diff.path}`}>
        {change.lines.map(({ kind, text }, i) => (
          <span key={i} className={kind}>
            <i aria-hidden="true">{kind === "added" ? "+" : kind === "removed" ? "−" : ""}</i>
            {(kind === "added" || kind === "removed") && <span className="sr-only">{kind}: </span>}
            {text || " "}
          </span>
        ))}
      </pre>
    </div>
  );
}

/** What a step is about, and how it went, on one line. The rest is one click away. */
const Step = memo(function Step({ item, chatId, now }: { item: Of<"step">; chatId: string; now: number | null }) {
  const [picked, setPicked] = useState<boolean | null>(null);
  const changes = useMemo(() => item.diffs.map((diff) => diffLines(diff.before, diff.after)), [item.diffs]);
  const added = changes.reduce((sum, one) => sum + one.added, 0);
  const removed = changes.reduce((sum, one) => sum + one.removed, 0);
  const running = item.status === "running";
  const longCommand = item.command?.includes("\n") ?? false;
  const more = item.diffs.length > 0 || !!item.output || longCommand;
  // What failed is worth seeing right away.
  const open = more && (picked ?? (item.status === "failed" || (running && !!item.output)));
  const Icon = ICONS[item.what];
  const ms = running && now !== null ? now - item.at : item.ms;
  const line = (
    <>
      <Icon size={15} aria-hidden="true" />
      <span className="chat-step-title">
        <span>{item.title || (item.command ? "Run a command" : "Use a tool")}</span>
        {item.command && <code title={item.command}>{item.command.split("\n")[0]}</code>}
      </span>
      {(added > 0 || removed > 0) && (
        <span className="chat-count">
          <span className="sr-only">Lines added and removed: </span>+{added} −{removed}
        </span>
      )}
      {item.status === "failed" && <b>Failed</b>}
      {running && <b>Running</b>}
      <span className="chat-took">{ms !== null && ms >= 1000 ? tookText(ms) : ""}</span>
    </>
  );
  return (
    <div className="chat-step">
      {more ? (
        <button type="button" className="chat-step-line" aria-expanded={open} onClick={() => setPicked(!open)}>
          {line}
          <ChevronRight size={14} className="chat-turn" aria-hidden="true" />
        </button>
      ) : (
        <div className="chat-step-line">{line}</div>
      )}
      {open && (
        <div className="chat-step-more">
          {longCommand && <pre tabIndex={0}>{item.command}</pre>}
          {item.diffs.map((diff, i) => (
            <Diff key={i} diff={diff} change={changes[i]} />
          ))}
          {item.output && (
            <pre tabIndex={0} aria-label="What it said">
              {item.output}
            </pre>
          )}
        </div>
      )}
      <Pictures chatId={chatId} pictures={item.pictures} />
    </div>
  );
});

function Todo({ item }: { item: Of<"todo"> }) {
  const done = item.entries.filter((one) => one.status === "completed").length;
  return (
    <div className="chat-todo">
      <p>
        <b>Its plan</b>{" "}
        <span className="muted">
          {done} of {item.entries.length} done
        </span>
      </p>
      <ul>
        {item.entries.map(({ text, status }, i) => (
          <li key={i} className={status}>
            <span className="muted">{status === "completed" ? "Done" : status === "in_progress" ? "Now" : "Next"}</span>
            <span>{text}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Ended({ item }: { item: Of<"ended"> }) {
  const cut = item.end === "failed" || item.end === "stopped";
  const about = [cut ? reasonLong(item.why) : "", item.ms ? tookText(item.ms) : "", item.usd ? usd(item.usd) : ""];
  return (
    <p className="chat-ended">
      <b>{endText(item)}</b>
      <span className="muted">{about.filter(Boolean).join(" · ")}</span>
    </p>
  );
}

export function Transcript({ items, chatId, name, now, live }: { items: ChatItem[]; chatId: string; name: string; now: number; live: boolean }) {
  return items.map((item, i) => {
    const before = items[i - 1];
    const newDay = !before || startOfDay(before.at) !== startOfDay(item.at);
    return (
      <div key={item.id} className={`chat-item ${item.kind}`}>
        {newDay && <h3>{dayLabel(item.at, now)}</h3>}
        {item.kind === "asked" && (
          <div className="chat-asked">
            <p className="chat-who">
              <b>{name}</b> <span>{clockText(item.at)}</span>
            </p>
            {item.text && <Said text={item.text} />}
            {item.files.length > 0 && <p className="chat-files">With {item.files.join(", ")}</p>}
            <Pictures chatId={chatId} pictures={item.pictures} />
          </div>
        )}
        {item.kind === "said" && <Said text={item.text} />}
        {/* The clock only goes to the step that is counting, so the others don't draw again every second. */}
        {item.kind === "step" && <Step item={item} chatId={chatId} now={live && item.status === "running" ? now : null} />}
        {item.kind === "todo" && <Todo item={item} />}
        {item.kind === "ended" && <Ended item={item} />}
      </div>
    );
  });
}
