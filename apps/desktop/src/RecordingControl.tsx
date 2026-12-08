import { useCallback, useEffect, useId, useRef, useState } from "react";
import { startLocalRecording, stopLocalRecording } from "./localRecording";
import type { NativeScreenSource } from "./nativeScreen";
import { clock } from "./postcall";
import { RecordingMenu } from "./RecordingMenu";
import { IconButton } from "./ui";
import { Icon } from "./ui/Icon";
import "./recordingControl.css";

type Phase = "idle" | "starting" | "recording" | "stopping";

export function RecordingControl({ sessionId }: { sessionId: string | null }) {
  return <SessionRecording key={sessionId ?? ""} sessionId={sessionId} />;
}

function SessionRecording({ sessionId }: { sessionId: string | null }) {
  const [phase, setPhase] = useState<Phase>("idle");
  const [open, setOpen] = useState(false);
  const [source, setSource] = useState<NativeScreenSource | null>(null);
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState("");
  const [started, setStarted] = useState<number | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const owner = useRef<symbol | null>(null);
  const stopping = useRef(false);
  const primary = useRef<HTMLButtonElement>(null);
  const focusAfterAction = useRef<HTMLButtonElement | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  const close = useCallback(() => setOpen(false), []);

  const busy = phase === "starting" || phase === "stopping";
  const recording = phase === "recording";
  useEffect(() => {
    if (busy || !focusAfterAction.current) return;
    if (document.activeElement === document.body) focusAfterAction.current.focus({ preventScroll: true });
    focusAfterAction.current = null;
  }, [busy, phase]);
  useEffect(() => () => {
    if (owner.current) {
      owner.current = null;
      if (!stopping.current) void stopLocalRecording().catch(() => undefined);
    }
  }, []);
  useEffect(() => {
    if (started === null) return;
    const timer = window.setInterval(() => setElapsed(performance.now() - started), 500);
    return () => window.clearInterval(timer);
  }, [started]);

  async function start() {
    if (!sessionId || owner.current || stopping.current) return;
    const request = Symbol();
    owner.current = request;
    setOpen(false); setError(""); setFeedback(""); setPhase("starting");
    try {
      await startLocalRecording(sessionId, source, result => {
        if (owner.current !== request) return;
        owner.current = null;
        setPhase("idle"); setStarted(null);
        if (result.error) {
          setError(result.recording ? `A partial recording was saved on this device. ${result.error}` : result.error);
        } else if (result.recording) setFeedback("Recording saved on this device.");
      });
      if (owner.current !== request) return;
      setElapsed(0); setStarted(performance.now()); setPhase("recording");
    } catch (reason) {
      if (owner.current !== request) return;
      owner.current = null;
      setPhase("idle");
      if (!(reason instanceof DOMException && reason.name === "AbortError")) {
        setError(reason instanceof Error ? reason.message : String(reason));
      }
    }
  }

  async function stop() {
    const request = owner.current;
    if (!request || stopping.current) return;
    stopping.current = true;
    setOpen(false); setError(""); setPhase("stopping");
    try {
      await stopLocalRecording();
    } catch (reason) {
      if (owner.current === request) setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      stopping.current = false;
      if (owner.current === request) { owner.current = null; setStarted(null); setPhase("idle"); }
    }
  }

  function toggleRecording(fromMenu: boolean) {
    if (busy || !sessionId) return;
    focusAfterAction.current = fromMenu ? trigger.current : primary.current;
    if (recording) void stop();
    else void start();
  }

  const actionLabel = phase === "starting" ? "Starting recording" : phase === "stopping" ? "Saving recording"
    : recording ? "Stop recording" : "Record session";
  return <>
    <div className="ov-recording-controls" role="group" aria-label="Session recording">
      <IconButton ref={primary} label={actionLabel} size="sm" className="ov-recording-primary" disabled={!sessionId || busy}
        title={phase === "idle" ? "Record screen and audio · " + (source?.title ?? "Monitor with overlay") : actionLabel}
        aria-busy={busy || undefined}
        icon={phase === "idle" ? <Icon name="video" size={16} /> : <span className="ov-recording-time">
          <span className="ov-recording-stop-mark" />
          {phase === "starting" ? "Starting…" : phase === "stopping" ? "Saving…" : clock(elapsed)}
        </span>} onClick={() => toggleRecording(false)} />
      <IconButton ref={trigger} label="Recording options" size="sm" className="ov-recording-arrow" disabled={!sessionId || busy}
        aria-expanded={open} aria-controls={open ? id : undefined} icon={<Icon name="chevronDown" size={13} />}
        onClick={() => setOpen(current => !current)} />
    </div>
    {feedback && <span className="ui-visually-hidden" role="status">{feedback}</span>}
    {error && !open && <p className="ov-rec-notice" role="alert">{error}
      <IconButton label="Dismiss recording message" size="sm" icon={<Icon name="close" size={13} />} onClick={() => setError("")} />
    </p>}
    {open && !busy && <RecordingMenu id={id} trigger={trigger} source={source} recording={recording}
      select={value => { setSource(value); setError(""); }} error={error} close={close} toggleRecording={() => toggleRecording(true)} />}
  </>;
}
