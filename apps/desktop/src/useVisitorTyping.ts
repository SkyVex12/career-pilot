import { useEffect, useRef } from "react";
import { rest } from "./api";
import type { SupportThread } from "./supportThread";

export function useVisitorTyping(thread: SupportThread, id?: string) {
  const publisher = useRef<{ update(): void; stop(): void } | null>(null);
  useEffect(() => {
    if (!id) return;
    const conversationId = id;
    let timer: number | undefined;
    let active = false;
    let heartbeat = 0;
    let next: boolean | undefined;
    let sending = false;
    // Publish stop after an in-flight heartbeat, including when leaving this chat.
    async function publish(value: boolean) {
      next = value;
      if (sending) return;
      sending = true;
      try {
        while (next !== undefined) {
          const typing = next;
          next = undefined;
          try { await rest.supportTyping(thread.scope, conversationId, typing); } catch { /* Presence expires on the server. */ }
        }
      } finally { sending = false; }
    }
    function stop() {
      window.clearTimeout(timer);
      if (active) { active = false; void publish(false); }
    }
    publisher.current = { stop, update() {
      if (!active || Date.now() - heartbeat > 2750) { active = true; heartbeat = Date.now(); void publish(true); }
      window.clearTimeout(timer);
      timer = window.setTimeout(stop, 2000);
    } };
    window.addEventListener("blur", stop);
    return () => { window.removeEventListener("blur", stop); stop(); publisher.current = null; };
  }, [thread, id]);
  return publisher;
}
