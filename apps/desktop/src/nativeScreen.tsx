import { invoke } from "@tauri-apps/api/core";
import { LocalVideoTrack, Track } from "livekit-client";
import * as Tabs from "@radix-ui/react-tabs";
import { useEffect, useId, useRef, useState, type RefObject } from "react";
import { createRoot } from "react-dom/client";
import { Button, Dialog } from "./ui";
import { Icon } from "./ui/Icon";
import "./capture.css";

export type NativeScreenSource = { id: number; kind: "monitor" | "window"; title: string; monitor_id?: string };
type Source = NativeScreenSource;
export const NATIVE_SCREEN_SIZE = "coruby:native-screen-size";
export interface NativeFrameTiming {
  /** Windows capture and JPEG, or macOS processing from ScreenCaptureKit's sample callback through JPEG. */
  captureMs: number;
  ipcMs: number;
  decodeDrawMs: number;
  /** Upper bound at canvas draw: includes the entire IPC round trip and excludes RTP encoding. */
  frameAgeMs: number;
  skippedFrames: number;
}
type SharedSource = Source & {
  error?: string;
  dimensions?: { width: number; height: number };
  timing?: NativeFrameTiming;
  setQuality?: (height: number, fps?: number) => Promise<void>;
};
export const nativeShares = new WeakMap<MediaStreamTrack, SharedSource>();
const cancelled = () => new DOMException("Share cancelled", "AbortError");

type SourceKind = Source["kind"];
const sourceKey = (source: Source) => source.kind + "-" + source.id;
const groups = [["window", "Windows"], ["monitor", "Displays"]] as const;

/** One thumbnail queue belongs to the open picker. Paused or hidden tiles do not request frames. */
function usePreviews(sources: Source[] | null, selected: Source | null, viewport: RefObject<HTMLDivElement | null>) {
  const [previews, setPreviews] = useState<Record<string, string | null>>({});
  const latestSources = useRef(sources);
  const sourceIds = sources?.map(sourceKey).join("|") ?? "";
  useEffect(() => { latestSources.current = sources; }, [sources]);
  const priority = useRef<string | null>(null);
  useEffect(() => { priority.current = selected ? sourceKey(selected) : null; }, [selected]);
  useEffect(() => {
    const root = viewport.current;
    const items = latestSources.current;
    if (!root || !items?.length) return;
    setPreviews({});
    let active = true;
    const visible = new Set<string>();
    const pending = new Set<string>();
    const attempted = new Map<string, number>();
    const urls = new Map<string, string>();
    const byKey = new Map(items.map(source => [sourceKey(source), source]));
    const tiles = Array.from(root.querySelectorAll<HTMLElement>("[data-source]"));
    function forget(key: string) {
      const url = urls.get(key);
      if (url) { URL.revokeObjectURL(url); urls.delete(key); }
      attempted.delete(key);
      setPreviews(old => {
        if (!(key in old)) return old;
        const next = { ...old }; delete next[key]; return next;
      });
    }
    async function read(key: string) {
      const source = byKey.get(key)!;
      pending.add(key);
      attempted.set(key, Date.now());
      try {
        const bytes = await invoke<ArrayBuffer>("native_screen_thumbnail", { id: source.id, kind: source.kind });
        if (!active || !visible.has(key)) return;
        if (!bytes?.byteLength) throw new Error();
        const url = URL.createObjectURL(new Blob([bytes], { type: "image/jpeg" }));
        const old = urls.get(key);
        urls.set(key, url);
        setPreviews(current => ({ ...current, [key]: url }));
        if (old) URL.revokeObjectURL(old);
      } catch {
        if (active && visible.has(key) && !urls.has(key)) setPreviews(current => ({ ...current, [key]: null }));
      } finally {
        pending.delete(key);
        pump();
      }
    }
    function pump() {
      if (!active || document.hidden) return;
      const now = Date.now();
      const ready = [...visible].filter(key => !pending.has(key) && now - (attempted.get(key) ?? 0) >= (key === priority.current ? 5000 : 12000));
      ready.sort((a, b) => Number(b === priority.current) - Number(a === priority.current) || (attempted.get(a) ?? 0) - (attempted.get(b) ?? 0));
      for (const key of ready.slice(0, 2 - pending.size)) void read(key);
    }
    function update(key: string, inView: boolean) {
      if (inView) visible.add(key);
      else if (visible.delete(key)) forget(key);
    }
    let stopWatching: () => void;
    if (typeof IntersectionObserver !== "undefined") {
      const observer = new IntersectionObserver(entries => {
        if (!active) return;
        for (const entry of entries) update((entry.target as HTMLElement).dataset.source!, entry.isIntersecting);
        pump();
      }, { root });
      tiles.forEach(tile => observer.observe(tile));
      stopWatching = () => observer.disconnect();
    } else {
      const scan = () => {
        if (!active) return;
        const bounds = root!.getBoundingClientRect();
        for (const tile of tiles) {
          const box = tile.getBoundingClientRect();
          update(tile.dataset.source!, !tile.closest("[hidden]") && box.bottom >= bounds.top && box.top <= bounds.bottom);
        }
        pump();
      };
      const observer = new MutationObserver(scan);
      observer.observe(root, { subtree: true, attributes: true, attributeFilter: ["hidden"] });
      root.addEventListener("scroll", scan); window.addEventListener("resize", scan); scan();
      stopWatching = () => { observer.disconnect(); root.removeEventListener("scroll", scan); window.removeEventListener("resize", scan); };
    }
    const timer = window.setInterval(pump, 1500);
    document.addEventListener("visibilitychange", pump);
    return () => {
      active = false; stopWatching(); window.clearInterval(timer);
      document.removeEventListener("visibilitychange", pump);
      urls.forEach(url => URL.revokeObjectURL(url));
    };
  }, [sourceIds, viewport]);
  return previews;
}

