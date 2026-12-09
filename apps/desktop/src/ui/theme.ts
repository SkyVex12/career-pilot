// All desktop windows share appearance preferences through their origin's localStorage.
import { useSyncExternalStore } from "react";
import { accentPalette, DEFAULT_ACCENT, normalizeAccent } from "./accent";

export type ThemeChoice = "system" | "light" | "dark";
export const THEME_KEY = "copilot.theme";
export const ACCENT_KEY = "copilot.accent";
const APPEARANCE_CHANGED = "copilot:appearance";

function safeStorage(): Storage | null {
  try { return window.localStorage; }
  catch { return null; }
}

export function loadTheme(store: Pick<Storage, "getItem"> | null = safeStorage()): ThemeChoice {
  try {
    const value = store?.getItem(THEME_KEY);
    return value === "dark" || value === "light" ? value : "system";
  } catch { return "system"; }
}

export function loadAccent(store: Pick<Storage, "getItem"> | null = safeStorage()): string {
  try { return normalizeAccent(store?.getItem(ACCENT_KEY)) ?? DEFAULT_ACCENT; }
  catch { return DEFAULT_ACCENT; }
}

export function resolveTheme(choice: ThemeChoice, systemDark: boolean): "light" | "dark" {
  return choice === "system" ? (systemDark ? "dark" : "light") : choice;
}

// Retain the choice for this window when a private profile blocks browser storage.
let transientTheme: ThemeChoice | undefined;
let transientAccent: string | undefined;
const currentTheme = () => transientTheme ?? loadTheme();
const currentAccent = () => transientAccent ?? loadAccent();

export function applyTheme(choice: ThemeChoice = currentTheme()): void {
  const root = document.documentElement;
  const resolved = resolveTheme(choice, window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false);
  root.dataset.theme = resolved;
  const accent = currentAccent();
  const palette = accentPalette(accent, resolved);
  for (const [key, color] of Object.entries(palette)) {
    if (accent === DEFAULT_ACCENT) root.style.removeProperty(key);
    else root.style.setProperty(key, color);
  }
}

function onStoredAppearance(event: StorageEvent) {
  if (event.key !== null && event.key !== THEME_KEY && event.key !== ACCENT_KEY) return false;
  if (event.storageArea && event.storageArea !== safeStorage()) return false;
  if (event.key === null || event.key === THEME_KEY) transientTheme = undefined;
  if (event.key === null || event.key === ACCENT_KEY) transientAccent = undefined;
  return true;
}

/** Apply before React renders, and follow the OS, other windows, or a cleared preference. */
export function startTheme(): () => void {
  applyTheme();
  const media = window.matchMedia?.("(prefers-color-scheme: dark)");
  const update = () => applyTheme();
  const onStorage = (event: StorageEvent) => { if (onStoredAppearance(event)) update(); };
  media?.addEventListener?.("change", update);
  window.addEventListener("storage", onStorage);
  return () => {
    media?.removeEventListener?.("change", update);
    window.removeEventListener("storage", onStorage);
  };
}

function subscribe(listener: () => void) {
  const onStorage = (event: StorageEvent) => { if (onStoredAppearance(event)) listener(); };
  window.addEventListener("storage", onStorage);
  window.addEventListener(APPEARANCE_CHANGED, listener);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(APPEARANCE_CHANGED, listener);
  };
}

function changed() {
  applyTheme();
  window.dispatchEvent(new Event(APPEARANCE_CHANGED));
}

function setTheme(choice: ThemeChoice) {
  try {
    if (choice === "system") window.localStorage.removeItem(THEME_KEY);
    else window.localStorage.setItem(THEME_KEY, choice);
    transientTheme = undefined;
  } catch { transientTheme = choice; }
  changed();
}

export function setAccent(input: string): void {
  const color = normalizeAccent(input);
  if (!color) return;
  try {
    if (color === DEFAULT_ACCENT) window.localStorage.removeItem(ACCENT_KEY);
    else window.localStorage.setItem(ACCENT_KEY, color);
    transientAccent = undefined;
  } catch { transientAccent = color; }
  changed();
}

export function useTheme(): [ThemeChoice, (next: ThemeChoice) => void] {
  return [useSyncExternalStore(subscribe, currentTheme, currentTheme), setTheme];
}

export function useAccent(): [string, (next: string) => void] {
  return [useSyncExternalStore(subscribe, currentAccent, currentAccent), setAccent];
}
