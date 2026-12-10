import React from "react";
import { installUiDiagnostics, recordUiFailure } from "./diagnosticEvents";
import { WindowErrorBoundary, WindowRecovery } from "./WindowRecovery";
import { installWindowDragging } from "./windowDrag";
import { installClickThroughRegions } from "./clickThroughRegions";
import ReactDOM from "react-dom/client";
import { api, inTauri } from "./api";
import { createWorkspaceSettings } from "./workspaceSettings";
import { throttled } from "./updates";
import "./ui/tokens.css";
import "./overlay.css";
import "./ui/ui.css";
import "./screens.css";
import "./workspace.css";
import "./desktop.css";
import { startTheme } from "./ui/theme";
import { installScrollAffordances } from "./ui/scrollAffordances";
import "./ui/scrollAffordances.css";
import "./redesign.css";
import "./windowAppearance.css";

const isSuggestion = new URLSearchParams(window.location.search).has("call-suggestion");
const isReturnViewer = window.location.hash === "#screen-return";
const isOverlay = window.location.hash === "#overlay";
document.documentElement.dataset.window = isReturnViewer ? "screen-return" : isSuggestion ? "suggestion" : isOverlay ? "overlay" : "main";
if (inTauri) {
  const uninstall = installUiDiagnostics();
  if (import.meta.hot) import.meta.hot.dispose(uninstall);
}
const stopTheme = startTheme();
if (import.meta.hot) import.meta.hot.dispose(stopTheme);
const stopScrollAffordances = installScrollAffordances();
if (import.meta.hot) import.meta.hot.dispose(stopScrollAffordances);

// Clicks, keys and scrolls in either window tell the updater the user is here, so an
// automatic update waits for a quiet moment (src-tauri/src/release.rs, schedule).
if (inTauri && !isSuggestion && !isReturnViewer) {
  const stopClickThroughRegions = installClickThroughRegions();
  if (import.meta.hot) import.meta.hot.dispose(stopClickThroughRegions);
  const stopDragging = installWindowDragging();
  if (import.meta.hot) import.meta.hot.dispose(stopDragging);
  const report = throttled(() => void api.noteActivity().catch(() => {}), 20_000);
  for (const type of ["pointerdown", "keydown", "wheel"]) {
    window.addEventListener(type, report, { passive: true, capture: true });
  }
}

// A login-only launch must not mount App hooks that fetch private data or wake the VM.
// Subscribe before reading state so an Open action cannot be lost during startup.
if (inTauri && !isOverlay && !isSuggestion && !isReturnViewer) {
  const [{ invoke }, { listen }] = await Promise.all([import("@tauri-apps/api/core"), import("@tauri-apps/api/event")]);
  await new Promise<void>((resolve) => {
    let done = false;
    let unlisten: (() => void) | undefined;
    const check = async () => {
      try {
        const pending = await invoke<boolean>("background_start_pending");
        if (!pending && !done) { done = true; unlisten?.(); resolve(); }
      } catch { if (!done) { done = true; unlisten?.(); resolve(); } }
    };
    void listen("copilot://background", () => void check()).then(stop => { unlisten = stop; if (done) stop(); else void check(); }).catch(() => void check());
  });
}

async function loadWindow() {
  if (isReturnViewer) {
    const { PrivateReturnWindow } = await import("./returnScreenUI");
    return <PrivateReturnWindow />;
  }
  if (isSuggestion) {
    const { BackgroundSuggestion } = await import("./BackgroundSuggestion");
    return <BackgroundSuggestion />;
  }
  if (isOverlay) {
    const { default: Overlay } = await import("./Overlay");
    return <Overlay />;
  }
  const settings = inTauri ? createWorkspaceSettings() : undefined;
  settings?.start();
  const { default: App } = await import("./App");
  return <App settingsStore={settings} />;
}

const workspace = !isSuggestion && !isOverlay && !isReturnViewer;
const content = await loadWindow().catch(error => {
  recordUiFailure("window_load_failed", error);
  return <WindowRecovery workspace={workspace} />;
});
ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <WindowErrorBoundary workspace={workspace}>{content}</WindowErrorBoundary>
  </React.StrictMode>,
);
