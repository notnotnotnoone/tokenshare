import { useRef } from "react";
import { usePolled } from "../activity/poll";
import { api } from "../lib/api";
import type { ChatPage } from "../types";

const LIVE_MS = 1000;

/** What changed goes in the place it had, and what is new after it. */
export function takeIn(old: ChatPage, next: ChatPage): ChatPage {
  if (old.epoch !== next.epoch) return next;
  if (!next.items.length) return { ...next, items: old.items };
  const changed = new Map(next.items.map((item) => [item.id, item]));
  const items = old.items.map((item) => {
    const newer = changed.get(item.id);
    changed.delete(item.id);
    return newer ?? item;
  });
  return { ...next, items: [...items, ...changed.values()] };
}

/** A chat, kept up to date while it is open. Only what changed is sent each time. */
export function useChat(id: string) {
  const have = useRef<ChatPage | null>(null);
  return usePolled(
    id,
    async () => {
      const old = have.current?.chat.id === id ? have.current : null;
      const next = await api.chat(id, old?.epoch ?? null, old?.rev ?? 0);
      return (have.current = old ? takeIn(old, next) : next);
    },
    LIVE_MS,
  );
}
