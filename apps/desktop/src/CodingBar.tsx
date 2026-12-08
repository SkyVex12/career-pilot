// Pending screenshots float above the composer; capture and solve hotkeys stay unchanged.
import { useEffect, useState } from "react";
import { api, inTauri, onShotError, onShots, type ShotView } from "./api";
import { useToast } from "./ui";

export function shotTitle(s: ShotView): string {
  const kb = Math.max(1, Math.round(s.bytes / 1024));
  const from = s.source === "monitor" ? "screen" : s.title || (s.source === "attachment" ? "image" : "window");
  return `${from} · ${s.width}×${s.height} · ${kb} KB · ${s.capture_ms + s.encode_ms} ms`;
}


export function useScreenshotTray(sessionId: string | null) {
  const [shots, setShots] = useState<ShotView[]>([]);
  const toast = useToast();
  useEffect(() => {
    if (!inTauri) return;
    let active = true; let updated = false;
    // An old native event can arrive after the next session's composer mounts.
    const current = (items: ShotView[]) => items.every(shot => shot.attachment_session ? shot.attachment_session === sessionId : shot.source !== "attachment");
    void api.codingShots().then(s => { if (active && !updated && Array.isArray(s) && current(s)) setShots(s); }, () => undefined);
    const offs = [onShots(s => {
      if (active && current(s)) { updated = true; setShots(s); }
    }), onShotError(error => { if (active) toast({ tone:"error", text:error }); })];
    return () => { active = false; offs.forEach(p => void p.then(off => off())); };
  }, [sessionId, toast]);
  return shots;
}

export function CodingBar({ shots, disabled }: { shots: ShotView[]; disabled?: boolean }) {
  const toast = useToast();
  if (!shots.length) return null;
  return <ol className="ov-screenshot-tray" aria-label="Screenshots ready to answer">
    {shots.map((shot, i) => <li key={shot.id} className="ov-shot" title={shotTitle(shot)}>
      <img src={shot.url} alt={"Screenshot " + (i + 1) + ": " + (shot.title || "screen")} />
      <button type="button" className="ov-shot-x" aria-label={"Remove screenshot " + (i + 1)} disabled={disabled} onClick={() => void api.codingRemoveShot(shot.id).catch(e => toast({ tone:"error", text:String(e) }))}>×</button>
    </li>)}
  </ol>;
}
