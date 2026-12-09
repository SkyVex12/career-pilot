import { useCallback, useEffect, useSyncExternalStore } from "react";
import type { AnswerStyle, ResponseLength } from "@copilot/protocol";
import { api } from "./api";
import { LAYOUT_KEY, TEXT_SCALE_KEY, loadLayout, loadTextScale, savePref, stepScale, type OverlayLayout } from "./transcript";

export const PREFERENCE_EVENT = "copilot:preferences";
export const READING_COLORS = [["theme", "Theme"], ["blue", "Blue"], ["green", "Green"], ["amber", "Amber"]] as const;
type ReadingColor = typeof READING_COLORS[number][0];
const ANSWER_STYLE_KEY = "copilot.answerStyle";
const RESPONSE_LENGTH_KEY = "copilot.responseLength";
const LIVE_ANSWERS_KEY = "copilot.liveAnswers";
export type SessionAnswers = { style: AnswerStyle; length: ResponseLength };
export function saveSessionAnswers(sessionId: string, answers: SessionAnswers) {
  savePref(LIVE_ANSWERS_KEY, JSON.stringify({ sessionId, ...answers }));
}
function sessionAnswers(sessionId?: string | null): SessionAnswers | null {
  if (!sessionId) return null;
  try {
    const saved = JSON.parse(localStorage.getItem(LIVE_ANSWERS_KEY) ?? "null");
    if (saved?.sessionId === sessionId && (saved.style === "paragraph" || saved.style === "bullets")
      && (saved.length === "default" || saved.length === "concise" || saved.length === "detailed")) return saved;
  } catch { /* The default preferences still work if storage is unavailable. */ }
  return null;
}
export const RESPONSE_LENGTHS = [["default", "Default"], ["concise", "Concise"], ["detailed", "Detailed"]] as const;
function subscribe(notify: () => void) {
  window.addEventListener("storage", notify);
  window.addEventListener(PREFERENCE_EVENT, notify);
  return () => { window.removeEventListener("storage", notify); window.removeEventListener(PREFERENCE_EVENT, notify); };
}

/** One reading preference across components, windows and History replay. */
export function useViewPrefs() {
  const textScale = useSyncExternalStore(subscribe, loadTextScale);
  const layout = useSyncExternalStore(subscribe, loadLayout);
  const stepText = useCallback((steps: number) => savePref(TEXT_SCALE_KEY, String(steps === 0 ? 1 : stepScale(loadTextScale(), steps))), []);
  const setLayout = useCallback((value: OverlayLayout) => savePref(LAYOUT_KEY, value), []);
  return { textScale, layout, stepText, setLayout };
}
export type ViewPrefs = ReturnType<typeof useViewPrefs>;

const TEXT_COLOR_KEY = "overlay.answerTextColor";
const HIGHLIGHT_KEY = "overlay.answerHighlight";
const CONTRAST_KEY = "overlay.highContrast";

function loadReadingColor(key: string): ReadingColor {
  try {
    const saved = localStorage.getItem(key);
    return READING_COLORS.find(([color]) => color === saved)?.[0] ?? "theme";
  } catch { return "theme"; }
}
const loadTextColor = () => loadReadingColor(TEXT_COLOR_KEY);
const loadHighlight = () => loadReadingColor(HIGHLIGHT_KEY);
function loadHighContrast() {
  try { return localStorage.getItem(CONTRAST_KEY) === "true"; } catch { return false; }
}

export function useAnswerAppearance() {
  const text = useSyncExternalStore(subscribe, loadTextColor);
  const highlight = useSyncExternalStore(subscribe, loadHighlight);
  const contrast = useSyncExternalStore(subscribe, loadHighContrast);
  return {
    text, highlight, contrast,
    setText: (color: ReadingColor) => savePref(TEXT_COLOR_KEY, color),
    setHighlight: (color: ReadingColor) => savePref(HIGHLIGHT_KEY, color),
    setContrast: (on: boolean) => savePref(CONTRAST_KEY, String(on)),
    attributes: { "data-answer-text": text, "data-answer-highlight": highlight, "data-high-contrast": contrast || undefined },
  };
}

function loadAnswerStyle(): AnswerStyle {
  try { return localStorage.getItem(ANSWER_STYLE_KEY) === "paragraph" ? "paragraph" : "bullets"; }
  catch { return "bullets"; }
}
function loadResponseLength(): ResponseLength {
  try { const value = localStorage.getItem(RESPONSE_LENGTH_KEY); return value === "concise" || value === "detailed" ? value : "default"; }
  catch { return "default"; }
}
let answerPreferenceChange: Promise<void> = Promise.resolve();
function changeAnswerPreference(running: boolean, key: string, value: AnswerStyle | ResponseLength, sessionId?: string | null) {
  const apply = async () => {
    // Read the other setting inside the lock, so two windows cannot overwrite a newer choice.
    const live = running ? sessionAnswers(sessionId) : null;
    const style = key === ANSWER_STYLE_KEY ? value as AnswerStyle : live?.style ?? loadAnswerStyle();
    const length = key === RESPONSE_LENGTH_KEY ? value as ResponseLength : live?.length ?? loadResponseLength();
    if (running) await api.setAnswerStyle(style, length);
    if (sessionId && live) saveSessionAnswers(sessionId, { style, length });
    else savePref(key, value);
  };
  const change = () => navigator.locks ? navigator.locks.request("copilot.answerPreferences", apply) : apply();
  const pending = answerPreferenceChange.then(change, change);
  answerPreferenceChange = pending.catch(() => undefined);
  return pending;
}
export function useAnswerStyle(running: boolean, sessionId?: string | null) {
  const value = useSyncExternalStore(subscribe, () => (running && sessionAnswers(sessionId)?.style) || loadAnswerStyle());
  const change = useCallback((next: AnswerStyle) => changeAnswerPreference(running, ANSWER_STYLE_KEY, next, sessionId), [running, sessionId]);
  return [value, change] as const;
}
export function useResponseLength(running: boolean, sessionId?: string | null) {
  const value = useSyncExternalStore(subscribe, () => (running && sessionAnswers(sessionId)?.length) || loadResponseLength());
  const change = useCallback((next: ResponseLength) => changeAnswerPreference(running, RESPONSE_LENGTH_KEY, next, sessionId), [running, sessionId]);
  return [value, change] as const;
}

/// The step Ctrl plus a key asks of the text size: +1, -1, 0 for the default, or null.
export function textKeyStep(e: { key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean }): number | null {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return null;
  if (e.key === "=" || e.key === "+") return 1;
  if (e.key === "-" || e.key === "_") return -1;
  if (e.key === "0") return 0;
  return null;
}

/** Install once in each window root, so keyboard and menu controls share the same value. */
export function useTextScaleKeys(stepText: (steps: number) => void) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const steps = textKeyStep(event);
      if (steps === null || event.defaultPrevented) return;
      event.preventDefault();
      stepText(steps);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [stepText]);
}