interface SourceTileProps {
  sources: NativeScreenSource[];
  selected: NativeScreenSource | null;
  onSelect: (source: NativeScreenSource) => void;
  label?: string;
}

function SourceTiles({ sources, selected, onSelect, label = "Capture sources", previews }: SourceTileProps & { previews: Record<string, string | null> }) {
  const radioName = useId();
  return <div className="capture-tiles" role="radiogroup" aria-label={label}>
    {sources.map(source => {
      const key = sourceKey(source);
      const preview = previews[key];
      const checked = selected !== null && sourceKey(selected) === key;
      return <label key={key} data-source={key} className="capture-tile" title={source.title}>
        <input className="ui-visually-hidden" type="radio" name={radioName} aria-label={source.title}
          value={key} checked={checked} onChange={() => onSelect(source)} onClick={() => { if (checked) onSelect(source); }} />
        <span className="capture-thumbnail" aria-hidden="true">
          {preview ? <img src={preview} alt="" /> : <span className="capture-placeholder">
            <Icon name={source.kind === "monitor" ? "monitor" : "square"} size={24} />
            {preview === null && <small>Preview unavailable</small>}
          </span>}
        </span>
        <span className="capture-caption"><span>{source.title}</span>
          {checked && <span className="capture-check"><Icon name="check" size={13} /></span>}
        </span>
      </label>;
    })}
  </div>;
}

/** Inline window or display selection; clicking a source never opens a second picker. */
export function NativeSourceTiles({ sources, selected, onSelect, label }: SourceTileProps) {
  const viewport = useRef<HTMLDivElement>(null);
  const previews = usePreviews(sources, selected, viewport);
  return <div className="capture-scroll capture-inline-grid" ref={viewport}>
    {sources.length ? <SourceTiles sources={sources} selected={selected} onSelect={onSelect} label={label} previews={previews} />
      : <p className="capture-message">No sources are available.</p>}
  </div>;
}

type SharePickerMode = "sharing" | "control" | "return";

