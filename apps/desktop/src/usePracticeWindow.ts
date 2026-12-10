import { useEffect, useRef } from "react";
import { api, inTauri } from "./api";
import { supportsPracticeOverlay } from "./practiceOverlayBridge";

export function usePracticeWindow(sessionId: string | null, running: boolean, onError: (message: string) => void) {
  const supported = inTauri && supportsPracticeOverlay();
  const queue = useRef(Promise.resolve());
  const revision = useRef(0);
  const owned = useRef(false);
  const live = useRef(running);
  live.current = running;
  const show = (followWorkspace: boolean) => {
    if (!supported || live.current) return;
    const ticket = ++revision.current;
    queue.current = queue.current.then(async () => {
      if (revision.current !== ticket || live.current) return;
      await api.setClickThrough(false);
      if (revision.current !== ticket || live.current) return;
      await api.showOverlay(true, followWorkspace);
      owned.current = true;
    }).catch(() => {
      if (revision.current === ticket) onError("Could not open the floating overlay. You can continue the interview here.");
    });
  };
  const close = () => {
    revision.current++;
    queue.current = queue.current.then(async () => {
      if (owned.current && !live.current) await api.showOverlay(false);
      owned.current = false;
    }).catch(() => {});
    return queue.current;
  };
  useEffect(() => {
    if (!sessionId) return;
    show(true);
    return () => { void close(); };
  }, [sessionId, supported]);
  return { supported, show: () => show(false), close };
}
