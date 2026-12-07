import { useMotionPresence } from "./ui/MotionDisclosure";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api, onSettingsChanged, type Settings } from "./api";
import { DevicePickers } from "./AudioDevices";
import { announceOverlayMenu, onOtherOverlayMenu, useOverlayPopover } from "./overlayPopover";
import { Banner, IconButton } from "./ui";
import { Icon } from "./ui/Icon";
import { useHoverMenu } from "./ui/useHoverMenu";

/** The host can switch inputs and call audio without leaving the conversation. */
export function OverlayAudio() {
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
      {!settings && !error && <span role="status">Loading audio devices…</span>}
      {error && <Banner tone="danger">{error}</Banner>}
    </div>, document.body)}
  </>;
}
