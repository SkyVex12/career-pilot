import { invoke } from "@tauri-apps/api/core";

export type UiFailureKind = "window_error" | "unhandled_rejection" | "render_error" | "window_load_failed" | "recording_error" | "agent_error";

function exceptionClass(error: unknown) {
  if (error instanceof TypeError) return "TypeError";
  if (error instanceof RangeError) return "RangeError";
  if (error instanceof ReferenceError) return "ReferenceError";
  if (error instanceof SyntaxError) return "SyntaxError";
  return error instanceof Error ? "Error" : "Other";
}

function sourcePosition(value: number | undefined) {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 && value <= 1_000_000 ? value : undefined;
}

// Repeated failures in a rendering loop must not saturate the native command queue.
const lastRecorded = new Map<UiFailureKind, number>();

export function recordUiFailure(kind: UiFailureKind, error?: unknown, position?: { line: number; column: number }) {
  if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return;
  const now = performance.now();
  if (now - (lastRecorded.get(kind) ?? -Infinity) < 1000) return;
  lastRecorded.set(kind, now);
  void invoke("record_ui_diagnostic", {
    kind, exceptionClass: exceptionClass(error),
    line: sourcePosition(position?.line), column: sourcePosition(position?.column),
  }).catch(() => {});
}

export function installUiDiagnostics() {
  function onError(event: Event) {
    if (event instanceof ErrorEvent) {
      // Only retain line/column for the app's own code. File names and messages can contain account data.
      let local = false;
      if (event.filename) {
        try {
          const script = new URL(event.filename);
          local = script.protocol === window.location.protocol && script.host === window.location.host;
        } catch { /* no app source */ }
      }
      recordUiFailure("window_error", event.error, local ? { line: event.lineno, column: event.colno } : undefined);
    } else if (event.target instanceof HTMLScriptElement ||
      (event.target instanceof HTMLLinkElement && event.target.rel === "stylesheet")) {
      recordUiFailure("window_load_failed");
    }
  }
  function onRejection(event: PromiseRejectionEvent) {
    if (event.reason instanceof DOMException && event.reason.name === "AbortError") return;
    recordUiFailure("unhandled_rejection", event.reason);
  }
  window.addEventListener("error", onError, true);
  window.addEventListener("unhandledrejection", onRejection);
  return () => {
    window.removeEventListener("error", onError, true);
    window.removeEventListener("unhandledrejection", onRejection);
  };
}
