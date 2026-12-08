import { useEffect, useRef, useState } from "react";
import { startLocalRecording, stopLocalRecording, type RecordingMode } from "./localRecording";
import { clock } from "./postcall";
import { Button, Dialog, IconButton } from "./ui";
import "./recordingControl.css";

type Phase = "idle" | "starting" | "recording" | "stopping";

export function RecordingControl({ sessionId }: { sessionId: string | null }) {
  return <SessionRecording key={sessionId ?? ""} sessionId={sessionId} />;
}

function SessionRecording({ sessionId }: { sessionId: string | null }) {
  const [phase, setPhase] = useState<Phase>("idle");
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<RecordingMode>("audio");
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState("");
  const [started, setStarted] = useState<number | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const owner = useRef<symbol | null>(null);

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
    setError(""); setFeedback(""); setPhase("starting");
    try {
      await startLocalRecording(sessionId, mode, result => {
        if (owner.current !== request) return;
        owner.current = null;
        setPhase("idle"); setStarted(null);
        if (result.error) {
          setError(result.recording ? `A partial recording was saved on this device. ${result.error}` : result.error);
          setOpen(true);
        } else if (result.recording) setFeedback("Recording saved on this device.");
      });
      if (owner.current !== request) return;
      setElapsed(0); setStarted(performance.now()); setPhase("recording"); setOpen(false);
    } catch (reason) {
      if (owner.current !== request) return;
      owner.current = null;
      setPhase("idle");
      if (!(reason instanceof DOMException && reason.name === "AbortError")) setError(String(reason instanceof Error ? reason.message : reason));
    }
  }

  async function stop() {
    const request = owner.current;
    if (!request) return;
    setPhase("stopping");
    try {
      await stopLocalRecording();
    } catch (reason) {
      if (owner.current === request) { setError(String(reason instanceof Error ? reason.message : reason)); setOpen(true); }
    } finally {
      if (owner.current === request) { owner.current = null; setStarted(null); setPhase("idle"); }
    }
  }

  function changeOpen(next: boolean) {
    if (!next && phase === "starting") void stop();
    setOpen(next);
  }

  const active = phase === "recording" || phase === "stopping";
  return <>
    {active ? <button type="button" className="ov-recording-stop" aria-label="Stop recording" aria-description={`Elapsed ${clock(elapsed)}`} title="Stop recording"
      disabled={phase === "stopping"} onClick={() => void stop()}>
      <span className="ov-recording-stop-mark" aria-hidden="true" /><span aria-hidden="true">{phase === "stopping" ? "Saving…" : `${clock(elapsed)} · Stop`}</span>
    </button> : <IconButton label="Record session" size="sm" disabled={!sessionId || phase === "starting"}
      aria-haspopup="dialog" aria-expanded={open} icon={<span aria-hidden="true" className="ov-record-mark" />}
      onClick={() => { setError(""); setOpen(true); }} />}
    {feedback && <span className="ui-visually-hidden" role="status">{feedback}</span>}
    <Dialog open={open} onOpenChange={changeOpen} title="Record session" size="sm"
      description="Get everyone’s consent before recording. Your recording is saved on this device in History."
      footer={<><Button onClick={() => changeOpen(false)}>Cancel</Button><Button variant="primary" loading={phase === "starting"} disabled={active || !sessionId} onClick={() => void start()}>Start recording</Button></>}>
      <fieldset className="ov-recording-choices" disabled={phase !== "idle"}>
        <legend className="ui-visually-hidden">Recording content</legend>
        <label><input type="radio" name="session-recording-content" value="audio" checked={mode === "audio"} onChange={() => setMode("audio")} />
          <span><strong>Audio only</strong><small>Microphone and call audio</small></span></label>
        <label><input type="radio" name="session-recording-content" value="screen" checked={mode === "screen"} onChange={() => setMode("screen")} />
          <span><strong>Screen and audio</strong><small>Choose a screen or window to include</small></span></label>
      </fieldset>
      {error && <p className="ov-recording-error" role="alert">{error}</p>}
    </Dialog>
  </>;
}
