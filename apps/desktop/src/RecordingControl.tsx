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
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  const close = useCallback(() => setOpen(false), []);

  useEffect(() => () => {
    if (owner.current) {
      owner.current = null;
      void stopLocalRecording().catch(() => undefined);
    }
  }, []);
  useEffect(() => {
    if (started === null) return;
    const timer = window.setInterval(() => setElapsed(performance.now() - started), 500);
    return () => window.clearInterval(timer);
  }, [started]);

  async function start() {
    if (!sessionId || owner.current) return;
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
          setOpen(true);
        } else if (result.recording) setFeedback("Recording saved on this device.");
      });
      if (owner.current !== request) return;
      setElapsed(0); setStarted(performance.now()); setPhase("recording");
    } catch (reason) {
      if (owner.current !== request) return;
      owner.current = null;
      setPhase("idle");
      if (!(reason instanceof DOMException && reason.name === "AbortError")) {
        setError(reason instanceof Error ? reason.message : String(reason)); setOpen(true);
      }
    }
  }

  async function stop() {
    const request = owner.current;
    if (!request) return;
    setPhase("stopping");
    try {
      await stopLocalRecording();
    } catch (reason) {
      if (owner.current === request) { setError(reason instanceof Error ? reason.message : String(reason)); setOpen(true); }
    } finally {
      if (owner.current === request) { owner.current = null; setStarted(null); setPhase("idle"); }
    }
  }

  return <>
    {phase === "idle" ? <IconButton ref={trigger} label="Record session" title="Recording options" size="sm" disabled={!sessionId}
      aria-expanded={open} aria-controls={open ? id : undefined} icon={<Icon name="video" size={16} />}
      onClick={() => { setError(""); setOpen(current => !current); }} />
      : <button type="button" className="ov-recording-stop" disabled={phase === "stopping"} onClick={() => void stop()}
          aria-label={phase === "starting" ? "Cancel recording start" : "Stop recording"}
          title={phase === "starting" ? "Cancel recording start" : "Stop recording"}>
          <span className="ov-recording-stop-mark" aria-hidden="true" />
          <span>{phase === "starting" ? "Starting…" : phase === "stopping" ? "Saving…" : `${clock(elapsed)} · Stop`}</span>
        </button>}
    {feedback && <span className="ui-visually-hidden" role="status">{feedback}</span>}
    {open && phase === "idle" && <RecordingMenu id={id} trigger={trigger} source={source}
      select={value => { setSource(value); setError(""); }} error={error} close={close} start={() => void start()} />}
  </>;
}
