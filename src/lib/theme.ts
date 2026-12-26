// Light, dark, or whatever the computer uses. What is showing is on <html data-theme>, for the CSS.
import { useSyncExternalStore } from "react";
import { api, inDesktopApp } from "./api";

export type ThemeChoice = "system" | "light" | "dark";

const KEY = "tokenshare.theme";
const system = typeof matchMedia === "undefined" ? null : matchMedia("(prefers-color-scheme: dark)");
const listeners = new Set<() => void>();

function saved(): ThemeChoice {
  try {
    const value = localStorage.getItem(KEY);
    return value === "light" || value === "dark" ? value : "system";
  } catch {
    return "system";
  }
}

let choice: ThemeChoice = saved();

export const isDark = () => choice === "dark" || (choice === "system" && !!system?.matches);

/** Calls back when the page turns light or dark. Returns what stops it. */
export function onThemeChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

function show(): void {
  const next = isDark() ? "dark" : "light";
  const changed = document.documentElement.dataset.theme !== next;
  document.documentElement.dataset.theme = next;
  if (changed) for (const listener of [...listeners]) listener();
}

// The window's own frame follows too. The page is right without it, so a failure is no reason to stop.
const tellWindow = () => {
  if (inDesktopApp) void api.setTheme(choice).catch(() => {});
};

/** Run once, before anything is drawn. */
export function startTheme(): void {
  show();
  system?.addEventListener("change", show);
  tellWindow();
}

export function setTheme(next: ThemeChoice): void {
  choice = next;
  try {
    localStorage.setItem(KEY, next);
  } catch {
    // It lasts until the window closes.
  }
  show();
  for (const listener of [...listeners]) listener();
  tellWindow();
}

export const useTheme = (): ThemeChoice => useSyncExternalStore(onThemeChange, () => choice);
