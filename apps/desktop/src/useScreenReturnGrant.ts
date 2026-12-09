import { useCallback, useEffect, useRef, useState } from "react";
import { emit, listen } from "@tauri-apps/api/event";
import { inTauri, rest, type ScreenReturnGrant } from "./api";

const GRANT_CHANGED = "screen:return-grant";
const POLL_MS = 1000;
const MAX_READ_MS = 5000;
type Answer = { key: string; grant: ScreenReturnGrant | null; error: string | null };

/** Only the session id is broadcast. Each surface reads authorization for its own role. */
export function notifyReturnGrant(sessionId: string) {
  return emit(GRANT_CHANGED, sessionId).catch(() => undefined);
}

export function useScreenReturnGrant(sessionId: string | null, seatId?: string) {
  const key = sessionId && (seatId ? `seat/${sessionId}/${seatId}` : `host/${sessionId}`);
  const [answer, setAnswer] = useState<Answer | null>(null);
  const refreshRef = useRef<(() => void) | null>(null);
  const refresh = useCallback(() => refreshRef.current?.(), []);
  useEffect(() => {
    if (!inTauri || !sessionId || !key) return;
    let live = true, reading = false, epoch = 0;
    let timer: ReturnType<typeof setTimeout>;
    let deadline: ReturnType<typeof setTimeout>;
    const reject = (message: string) => setAnswer(previous =>
      previous?.key === key && previous.error === message ? previous : { key, grant: null, error: message });
    const poll = async () => {
      if (!live || reading) return;
      reading = true;
      const attempt = epoch;
      let expired = false;
      deadline = setTimeout(() => {
        expired = true;
        if (live && epoch === attempt) reject("Screen sharing authorization timed out.");
      }, MAX_READ_MS);
      let delay = POLL_MS;
      try {
        const grant = seatId ? await rest.helperReturnGrant(seatId) : await rest.hostReturnGrant(sessionId);
        if (live && !expired && attempt === epoch) {
          if (!grant || grant.session_id !== sessionId || (seatId && grant.seat_id && grant.seat_id !== seatId)) {
            throw new Error("The screen sharing grant changed.");
          }
          setAnswer(previous => {
            const old = previous?.grant;
            return previous?.key === key && old && old.revision === grant.revision &&
              old.grant_id === grant.grant_id && old.seat_id === grant.seat_id && old.quality === grant.quality
              ? previous : { key, grant, error: null };
          });
        }
      } catch (error) {
        if (live && attempt === epoch) reject(String(error));
        delay = /HTTP 404/.test(String(error)) ? 10000 : POLL_MS;
      } finally {
        clearTimeout(deadline);
        reading = false;
        if (live) timer = setTimeout(() => void poll(), attempt === epoch ? delay : 0);
      }
    };
    const wake = () => {
      epoch++;
      clearTimeout(timer);
      if (!reading) void poll();
    };
    refreshRef.current = wake;
    const off = listen<string>(GRANT_CHANGED, event => {
      if (event.payload === sessionId) {
        setAnswer(null);
        wake();
      }
    }).catch(() => undefined);
    void poll();
    return () => {
      live = false;
      refreshRef.current = null;
      clearTimeout(timer);
      clearTimeout(deadline);
      void off.then(stop => stop?.());
      setAnswer(null);
    };
  }, [sessionId, seatId, key]);
  return { grant: answer?.key === key ? answer?.grant : null, error: answer?.key === key ? answer?.error : null, refresh };
}
