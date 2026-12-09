import { useMotionPresence } from "./ui/MotionDisclosure";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api, onLiveAudioChanged, onSettingsChanged, type LiveAudioStatus, type MeetingAudioApp, type Settings } from "./api";
import { DevicePickers } from "./AudioDevices";
import { announceOverlayMenu, onOtherOverlayMenu, useOverlayPopover } from "./overlayPopover";
import { Banner, Button, Field, IconButton, Select } from "./ui";
import { Icon } from "./ui/Icon";
import { useHoverMenu } from "./ui/useHoverMenu";

/** The host can switch inputs and call audio without leaving the conversation. */
export function OverlayAudio({ sessionId }: { sessionId: string | null }) {
  const [openedBy, setOpenedBy] = useState<"hover" | "activation" | null>(null);
  const open = openedBy !== null;
  const present = useMotionPresence(open);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const id = useId();
  const { onPointerEnter, onPointerLeave, cancel } = useHoverMenu({
    onOpen: () => setOpenedBy(current => current ?? "hover"),
    onClose: () => setOpenedBy(current => current === "hover" ? null : current),
    keepOpen: () => Boolean(panel.current?.contains(document.activeElement)
      || panel.current?.querySelector('[role="combobox"][aria-expanded="true"]')),
  });
  const close = useCallback(() => { cancel(); setOpenedBy(null); }, [cancel]);
  const position = useOverlayPopover(open, close, button, panel);
  useEffect(() => {
    if (button.current) return onOtherOverlayMenu(button.current, close);
  }, [close]);
  useEffect(() => {
    if (openedBy === "activation") panel.current?.focus({ preventScroll: true });
  }, [openedBy]);
  useEffect(() => {
    if (!open) return;
    if (button.current) announceOverlayMenu(button.current);
    setSettings(null);
    setError(null);
    let request = 0;
    let active = true;
    const refresh = async () => {
      const ticket = ++request;
      try {
        const view = await api.getSettings();
        if (active && ticket === request) { setSettings(view.settings); setError(null); }
      } catch (reason) {
        if (active && ticket === request) setError(String(reason));
      }
    };
    const off = onSettingsChanged(refresh);
    void refresh();
    return () => { active = false; void off.then(unlisten => unlisten()).catch(() => undefined); };
  }, [open]);

  return <>
    <IconButton ref={button} label="Live audio" icon={<Icon name="mic" size={16} />} size="sm"
      aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? id : undefined}
      onPointerEnter={onPointerEnter} onPointerLeave={onPointerLeave}
      onClick={() => { cancel(); setOpenedBy(current => current === "activation" ? null : "activation"); }} />
    {present && createPortal(<div ref={panel} id={id} className="ov-menu ov-audio-menu" data-rd-open={open} inert={!open || undefined} aria-hidden={!open || undefined} role="dialog" aria-label="Live audio" tabIndex={-1} style={position}
      onPointerEnter={onPointerEnter} onPointerLeave={onPointerLeave}>
      {settings && <DevicePickers settings={settings} running layout="overlay" />}
      {sessionId && <InterviewerSource sessionId={sessionId} />}
      {!settings && !error && <span role="status">Loading audio devices…</span>}
      {error && <Banner tone="danger">{error}</Banner>}
    </div>, document.body)}
  </>;
}

function InterviewerSource({ sessionId }: { sessionId: string }) {
  const [status, setStatus] = useState<LiveAudioStatus | null>(null);
  const [apps, setApps] = useState<MeetingAudioApp[]>([]);
  const [changing, setChanging] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const version = useRef(0);
  const writePending = useRef(false);
  const refreshAfterWrite = useRef(false);
  const refresh = useCallback(async () => {
    if (writePending.current) { refreshAfterWrite.current = true; return; }
    const ticket = ++version.current;
    try {
      const next = await api.liveAudioStatus(sessionId);
      if (ticket !== version.current) return;
      setStatus(next);
      if (!next?.can_select_meeting_app) return;
      const options = await api.liveMeetingApps(sessionId);
      if (ticket === version.current) { setApps(options ?? []); setError(null); }
    } catch (reason) { if (ticket === version.current) setError(String(reason)); }
  }, [sessionId]);
  useEffect(() => {
    let mounted = true;
    const off = onLiveAudioChanged(() => { if (mounted) void refresh(); });
    void off.then(() => { if (mounted) void refresh(); }, () => { if (mounted) void refresh(); });
    return () => { mounted = false; version.current++; void off.then(unlisten => unlisten()).catch(() => {}); };
  }, [refresh]);
  if (!status?.can_select_meeting_app) return null;
  const selected = status.meeting_app;
  const choices = selected && !apps.some(app => app.id === selected.id) ? [selected, ...apps] : apps;
  const select = async (appId: string) => {
    if (writePending.current) return;
    writePending.current = true;
    const ticket = ++version.current;
    setChanging(true);
    setError(null);
    try {
      const next = await api.setLiveMeetingApp(sessionId, appId || null);
      if (version.current === ticket) setStatus(next);
    } catch (reason) { if (version.current === ticket) setError(String(reason)); }
    finally {
      writePending.current = false;
      setChanging(false);
      if (refreshAfterWrite.current && version.current === ticket) {
        refreshAfterWrite.current = false;
        void refresh();
      }
    }
  };
  return <div className="ov-interviewer-source">
    <Field label="Interviewer source" hint="Choosing an app captures its audio across all tabs and output devices.">
      <Select aria-label="Interviewer source" disabled={changing} value={selected?.id ?? ""} onChange={e => void select(e.target.value)}>
        <option value="">Selected output device</option>
        {choices.map(app => <option key={app.id} value={app.id}>{app.name}</option>)}
      </Select>
    </Field>
    {!choices.length && <span className="ui-field-hint">Play audio in the meeting app, then refresh the list.</span>}
    <Button size="sm" variant="ghost" disabled={changing} onClick={() => void refresh()}>Refresh app list</Button>
    {error && <Banner tone="danger">{error}</Banner>}
  </div>;
}
