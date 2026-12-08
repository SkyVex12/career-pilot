import { invoke } from "@tauri-apps/api/core";
import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { api } from "./api";
import { NativeSourceTiles, type NativeScreenSource } from "./nativeScreen";
import { announceOverlayMenu, onOtherOverlayMenu, useOverlayPopover } from "./overlayPopover";
import { Icon } from "./ui/Icon";

interface Props {
  id: string;
  trigger: RefObject<HTMLButtonElement | null>;
  source: NativeScreenSource | null;
  select: (source: NativeScreenSource | null) => void;
  error: string;
  close: () => void;
  recording: boolean;
  toggleRecording: () => void;
}

export function RecordingMenu({ id, trigger, source, select, error, close, recording, toggleRecording }: Props) {
  const panel = useRef<HTMLElement>(null);
  const startButton = useRef<HTMLButtonElement>(null);
  const windowButton = useRef<HTMLButtonElement>(null);
  const [sources, setSources] = useState<NativeScreenSource[] | null>(null);
  const [sourceError, setSourceError] = useState("");
  const [folderError, setFolderError] = useState("");
  const [showWindows, setShowWindows] = useState(false);
  const position = useOverlayPopover(true, close, trigger, panel, "start", false, 250);
  const windows = useMemo(() => sources?.filter(item => item.kind === "window") ?? [], [sources]);
  const available = source === null || Boolean(sources?.some(item => item.kind === source.kind && item.id === source.id));

  useEffect(() => {
    let active = true;
    const button = trigger.current;
    if (button) announceOverlayMenu(button);
    (startButton.current?.disabled ? panel.current : startButton.current)?.focus({ preventScroll: true });
    void invoke<NativeScreenSource[]>("native_screen_sources").then(items => {
      if (active) setSources(items);
    }).catch(reason => { if (active) setSourceError(reason instanceof Error ? reason.message : String(reason)); });
    const detach = button && onOtherOverlayMenu(button, close);
    return () => { active = false; detach?.(); };
  }, [trigger, close]);

  async function openFolder() {
    try {
      await api.openRecordingsFolder();
      close();
    } catch (reason) { setFolderError(reason instanceof Error ? reason.message : String(reason)); }
  }

  function choose(next: NativeScreenSource | null) {
    select(next); setShowWindows(false);
  }

  return createPortal(<section id={id} ref={panel} role="region" aria-label="Recording options"
    tabIndex={-1} className="ov-menu ov-recording-menu" data-windows={showWindows} style={position}
    onBlur={event => { if (event.relatedTarget instanceof Node && !panel.current?.contains(event.relatedTarget) && event.relatedTarget !== trigger.current) close(); }}>
    <button ref={startButton} type="button" className="ov-rec-action ov-rec-start" disabled={!recording && !available}
      title={recording ? "Stop recording" : "Record this screen with microphone and call audio"} onClick={toggleRecording}>
      {recording ? <span className="ov-recording-stop-mark" aria-hidden="true" /> : <Icon name="video" size={16} />}
      <span>{recording ? "Stop recording" : "Start recording"}</span>
    </button>
    <fieldset className="ov-rec-sources" disabled={recording}>
      <legend>Display</legend>
      <label className="ov-rec-row">
        <Icon name="monitor" size={15} /><span>Monitor with overlay</span>
        <input type="radio" name={id} checked={!source} onChange={() => choose(null)} />
      </label>
      {sources?.filter(item => item.kind === "monitor").map(item => <label key={item.id} className="ov-rec-row" title={item.title}>
        <Icon name="monitor" size={15} /><span>{item.title}</span>
        <input type="radio" name={id} checked={source?.kind === "monitor" && item.id === source.id} onChange={() => choose(item)} />
      </label>)}
    </fieldset>
    {(windows.length > 0 || source?.kind === "window") && <div className="ov-rec-windows">
      <button ref={windowButton} className="ov-rec-action" type="button" disabled={recording} aria-expanded={showWindows}
        aria-label={showWindows ? "Back to recording options" : "Choose a window…"} onClick={() => setShowWindows(value => !value)}>
        <Icon name={showWindows ? "chevronUp" : "square"} size={15} /><span title={source?.kind === "window" ? source.title : undefined}>{showWindows ? "Choose a window" : source?.kind === "window" ? source.title : "Choose a window…"}</span>
        {!showWindows && <Icon name="chevronDown" size={14} />}
      </button>
      {showWindows && <NativeSourceTiles sources={windows} selected={source} label="Windows"
        onSelect={item => { choose(item); windowButton.current?.focus({ preventScroll: true }); }} />}
    </div>}
    {!sources && !sourceError && <p role="status" className="ov-rec-hint">Finding displays…</p>}
    {sourceError && <p role="alert" className="ov-rec-hint">{sourceError}</p>}
    {!recording && sources && !available && <p role="alert" className="ov-rec-hint">That source is no longer available. Choose another display or window.</p>}
    {(error || folderError) && <p className="ov-recording-error" role="alert">{folderError || error}</p>}
    <div className="ov-rec-footer"><button type="button" className="ov-rec-action" onClick={() => void openFolder()}>
      <Icon name="folder" size={15} /><span>Open folder</span>
    </button></div>
  </section>, document.body);
}
