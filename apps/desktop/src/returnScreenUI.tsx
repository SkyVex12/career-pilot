import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { RemoteTrack } from "livekit-client";
import { api, inTauri, onEvent, rest, type ScreenReturnGrant } from "./api";
import { ReturnPublisher, ReturnViewer, type ReturnState } from "./returnScreen";
import { SCREEN_QUALITIES, type ScreenQuality } from "./screen";
import { statsLine, useViewStats } from "./screenui";
import { isMac } from "./platform";
import type { SessionView } from "./session";
import { Banner, Button, Select } from "./ui";
import { notifyReturnGrant, useScreenReturnGrant } from "./useScreenReturnGrant";
import "./returnScreen.css";

const OFF: ReturnState = { phase: "off", error: null, track: null };
type HelperControls = { state: ReturnState; start(): Promise<void>; stop(): Promise<void> };
const HelperScreen = createContext<HelperControls | null>(null);

/** Own capture in the main webview, independently of the active tab or forward viewer. */
export function HelperReturnProvider({ s, children }: { s: SessionView; children: ReactNode }) {
  const seat = s.running && !s.socketClosed ? s.seat : null;
  const { grant } = useScreenReturnGrant(seat?.sessionId ?? null, seat?.seatId);
  const seatId = seat?.seatId, grantId = grant?.grant_id;
  const [state, setState] = useState<ReturnState>(OFF);
  const owner = useRef<ReturnPublisher | null>(null);
  useLayoutEffect(() => {
    setState(OFF);
    if (!seatId || !grantId) return;
    let live = true;
    const publisher = new ReturnPublisher({
      seatId, grantId, token: () => rest.helperReturnToken(seatId, grantId),
    }, value => { if (live) setState(value); });
    owner.current = publisher;
    const stop = () => { void publisher.stop(); };
    window.addEventListener("pagehide", stop);
    return () => {
      live = false;
      owner.current = null;
      window.removeEventListener("pagehide", stop);
      stop();
    };
  }, [seatId, grantId]);
  useEffect(() => {
    void owner.current?.setQuality(grant?.quality ?? null).catch(() => undefined);
  }, [grantId, grant?.quality]);
  const controls: HelperControls | null = seatId && grantId ? {
    state,
    start: async () => { await owner.current?.start(); },
    stop: async () => { await owner.current?.stop(); },
  } : null;
  return <HelperScreen.Provider value={controls}>{children}</HelperScreen.Provider>;
}

export function HelperReturnControls({ host }: { host: string }) {
  const controls = useContext(HelperScreen);
  const [error, setError] = useState<string | null>(null);
  if (!controls) return null;
  const { state } = controls;
  const active = state.phase !== "off" && state.phase !== "error";
  const action = () => {
    setError(null);
    void (active ? controls.stop() : controls.start()).catch(e => setError(String(e)));
  };
  return <section className="return-controls" aria-label="Share your screen with the host">
    <div><strong>Your screen</strong><p role="status">{state.phase === "live" ? `Sharing with ${host}`
      : state.phase === "reconnecting" ? "Reconnecting your share…" : state.phase === "starting" ? "Starting your share…"
      : `Only ${host} can see your share.`}</p></div>
    <Button size="sm" variant={active ? "danger" : "secondary"} onClick={action}>
      {active ? "Stop sharing" : "Share with host"}
    </Button>
    {(error || state.error) && <Banner tone="danger">{error || state.error}</Banner>}
  </section>;
}