function SourcePicker({ finish, mode }: { finish: (source?: Source) => void; mode: SharePickerMode }) {
  const displaysOnly = mode === "control";
  const [sources, setSources] = useState<Source[] | null>(null);
  const [loadError, setLoadError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [kind, setKind] = useState<SourceKind>(displaysOnly ? "monitor" : "window");
  const [selected, setSelected] = useState<Source | null>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const previews = usePreviews(sources, selected, viewport);
  useEffect(() => {
    let active = true;
    void invoke<Source[]>("native_screen_sources", { displaysOnly }).then(result => {
      if (!active) return;
      const items = displaysOnly ? result.filter(source => source.kind === "monitor") : result;
      setKind(items.some(source => source.kind === "window") ? "window" : "monitor");
      setSources(items);
    }).catch(error => { if (active) setLoadError(error instanceof Error ? error.message : String(error)); });
    return () => { active = false; };
  }, [attempt, displaysOnly]);
  return <Dialog open size="lg" onOpenChange={open => { if (!open) finish(); }}
    title={displaysOnly ? "Choose a display to share" : "Choose what to share"}
    description={displaysOnly ? "Remote control uses your computer’s mouse and keyboard. Choose the display your assistant should see." : undefined}
    footer={<><Button onClick={() => finish()}>Cancel</Button><Button variant="primary" disabled={!selected} onClick={() => { if (selected) finish(selected); }}>Share</Button></>}>
    <Tabs.Root className="capture-picker" value={kind} onValueChange={value => { setSelected(null); setKind(value as SourceKind); }}>
      {!displaysOnly && sources && sources.length > 0 && <Tabs.List className="capture-tabs ui-tablist ui-tablist-underline" aria-label="Capture source type">
        {groups.map(([value, label]) => <Tabs.Trigger key={value} value={value} className="ui-tab">{label}</Tabs.Trigger>)}
      </Tabs.List>}
      <div className="capture-scroll" ref={viewport}>
        {loadError ? <div className="capture-message"><p role="alert">{loadError}</p><Button size="sm" onClick={() => { setLoadError(""); setAttempt(value => value + 1); }}>Try again</Button></div>
          : !sources ? <p className="capture-message" role="status">{displaysOnly ? "Finding displays…" : "Finding windows and displays…"}</p>
          : !sources.length ? <p className="capture-message">{displaysOnly ? "No displays are available." : "No windows or displays are available."}</p>
          : displaysOnly ? <SourceTiles sources={sources} selected={selected} onSelect={setSelected} previews={previews} label="Displays" />
          : groups.map(([value, label]) => {
            const items = sources.filter(source => source.kind === value);
            return <Tabs.Content value={value} key={value} forceMount hidden={kind !== value} className="capture-panel">
              {items.length ? <SourceTiles sources={items} selected={selected} onSelect={setSelected} previews={previews} label={label} /> : <p className="capture-message">{value === "monitor" ? "No displays are available." : "No windows are available."}</p>}
            </Tabs.Content>;
          })}
      </div>
      {!displaysOnly && sources && sources.length > 0 && <p className="capture-access">{mode === "return" ? "Only the host can view this source." : kind === "monitor" ? "Your assistant can view the entire display." : "Your assistant can view the selected window."}</p>}
    </Tabs.Root>
  </Dialog>;
}

function choose(signal?: AbortSignal, mode: SharePickerMode = "sharing"): Promise<Source> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(cancelled()); return; }
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    let finished = false;
    const abort = () => finish();
    const finish = (source?: Source) => {
      if (finished) return;
      finished = true;
      window.removeEventListener("pagehide", abort);
      signal?.removeEventListener("abort", abort);
      root.unmount(); host.remove();
      if (source) resolve(source); else reject(cancelled());
    };
    signal?.addEventListener("abort", abort, { once: true });
    window.addEventListener("pagehide", abort, { once: true });
    root.render(<SourcePicker finish={finish} mode={mode} />);
  });
}

export const chooseSharedDisplay = (signal?: AbortSignal) => choose(signal, "control");

const RECORDING_FPS = 24;

async function decodeFrame(reply: ArrayBuffer | number[]) {
  // Tauri's normal IPC fetch returns ArrayBuffer. Its postMessage fallback serializes bytes.
  const packet = Array.isArray(reply) ? Uint8Array.from(reply).buffer : reply;
  if (packet.byteLength === 0) return null;
  if (packet.byteLength <= 16) throw new Error("The capture source returned an incomplete frame.");
  const header = new DataView(packet);
  const sequence = header.getUint32(0, true) + header.getUint32(4, true) * 0x100000000;
  const width = header.getUint32(8, true);
  const height = header.getUint32(12, true);
  if (!width || !height || Math.max(width, height) > 3840 || Math.min(width, height) > 2160) {
    throw new Error("The capture source returned invalid frame dimensions.");
  }
  const bytes = new Uint8Array(packet, 16);
  const lossless = bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
  const blob = new Blob([bytes], { type: lossless ? "image/png" : "image/jpeg" });
  if (typeof createImageBitmap === "function") {
    const image = await createImageBitmap(blob);
    return { sequence, width, height, image, release: () => image.close() };
  }
  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    return { sequence, width, height, image, release: () => URL.revokeObjectURL(url) };
  } catch (error) { URL.revokeObjectURL(url); throw error; }
}

