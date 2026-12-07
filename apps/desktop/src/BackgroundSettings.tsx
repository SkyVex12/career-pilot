import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { inTauri } from "./api";
import { isWindows } from "./platform";
import { Badge, Banner, Button, Card, SkeletonList, Switch } from "./ui";
import { HushedDetectionSettings, type HushedDetectionStatus, type HushedPreferences } from "./HushedDetectionSettings";
export type BackgroundStatus = { preferences: { launch_at_login: boolean; keep_running: boolean; suggestions_paused: boolean; call_suggestions?: boolean; hushed?: HushedPreferences }; background_start: boolean; launch_at_login_supported: boolean; login_entry_present: boolean; call_detection_available: boolean; accessibility_required?: boolean; hushed_supported?: boolean; hushed_adb_default?: string; limitation: string };
export type DetectionStatus = {
  state: string; last_checked_unix_ms: number | null; error: string | null; presentation_error: string | null;
  pending: { platform: string; kind: string } | null;
  diagnostics: { microphone_active: boolean | null; microphone_apps: string[]; inspected_windows: number; matched_calls: string[]; inspection_limited: boolean; notifications_allowed: boolean } | null;
  hushed?: HushedDetectionStatus | null;
};
function detectionMessage(value: DetectionStatus): string {
  if (value.presentation_error && value.state === "suggestion_pending") return `Call detected, but the suggestion could not open: ${value.presentation_error}. Check again to retry.`;
  const messages: Record<string, string> = {
    unavailable: "Call detection is unavailable on this system.",
    disabled: "Call suggestions are off. Enable them above to detect calls.",
    paused: "Call suggestions are paused. Resume them above to receive prompts.",
    checking: "Waiting for the next detection check...",
    error: `Detection could not complete: ${value.error || "native check failed"}. Check again to retry.`,
    active_session: "CoRuby is already running a session. A new-call prompt is suppressed.",
    notifications_suppressed: "System notification settings or Focus are suppressing call prompts. Allow notifications, then check again.",
    suggestion_pending: `${value.pending?.platform || "A call"} detected. A suggestion is waiting for your response.`,
    waiting_microphone: "Waiting for microphone activity. Turn on the microphone in your call app, then check again.",
    no_call_controls: "No supported call controls found. Keep the microphone and call buttons visible, then check again.",
    watching: "Watching for a supported call.",
    watching_hushed: "Watching for Hushed call activity. Microphone activity is not required.",
  };
  return messages[value.state] || "Detection status is unavailable. Check again to retry.";
}
export function BackgroundSettings({ diagnostics = false }: { diagnostics?: boolean } = {}) {
  const [value, setValue] = useState<BackgroundStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [detection, setDetection] = useState<DetectionStatus | null>(null);
  const [detectionError, setDetectionError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState("");
  const alive = useRef(false);
  const revision = useRef(0);
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const load = async () => {
    setError(null);
    try { const next = await invoke<BackgroundStatus>("background_status"); if (alive.current) setValue(next); }
    catch (e) { if (alive.current) setError(String(e)); }
  };
  useEffect(() => {
    alive.current = true;
    if (inTauri) void load();
    return () => { alive.current = false; revision.current++; if (retryTimer.current) clearTimeout(retryTimer.current); };
  }, []);
  const checkDetection = async (followup = false) => {
    const current = ++revision.current;
    if (retryTimer.current) clearTimeout(retryTimer.current);
    setChecking(true); setDetectionError(null);
    try {
      const next = await invoke<DetectionStatus>("background_detection_status");
      if (!alive.current || current !== revision.current) return;
      setDetection(next);
      // Read the cached status again after the native worker has had time to check.
      if (next?.state === "checking" && !followup) retryTimer.current = setTimeout(() => { if (alive.current) void checkDetection(true); }, 5500);
    } catch (e) { if (alive.current && current === revision.current) setDetectionError(`Detection could not be checked: ${String(e)}. Try again.`); }
    finally { if (alive.current && current === revision.current) setChecking(false); }
  };
  const testNotification = async () => {
    setTesting(true);
    setTestResult("");
    try {
      await invoke("test_windows_notification");
      if (alive.current) setTestResult("Test notification sent to Windows.");
    } catch (e) {
      if (alive.current) setTestResult(String(e));
    } finally {
      if (alive.current) setTesting(false);
    }
  };
  if (!inTauri) return null;
  if (!value) return error ? <Banner tone="danger" title="Background settings unavailable" action={<Button onClick={() => void load()}>Retry</Button>}>{error}</Banner> : <SkeletonList rows={3} label="Loading background settings" />;
  const save = async (patch: Partial<BackgroundStatus["preferences"]>) => {
    if (!value) return false;
    setBusy(true); setError(null); setDetection(null); setChecking(false); setDetectionError(null); revision.current++; if (retryTimer.current) clearTimeout(retryTimer.current);
    try { const next = await invoke<BackgroundStatus>("background_set_preferences", { preferences: { ...value.preferences, ...patch } }); if (!alive.current) return false; setValue(next); return true; }
    catch (e) { if (alive.current) setError(String(e)); return false; } finally { if (alive.current) setBusy(false); }
  };
  return <div className="background-settings ui-stack">
    {error && <Banner tone="danger" title="Change could not be saved">{error}</Banner>}
    {!diagnostics && <Card title="Startup"><div className="settings-rows">
      <Switch label="Launch at login" hint={value.launch_at_login_supported ? "Open quietly when you sign in to your computer." : "Startup at login is unavailable in this build."} checked={value.preferences.launch_at_login} disabled={busy || !value.launch_at_login_supported} onChange={on => void save({ launch_at_login: on })} />
      <Switch label="Keep running in the background" hint="Keep call suggestions available after closing the window." checked={value.preferences.keep_running} disabled={busy} onChange={on => void save({ keep_running: on })} />
    </div></Card>}
    <Card title={diagnostics ? "Call detection" : "Call suggestions"} actions={!diagnostics && <Badge tone="neutral" icon={false}>Experimental</Badge>}><div className="ui-stack">
      <p className="ui-field-hint">Get a prompt for calls in any supported app. You choose when to start assistance.</p>
      {value.call_detection_available && !value.accessibility_required && <p className="ui-field-hint">In Google Meet, CoRuby shows one prompt as soon as it detects Chrome using the microphone with the microphone button and “Join now”, “Ask to join”, or “Leave call” visible. The prompt closes after 20 seconds. Detection checks button labels and microphone activity locally, without capturing your screen or recording audio.</p>}
      {value.accessibility_required && <><Button disabled={busy} onClick={()=>{setBusy(true);void invoke<boolean>("background_request_permissions").then(granted=>setError(granted ? null : "Enable notifications and Accessibility in System Settings, then return here.")).catch(e=>setError(String(e))).finally(()=>setBusy(false));}}>Allow macOS call suggestions</Button><p className="ui-field-hint">Accessibility reads call controls only. Notifications use macOS permissions and Focus settings. No screen recording permission is needed.</p></>}
      <div className="settings-rows">
        <Switch label="Suggest assistance for detected calls" checked={value.preferences.call_suggestions ?? false} disabled={busy || !value.call_detection_available} onChange={on => void save({ call_suggestions: on })} />
        <Switch label={isWindows() ? "Pause notifications" : "Pause call suggestions"} checked={value.preferences.suggestions_paused} disabled={busy || (!isWindows() && !value.call_detection_available)} onChange={on => void save({ suggestions_paused: on })} />
      </div>
      {!diagnostics && isWindows() && <div className="detection-check">
        <Button size="sm" loading={testing} disabled={busy || testing || value.preferences.suggestions_paused} onClick={() => void testNotification()}>Test notification</Button>
        <p className="ui-field-hint" aria-live="polite">{testResult || "Reminders appear 15, 10, and 5 minutes before timed events. Notifications pause during sessions."}</p>
      </div>}
      {diagnostics && <>
        <div className="detection-check">
          <Button size="sm" loading={checking} disabled={busy || checking} onClick={() => void checkDetection()}>
            {checking ? "Checking..." : "Check detection"}
          </Button>
        </div>
        {detectionError ? <Banner tone="danger">{detectionError}</Banner> : detection && (
          <Banner tone={detection.state === "error" || detection.state === "notifications_suppressed" ? "warning" : "neutral"}>
            {detectionMessage(detection)}
            {detection.diagnostics?.inspection_limited && " The call controls could not all be checked. Keep the call window visible and check again."}
          </Banner>
        )}
        {value.limitation && <details className="ui-disclosure">
          <summary>Detection support</summary>
          <div className="ui-disclosure-body"><p className="ui-field-hint">{value.limitation}</p></div>
        </details>}
        <HushedDetectionSettings
          preferences={value.preferences.hushed} defaultAdb={value.hushed_adb_default} supported={value.hushed_supported ?? false}
          disabled={busy} detection={detection?.hushed} onSave={preferences => save({ hushed: preferences })}
        />
      </>}
    </div></Card>
  </div>;
}