export function HostReturnControls({ s }: { s: SessionView }) {
  const sid = s.running && !s.seat ? s.sessionId : null;
  const admitted = s.seats.filter(seat => seat.status === "admitted");
  const { grant, error, refresh } = useScreenReturnGrant(admitted.length ? sid : null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [width, setWidth] = useState(640);
  if (!sid || !admitted.length || !inTauri) return null;
  const change = async (seatId: string | null) => {
    if (!grant || busy) return;
    setBusy(true); setActionError(null);
    try {
      await rest.setReturnPresenter(sid, seatId, grant.revision);
      await notifyReturnGrant(sid);
    } catch (e) { setActionError(String(e)); }
    finally { refresh(); setBusy(false); }
  };
  return <section className="seat-section return-controls" aria-label="Assistant screen sharing">
    <label><strong>Assistant’s screen</strong>
      <Select aria-label="Who may share a screen with you" disabled={!grant || busy}
        value={grant?.seat_id ?? ""} onChange={e => void change(e.target.value || null)}>
        <option value="">No presenter</option>
        {admitted.map(seat => <option value={seat.seat_id} key={seat.seat_id}>{seat.name}</option>)}
      </Select>
    </label>
    {grant?.grant_id && !isMac() && <label>Viewer size
      <Select aria-label="Private viewer size" value={String(width)} onChange={e => setWidth(Number(e.target.value))}>
        <option value="480">Compact</option><option value="640">Standard</option><option value="960">Large</option>
      </Select>
    </label>}
    {grant?.grant_id && <Button size="sm" onClick={() => {
      setActionError(null);
      void invoke("open_screen_return_window", { width }).catch(e => setActionError(String(e)));
    }}>Open private viewer</Button>}
    {(actionError || error) && <Banner tone="danger">{actionError || error}</Banner>}
  </section>;
}

function PrivateVideo({ track }: { track: RemoteTrack }) {
  const video = useRef<HTMLVideoElement>(null);
  useLayoutEffect(() => {
    const el = video.current;
    if (!el) return;
    track.attach(el);
    return () => { track.detach(el); el.srcObject = null; };
  }, [track]);
  return <video ref={video} autoPlay playsInline muted disablePictureInPicture disableRemotePlayback
    onContextMenu={e => e.preventDefault()} aria-label="Assistant’s shared screen" />;
}

function SelectedViewer({ sid, seatId, grantId, quality, refresh }: {
  sid: string; seatId: string; grantId: string; quality: ScreenReturnGrant["quality"]; refresh(): void;
}) {
  const [state, setState] = useState<ReturnState>(OFF);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [actualPixels, setActualPixels] = useState(false);
  const stats = useViewStats(null, state.track, false);
  useEffect(() => {
    let live = true;
    const receiver = new ReturnViewer({ seatId, grantId, token: () => rest.hostReturnToken(sid, grantId) },
      value => { if (live) setState(value); });
    void receiver.start().catch(e => { if (live) setError(String(e)); });
    const stop = () => { void receiver.stop(); };
    window.addEventListener("pagehide", stop);
    return () => { live = false; window.removeEventListener("pagehide", stop); stop(); };
  }, [sid, seatId, grantId, attempt]);
  const changeQuality = async (next: ScreenQuality | null) => {
    setBusy(true); setError(null);
    try { await rest.setReturnQuality(sid, grantId, next); refresh(); }
    catch (e) { setError(String(e)); }
    finally { setBusy(false); }
  };
  return <>
    <div className={`return-video-stage${actualPixels && state.track ? " actual-pixels" : ""}`}>
      {state.phase === "live" && state.track ? <PrivateVideo track={state.track} />
        : <p role="status">{state.phase === "error" ? "Screen disconnected." : state.phase === "reconnecting"
          ? "Reconnecting…" : "Waiting for the assistant to share…"}</p>}
    </div>
    <div className="return-view-actions">
      <Button size="sm" aria-pressed={actualPixels} disabled={state.phase !== "live"}
        onClick={() => setActualPixels(value => !value)}>Actual size</Button>
      {stats && <small title={statsLine(stats)}>{[stats.fps !== null && `${stats.fps} fps`,
        stats.networkMs !== null && `${stats.networkMs} ms RTT`].filter(Boolean).join(" · ")}</small>}
      <label>Quality <Select aria-label="Assistant screen quality" value={quality ?? ""} disabled={busy}
        onChange={e => void changeQuality((e.target.value || null) as ScreenQuality | null)}>
        <option value="">Auto</option>
        {Object.keys(SCREEN_QUALITIES).map(tier => <option key={tier}>{tier}</option>)}
      </Select></label>
      {state.phase === "error" && <Button size="sm" onClick={() => { setError(null); setAttempt(n => n + 1); }}>Reconnect</Button>}
      {(error || state.error) && <Banner tone="danger">{error || state.error}</Banner>}
    </div>
  </>;
}

/** This page never attaches a private video inside the main or overlay webviews. */
export function PrivateReturnWindow() {
  const [sid, setSid] = useState<string | null>(null);
  const { grant, error, refresh } = useScreenReturnGrant(sid);
  useEffect(() => {
    if (!inTauri || getCurrentWindow().label !== "screen-return") return;
    let live = true, version = 0;
    const off = onEvent(({ event }) => {
      if (!live) return;
      if (event.kind === "context_reset" || event.kind === "stopped" || event.kind === "closed" ||
          (event.kind === "connection" && event.state.state !== "live")) {
        version++;
        setSid(null);
      } else if (event.kind === "connection" && event.state.state === "live") {
        version++;
        setSid(event.state.session_id);
      }
    });
    void off.then(async () => {
      const current = version;
      const status = await api.liveStatus();
      if (live && version === current) setSid(status.running ? status.session_id : null);
    }).catch(() => undefined);
    return () => { live = false; void off.then(stop => stop()).catch(() => undefined); };
  }, []);
  return <main className="return-view-window">
    <header><strong>Assistant’s screen</strong><Button size="sm" onClick={() => void getCurrentWindow().close()}>Close viewer</Button></header>
    {sid && grant?.seat_id && grant.grant_id
      ? <SelectedViewer key={grant.grant_id} sid={sid} seatId={grant.seat_id} grantId={grant.grant_id} quality={grant.quality} refresh={refresh} />
      : <div className="return-video-stage"><p role="status">{error || "No assistant is authorized to share."}</p></div>}
  </main>;
}