/** Native capture provides one app-owned picker and stop control on Windows and macOS. Latest-frame polling
 * provides backpressure: a slow renderer never accumulates old video or delays remote input. */
export async function captureNativeScreen(signal?: AbortSignal, purpose: "sharing" | "recording" | "control" | { viewOnly?: boolean } = "sharing", chosen?: NativeScreenSource): Promise<LocalVideoTrack[]> {
  if (signal?.aborted) throw cancelled();
  const canvas = document.createElement("canvas");
  if (typeof canvas.captureStream !== "function") throw new Error("This webview cannot publish screen video. Update the app and its webview runtime.");
  if (purpose === "recording" && !chosen) throw new Error("Choose a display or window to record.");
  const viewOnly = typeof purpose === "object" && purpose.viewOnly === true;
  const source = chosen ?? await choose(signal, viewOnly ? "return" : purpose === "control" ? "control" : "sharing");
  if (purpose === "control" && source.kind !== "monitor") throw new Error("Choose an entire display for remote control.");
  if (signal?.aborted) throw cancelled();
  const recording = purpose === "recording";
  const token = await invoke<number>("native_screen_start", { id: source.id, kind: source.kind, ...(recording && { purpose }), ...(viewOnly && { viewOnly }) });
  let stopped = false;
  let sequence = 0;
  let frameRate = 30;
  let useBitmap = typeof createImageBitmap === "function";
  let timing: NativeFrameTiming | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let video: MediaStreamTrack | undefined;
  let local: LocalVideoTrack | undefined;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    window.removeEventListener("pagehide", abort);
    signal?.removeEventListener("abort", abort);
    void invoke("native_screen_stop", { token }).catch(() => undefined);
  };
  const abort = () => { if (local) local.stop(); else stop(); };
  window.addEventListener("pagehide", abort, { once: true });
  signal?.addEventListener("abort", abort, { once: true });
  const context = canvas.getContext("2d", { alpha: false });
  let lastPaint = 0;
  async function draw(): Promise<boolean> {
    if (recording) {
      const packet = await invoke<ArrayBuffer | number[]>("native_recording_frame", { token, after: sequence });
      if (stopped) return false;
      const frame = await decodeFrame(packet);
      if (!frame) return false;
      try {
        if (stopped) return false;
        if (sequence === 0) {
          canvas.width = frame.width;
          canvas.height = frame.height;
        }
        // MediaRecorder keeps the track geometry from its first frame. Fit a resized window
        // inside that exact surface so its screen text never stretches or gets clipped.
        const scale = Math.min(1, canvas.width / frame.width, canvas.height / frame.height);
        const width = Math.round(frame.width * scale);
        const height = Math.round(frame.height * scale);
        if (canvas.width !== width || canvas.height !== height) {
          context!.fillStyle = "black";
          context!.fillRect(0, 0, canvas.width, canvas.height);
        }
        context!.drawImage(frame.image, Math.floor((canvas.width - width) / 2), Math.floor((canvas.height - height) / 2), width, height);
        sequence = frame.sequence;
        lastPaint = performance.now();
        return true;
      } finally { frame.release(); }
    }
    const requestedAt = performance.now();
    const reply = await invoke<ArrayBuffer | number[]>("native_screen_frame", { token, after: sequence });
    if (stopped) return false;
    if (Array.isArray(reply) && reply.length > 8_000_024) throw new Error("Invalid native screen frame length.");
    const packet = Array.isArray(reply) ? Uint8Array.from(reply).buffer : reply;
    if (!packet.byteLength) return false;
    if (packet.byteLength <= 24 || packet.byteLength > 8_000_024) throw new Error("Invalid native screen frame length.");
    const receivedAt = performance.now();
    const header = new DataView(packet);
    const next = Number(header.getBigUint64(0, true));
    const width = header.getUint32(8, true), height = header.getUint32(12, true);
    if (!Number.isSafeInteger(next) || next <= sequence || !width || !height || width > 3840 || height > 2160) {
      throw new Error("Invalid native screen frame dimensions or sequence.");
    }
    const jpeg = new Blob([new Uint8Array(packet, 24)], { type: "image/jpeg" });
    let objectUrl: string | undefined;
    let bitmap: ImageBitmap | undefined;
    try {
      let image: CanvasImageSource;
      if (useBitmap) {
        try { bitmap = await createImageBitmap(jpeg); }
        catch { useBitmap = false; } // Some WebViews expose ImageBitmap without a working JPEG decoder.
      }
      if (bitmap) image = bitmap;
      else {
        const element = new Image();
        objectUrl = URL.createObjectURL(jpeg);
        element.src = objectUrl;
        await element.decode();
        image = element;
      }
      if (stopped) return false;
      const resized = canvas.width !== width || canvas.height !== height;
      if (resized) { canvas.width = width; canvas.height = height; }
      // Start the track before drawing the first screen change, even on a static desktop.
      if (!video) {
        video = canvas.captureStream(30).getVideoTracks()[0];
        if (!video) throw new Error("Could not create the screen video track.");
      }
      context!.drawImage(image, 0, 0);
      lastPaint = performance.now();
      const decodeDrawMs = lastPaint - receivedAt;
      timing = { captureMs: header.getUint32(16, true) / 1000, ipcMs: receivedAt - requestedAt,
        decodeDrawMs, frameAgeMs: header.getUint32(20, true) / 1000 + receivedAt - requestedAt + decodeDrawMs,
        skippedFrames: (timing?.skippedFrames ?? 0) + next - sequence - 1 };
      sequence = next;
      const shared = nativeShares.get(video);
      if (shared) {
        shared.timing = timing;
        if (resized) {
          shared.dimensions = { width, height };
          video.dispatchEvent(new Event(NATIVE_SCREEN_SIZE));
        }
      }
    } finally {
      bitmap?.close();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    }
    return true;
  }
  function repeatStillFrame() {
    // A canvas track only emits after a paint. Keep the endpoints of a completely static clip
    // timestamped, including WebKit without requestFrame().
    context!.drawImage(canvas, 0, 0, 1, 1, 0, 0, 1, 1);
    (video as CanvasCaptureMediaStreamTrack | undefined)?.requestFrame?.();
    lastPaint = performance.now();
  }
  try {
    // Cancellation may arrive while native_screen_start is still in flight. Its
    // returned token must be released before rejecting; never lose that lease.
    if (signal?.aborted) { stop(); throw cancelled(); }
    if (!context) throw new Error("Could not create the screen video surface.");
    const deadline = Date.now() + 10_000;
    while (!(await draw())) {
      if (stopped) throw cancelled();
      if (Date.now() >= deadline) throw new Error("No screen frames arrived. Make sure the display or window is available and screen capture is allowed, then try again.");
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    if (recording) video = canvas.captureStream(RECORDING_FPS).getVideoTracks()[0];
    if (!video) throw new Error("Could not create the screen video track.");
    video.contentHint = "detail";
    nativeShares.set(video, { ...source, timing, dimensions: { width: canvas.width, height: canvas.height }, ...(recording ? {} : { setQuality: async (height: number, fps?: number) => {
      if (stopped) throw new Error("Screen sharing has stopped.");
      await invoke<void>("native_screen_quality", { token, height, ...(fps === undefined ? {} : { fps }) });
      if (fps) frameRate = fps;
    } }) });
    repeatStillFrame();
    local = new LocalVideoTrack(video, undefined, true);
    local.source = Track.Source.ScreenShare;
    const originalStop = local.stop.bind(local);
    let trackStopped = false;
    local.stop = () => {
      stop();
      if (!trackStopped) { trackStopped = true; originalStop(); }
    };
    const pump = async () => {
      const started = performance.now();
      let painted = false;
      try {
        painted = await draw();
        if (!painted && !stopped && performance.now() - lastPaint >= 1000) repeatStillFrame();
      }
      catch (error) {
        if (stopped) return;
        nativeShares.set(video!, { ...source, error: error instanceof Error ? error.message : String(error) });
        local!.stop(); video!.dispatchEvent(new Event("ended"));
      }
      if (!stopped) {
        const interval = 1000 / (recording ? RECORDING_FPS : frameRate);
        timer = setTimeout(() => void pump(), recording || painted ? Math.max(0, interval - (performance.now() - started)) : interval / 2);
      }
    };
    void pump();
    return [local];
  } catch (error) { stop(); video?.stop(); throw error; }
}
