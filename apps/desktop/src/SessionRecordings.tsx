import { useEffect, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { inTauri } from "./api";
import { clock } from "./postcall";
import { deleteLocalRecording, listLocalRecordings, openLocalRecording, revealLocalRecording, type LocalRecording } from "./localRecording";
import { Banner, Button, ConfirmDialog, EmptyState, SkeletonList } from "./ui";
import { Icon } from "./ui/Icon";
import "./sessionRecordings.css";

function RecordingPlayer({ clip, onExternalError }: { clip: LocalRecording; onExternalError: (error: string) => void }) {
  const [failed, setFailed] = useState(false);
  const [resolution, setResolution] = useState("");
  const src = convertFileSrc(clip.session_id, "recording") + "/" + encodeURIComponent(clip.id);
  if (failed) {
    return <div className="sd-record-player-error"><Banner tone="warning" action={
      <Button size="sm" onClick={() => void openLocalRecording(clip.session_id, clip.id).catch(e => onExternalError(String(e)))}>Open in system player</Button>
    }>This recording couldn’t play here.</Banner></div>;
  }
  const media = { src, controls: true, autoPlay: true, preload: "metadata", "aria-label": "Session recording", onError: () => setFailed(true) };
  return <figure className="sd-record-player">
    {clip.mode === "screen"
      ? <video {...media} playsInline onLoadedMetadata={({ currentTarget }) => {
        if (currentTarget.videoWidth && currentTarget.videoHeight) setResolution(`${currentTarget.videoWidth} × ${currentTarget.videoHeight}`);
      }} />
      : <audio {...media} />}
    {resolution && <figcaption>{resolution}</figcaption>}
  </figure>;
}

export function SessionRecordings({ sessionId }: { sessionId: string }) {
  const [clips, setClips] = useState<LocalRecording[] | null>(null);
  const [error, setError] = useState("");
  const [round, setRound] = useState(0);
  const [playing, setPlaying] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<LocalRecording | null>(null);
  useEffect(() => {
    let active = true;
    let request = 0;
    const load = async () => {
      const index = ++request;
      try {
        const rows = inTauri ? await listLocalRecordings(sessionId) : [];
        if (active && request === index) { setClips(rows); setError(""); }
      } catch (e) { if (active && request === index) setError(String(e)); }
    };
    void load();
    const subscription = inTauri ? listen<string>("local-recordings-changed", e => {
      if (active && e.payload === sessionId) void load();
    }) : null;
    return () => { active = false; void subscription?.then(off => off()).catch(() => undefined); };
  }, [sessionId, round]);

  return <section className="sd-reading sd-recordings" aria-label="Recordings on this device">
    {error && <Banner tone="danger" action={<Button size="sm" onClick={() => setRound(n => n + 1)}>Retry</Button>}>{error}</Banner>}
    {!clips && !error && <SkeletonList rows={2} label="Loading recordings" />}
    {clips?.length === 0 && <EmptyState icon={<Icon name="monitor" size={26} />} title="No recordings on this device">
      Choose Record session in the overlay to save your screen, microphone and call audio here.
    </EmptyState>}
    {clips && clips.length > 0 && <>
      <h2>On this device</h2>
      <ul>{clips.map(clip => <li key={clip.id}>
        <Icon name={clip.mode === "screen" ? "monitor" : "mic"} size={20} />
        <div className="sd-record-details"><strong>{clip.mode === "screen" ? "Screen and audio" : "Audio recording"}</strong>
          <span><time dateTime={new Date(clip.started_at_ms).toISOString()}>{new Date(clip.started_at_ms).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</time> · {clock(clip.duration_ms)} · {clip.size_bytes < 1048576 ? Math.ceil(clip.size_bytes / 1024) + " KB" : (clip.size_bytes / 1048576).toFixed(1) + " MB"}
            {clip.interrupted && " · Interrupted"}</span>
        </div>
        <div className="sd-record-actions">
          <Button size="sm" aria-expanded={playing === clip.id} onClick={() => setPlaying(current => current === clip.id ? null : clip.id)}>{playing === clip.id ? "Close player" : "Play"}</Button>
          <Button size="sm" onClick={() => void revealLocalRecording(sessionId, clip.id).catch(e => setError(String(e)))}>Show in folder</Button>
          <Button size="sm" variant="ghost" onClick={() => setDeleting(clip)}>Delete</Button>
        </div>
        {playing === clip.id && <RecordingPlayer clip={clip} onExternalError={setError} />}
      </li>)}</ul>
    </>}
    <ConfirmDialog open={deleting !== null} onOpenChange={open => { if (!open) setDeleting(null); }} title="Delete this recording?" confirmLabel="Delete recording" onConfirm={async () => {
      if (!deleting) return;
      await deleteLocalRecording(sessionId, deleting.id);
      setClips(previous => previous?.filter(clip => clip.id !== deleting.id) ?? null);
      setPlaying(current => current === deleting.id ? null : current);
      setDeleting(null);
    }}>This removes the recording file from this device.</ConfirmDialog>
  </section>;
}
