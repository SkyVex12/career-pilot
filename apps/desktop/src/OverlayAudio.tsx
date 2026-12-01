import { useCallback, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api, onSettingsChanged, type Settings } from "./api";
import { DevicePickers } from "./AudioDevices";
import { useOverlayPopover } from "./overlayPopover";
import { Banner, IconButton } from "./ui";
import { Icon } from "./ui/Icon";

/** The host can switch inputs and call audio without leaving the conversation. */
export function OverlayAudio() {
  const [open, setOpen] = useState(false);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const id = useId();
  const close = useCallback(() => setOpen(false), []);
  const position = useOverlayPopover(open, close, button, panel);
  useEffect(() => {
    if (!open) return;
    panel.current?.focus({ preventScroll: true });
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
      aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen(value => !value)} />
    {open && createPortal(<div ref={panel} id={id} className="ov-menu ov-audio-menu" role="dialog" aria-label="Live audio" tabIndex={-1} style={position}>
      {settings && <DevicePickers settings={settings} running layout="overlay" />}
      {!settings && !error && <span role="status">Loading audio devices…</span>}
      {error && <Banner tone="danger">{error}</Banner>}
    </div>, document.body)}
  </>;
}
