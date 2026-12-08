import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { inTauri } from "./api";
import { clock } from "./postcall";
import { openLocalRecording, type LocalRecording } from "./localRecording";
import { Banner, Button, IconButton, SegmentedControl } from "./ui";
import { Icon } from "./ui/Icon";
import { useRecordingPlayback } from "./useRecordingPlayback";

const SIZES = [["fit", "Fit"], ["actual", "100%"]] as const;
// An outgoing player must finish restoring its window before a new player takes fullscreen.
let nativeFullscreenQueue = Promise.resolve();
const center = { x: 50, y: 50 };
const clamp = (n: number) => Math.max(0, Math.min(100, n));

export function RecordingPlayer({ clip, onExternalError }: { clip: LocalRecording; onExternalError: (error: string) => void }) {
  const media = useRef<HTMLMediaElement | null>(null);
  const setMedia = useCallback((element: HTMLMediaElement | null) => { media.current = element; }, []);
  const reportError = useRef(onExternalError);
  reportError.current = onExternalError;
  const viewport = useRef<HTMLDivElement>(null);
  const figure = useRef<HTMLElement>(null);
  const drag = useRef<{ x: number; y: number } | null>(null);
  const [zoom, setZoom] = useState<"fit" | "actual">("fit");
  const [pan, setPan] = useState(center);
  const [full, setFull] = useState(false);
  const [dimensions, setDimensions] = useState({ width: 0, height: 0 });
  const src = convertFileSrc(clip.session_id, "recording") + "/" + encodeURIComponent(clip.id);
  const screen = clip.mode === "screen";
  const playback = useRecordingPlayback(media, src, screen);
  const duration = playback.duration || clip.duration_ms / 1000;
  const external = () => void openLocalRecording(clip.session_id, clip.id).catch(e => onExternalError(String(e)));

  useEffect(() => {
    const player = figure.current;
    if (!player) return;
    let wantsFullscreen = false;
    let ownsNativeFullscreen = false;
    let synchronized = false;
    let disposed = false;
    const containsFullscreen = () => Boolean(document.fullscreenElement && player.contains(document.fullscreenElement));
    const report = (error: unknown) => { if (!disposed) reportError.current(String(error)); };
    const leaveDocument = () => {
      if (containsFullscreen()) void document.exitFullscreen().catch(report);
    };
    function syncNative(enabled: boolean) {
      if (wantsFullscreen === enabled) return;
      wantsFullscreen = enabled;
      synchronized = false;
      if (!inTauri) return;
      nativeFullscreenQueue = nativeFullscreenQueue.then(async () => {
        const win = getCurrentWindow();
        if (wantsFullscreen) {
          const alreadyFullscreen = await win.isFullscreen();
          if (!wantsFullscreen) return;
          if (!alreadyFullscreen) {
            await win.setFullscreen(true);
            ownsNativeFullscreen = true;
          }
          synchronized = wantsFullscreen;
        } else if (ownsNativeFullscreen) {
          await win.setFullscreen(false);
          ownsNativeFullscreen = false;
        }
      }).catch(error => { report(error); if (wantsFullscreen) leaveDocument(); });
    }
    const changed = () => {
      const active = containsFullscreen();
      setFull(active);
      syncNative(active);
    };
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || !containsFullscreen()) return;
      event.preventDefault();
      event.stopPropagation();
      leaveDocument();
    };
    const resized = () => {
      if (!synchronized || !wantsFullscreen) return;
      void getCurrentWindow().isFullscreen().then(active => {
        if (!active && synchronized && wantsFullscreen) leaveDocument();
      }).catch(report);
    };
    const listeners = new AbortController();
    document.addEventListener("fullscreenchange", changed, { signal: listeners.signal });
    document.addEventListener("keydown", escape, { capture: true, signal: listeners.signal });
    window.addEventListener("resize", resized, { signal: listeners.signal });
    changed();
    return () => {
      disposed = true;
      listeners.abort();
      leaveDocument();
      syncNative(false);
    };
  }, []);

  function panBy(dx: number, dy: number) {
    const box = viewport.current?.getBoundingClientRect();
    if (!box) return;
    const extraWidth = dimensions.width - box.width;
    const extraHeight = dimensions.height - box.height;
    setPan(p => ({
      x: extraWidth > 0 ? clamp(p.x + dx * 100 / extraWidth) : 50,
      y: extraHeight > 0 ? clamp(p.y + dy * 100 / extraHeight) : 50,
    }));
  }
  function dragMove(event: PointerEvent<HTMLDivElement>) {
    if (!drag.current || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
    panBy(drag.current.x - event.clientX, drag.current.y - event.clientY);
    drag.current = { x: event.clientX, y: event.clientY };
  }
  function panKey(event: KeyboardEvent<HTMLDivElement>) {
    const offsets: Record<string, [number, number]> = {
      ArrowLeft: [-80, 0], ArrowRight: [80, 0], ArrowUp: [0, -80], ArrowDown: [0, 80],
    };
    const delta = offsets[event.key];
    if (delta) { event.preventDefault(); panBy(...delta); }
  }
  const metadata = (el: HTMLVideoElement) => {
    if (el.videoWidth && el.videoHeight) setDimensions({ width: el.videoWidth, height: el.videoHeight });
  };
  const source = {
    src, controls: true, autoPlay: true, preload: "auto", "aria-label": "Session recording",
    ref: setMedia,
  };

  return <figure className="sd-record-player" ref={figure}>
    {screen ? <div className="sd-record-viewport" ref={viewport}>
      <video {...source} playsInline data-size={zoom} style={{ objectPosition: `${pan.x}% ${pan.y}%` }}
        onLoadedMetadata={event => metadata(event.currentTarget)} onResize={event => metadata(event.currentTarget)} />
      {zoom === "actual" && <div className="sd-record-pan" tabIndex={0} role="region"
        aria-label="Pan recording. Drag or use the arrow keys." title="Drag or use the arrow keys to pan" onKeyDown={panKey}
        onPointerDown={event => {
          if (!event.isPrimary || event.button !== 0) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = { x: event.clientX, y: event.clientY };
        }} onPointerMove={dragMove} onLostPointerCapture={() => { drag.current = null; }} />}
    </div> : <audio {...source} />}
    <figcaption className="sd-record-toolbar">
      <div className="sd-record-transport">
        <IconButton size="sm" label={playback.paused ? "Play recording" : "Pause recording"} onClick={playback.toggle}
          icon={<Icon name={playback.paused ? "play" : "pause"} size={15} />} />
        <span className="sd-record-time" aria-label="Playback time">{clock(playback.time * 1000)} / {clock(duration * 1000)}</span>
      </div>
      {screen && <div className="sd-record-view-tools">
        {dimensions.width > 0 && <span className="sd-record-dimensions">{dimensions.width} × {dimensions.height}</span>}
        <SegmentedControl label="Recording size" size="sm" options={SIZES} value={zoom} disabled={!dimensions.width}
          onChange={value => { setZoom(value); setPan(center); }} />
        <IconButton size="sm" label={full ? "Exit full screen" : "Full screen"} icon={<Icon name={full ? "compact" : "expand"} size={15} />}
          onClick={() => {
            const op = document.fullscreenElement ? document.exitFullscreen() : figure.current?.requestFullscreen();
            void op?.catch(e => onExternalError(String(e)));
          }} />
      </div>}
    </figcaption>
    {playback.notice === "loading" && <div className="sd-record-status" role="status">Loading recording…</div>}
    {playback.notice === "sound" && <Banner tone="warning" action={<Button size="sm" onClick={playback.retrySound}>Retry sound</Button>}>
      {playback.paused ? "Sound is off." : "Playing without sound."} The audio output stopped responding.
    </Banner>}
    {(playback.notice === "stalled" || playback.notice === "error") && <Banner tone="warning" action={<div className="sd-record-actions">
      <Button size="sm" onClick={playback.retry}>Retry playback</Button>
      <Button size="sm" onClick={external}>Open in system player</Button>
    </div>}>{playback.notice === "error" ? "This recording couldn’t play here." : "Playback stopped advancing."}</Banner>}
  </figure>;
}
