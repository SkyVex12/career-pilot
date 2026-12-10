import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api, type SettingsView, type UpdateState } from "./api";
import { useOverlayPopover } from "./overlayPopover";
import { ago, bar, settingsLine } from "./updates";
import { Button, IconButton, Switch } from "./ui";
import { Icon } from "./ui/Icon";
import { WORKSPACE_MENU_OPEN } from "./ui/useHoverMenu";
import "./softwareUpdates.css";

export interface SoftwareUpdateControls {
  update: UpdateState;
  view: SettingsView | null;
  check: { busy: boolean; error: string | null; start: () => void };
  onSettingsSaved: () => void;
}

export function SoftwareUpdates({ update, view, check, onSettingsSaved, running, manualAnchor, onManualClose }: SoftwareUpdateControls & {
  running: boolean;
  manualAnchor: HTMLButtonElement | null;
  onManualClose: () => void;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const gear = useMemo(() => ({ current: manualAnchor }), [manualAnchor]);
  const anchor = manualAnchor ? gear : trigger;
  const [expanded, setExpanded] = useState(false);
  const known = update.state === "downloading" || update.state === "ready" || update.state === "installing";
  const open = Boolean(manualAnchor) || (expanded && known);
  const close = useCallback(() => { setExpanded(false); onManualClose(); }, [onManualClose]);
  const position = useOverlayPopover(open, close, anchor, panel);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [installRequest, setInstallRequest] = useState<string | null>(null);
  const version = known ? update.version : null;
  useEffect(() => {
    setError(null);
    setInstallRequest(null);
    if (!known) setExpanded(false);
  }, [known, update.state, version]);
  useEffect(() => {
    if (!open) return;
    document.dispatchEvent(new CustomEvent(WORKSPACE_MENU_OPEN, { detail: { id } }));
    panel.current?.focus({ preventScroll: true });
    const other = (event: Event) => { if ((event as CustomEvent<{ id: string }>).detail.id !== id) close(); };
    const focus = (event: FocusEvent) => {
      const target = event.target as Node;
      if (!panel.current?.contains(target) && !anchor.current?.contains(target)) close();
    };
    document.addEventListener(WORKSPACE_MENU_OPEN, other);
    document.addEventListener("focusin", focus);
    return () => {
      document.removeEventListener(WORKSPACE_MENU_OPEN, other);
      document.removeEventListener("focusin", focus);
    };
  }, [open, anchor, close, id]);
  const closeAndFocus = () => { anchor.current?.focus({ preventScroll: true }); close(); };
  const install = async () => {
    if (update.state !== "ready" || running || installRequest) return;
    setInstallRequest(update.version);
    setError(null);
    try { await api.installUpdate(); }
    catch (reason) { setError(String(reason)); setInstallRequest(null); }
  };
  const setAutomatic = async (automatic: boolean) => {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      const current = await api.getSettings();
      await api.saveSettings({ ...current.settings, update_mode: automatic ? "auto" : "ask" }, null);
      onSettingsSaved();
    } catch (reason) { setError(String(reason)); }
    finally { setSaving(false); }
  };
  const status = bar(update, running);
  const text = status.kind === "bar" ? status.text : settingsLine(update)
    ?? (view?.updates.checked_at ? `Last checked ${ago(view.updates.checked_at)}.` : "New releases are checked automatically.");
  return <>
    {known && <button ref={trigger} type="button" className="desktop-upgrade" aria-label="Upgrade CoRuby" aria-description={text}
      aria-haspopup="dialog" aria-expanded={expanded && !manualAnchor} aria-controls={open ? id : undefined}
      title={`Upgrade CoRuby · ${text}`} onClick={() => { onManualClose(); setExpanded(!open); }}>
      <Icon name="download" size={14} /><span>Upgrade</span>
      {update.state === "downloading" && update.percent !== null && <span aria-hidden="true" className="desktop-upgrade-meter"
        style={{ width: `${update.percent}%` }} />}
    </button>}
    {open && createPortal(<div ref={panel} id={id} role="dialog" aria-labelledby={id + "-title"} tabIndex={-1}
      className="desktop-upgrade-panel" style={position}>
      <div className="desktop-upgrade-head">
        <h2 id={id + "-title"}>Software updates</h2>
        <IconButton label="Close software updates" size="sm" icon={<Icon name="close" size={14} />} onClick={closeAndFocus} />
      </div>
      <p role="status">{check.busy && !known ? "Checking for updates…" : text}</p>
      {status.kind === "bar" && status.progress !== undefined && <div className={`update-track${status.progress === null ? " moving" : ""}`}
        role="progressbar" aria-label="App update progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={status.progress ?? undefined}>
        <span className="update-fill" style={status.progress === null ? undefined : { width: `${status.progress}%` }} /></div>}
      {update.state === "ready" && update.notes?.trim() && <details className="desktop-upgrade-notes">
        <summary>Release notes</summary><p>{update.notes}</p>
      </details>}
      {view?.updates.enabled && <Switch label="Install automatically" checked={view.settings.update_mode === "auto"}
        hint="Restart after two idle minutes. Updates wait until your session ends." disabled={saving || update.state === "installing"}
        onChange={value => void setAutomatic(value)} />}
      {(error || check.error) && <p className="ui-field-error" role="alert">{error || check.error}</p>}
      {(update.state === "ready" || !known) && <div className="desktop-upgrade-actions">
        {status.kind === "bar" && status.action ? <Button variant="primary" size="sm" loading={installRequest === version}
          disabled={!status.action.enabled} onClick={() => void install()}>{status.action.label}</Button>
          : <Button size="sm" loading={check.busy} onClick={check.start}>Check for updates</Button>}
      </div>}
    </div>, document.body)}
  </>;
}
