import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { inTauri } from "./api";

const listeners = new Set<() => void>();
const starting = new Set<symbol>();
const localQuiet = () => starting.size > 0;
const subscribe = (callback: () => void) => { listeners.add(callback); return () => { listeners.delete(callback); }; };
function changed() { for (const callback of listeners) callback(); }

/** Cover renderer preflight before native host/join or mock startup has claimed its session. */
export function holdSessionNotifications() {
  const owner = Symbol();
  starting.add(owner);
  changed();
  return () => { if (starting.delete(owner)) changed(); };
}

export function useSessionNotificationQuiet(running = false) {
  const local = useSyncExternalStore(subscribe, localQuiet);
  const [native, setNative] = useState(inTauri);
  useEffect(() => {
    if (!inTauri) return;
    let active = true, known = false, revision = 0;
    const refresh = async () => {
      const ticket = ++revision;
      try {
        const busy = await invoke<boolean>("session_notification_quiet");
        if (active && ticket === revision && (typeof busy === "boolean" || !known)) {
          known = typeof busy === "boolean";
          setNative(busy === true);
        }
      } catch {
        if (active && ticket === revision && !known) setNative(false);
      }
    };
    const subscription = listen<boolean>("copilot://session-notification-quiet", ({ payload }) => {
      if (!active) return;
      // A release may arrive behind a new session's start. Only a current read can unmute.
      if (payload) {
        known = true;
        setNative(true);
      }
      void refresh();
    });
    void subscription.catch(() => {}).then(() => { if (active) void refresh(); });
    window.addEventListener("focus", refresh);
    return () => {
      active = false;
      window.removeEventListener("focus", refresh);
      void subscription.then(off => off()).catch(() => {});
    };
  }, []);
  return running || local || native;
}

// Serialize across successive mock presenters; a delayed release must never undo a newer entry.
let mockWrites: Promise<void> = Promise.resolve();
function setMockQuiet(sessionId: string, active: boolean) {
  if (!inTauri) return Promise.resolve();
  const update = mockWrites.then(() => invoke<void>("set_mock_notification_quiet", { sessionId, active }));
  mockWrites = update.catch(() => {});
  return update;
}

export function useMockNotificationQuiet() {
  const hold = useRef<{ id: string; ready: Promise<void>; release: () => void } | null>(null);
  const leave = useCallback(() => {
    const previous = hold.current;
    if (!previous) return Promise.resolve();
    hold.current = null;
    return setMockQuiet(previous.id, false)
      .catch(() => setMockQuiet(previous.id, false))
      .finally(previous.release);
  }, []);
  const enter = useCallback(async () => {
    if (hold.current) return hold.current.ready;
    // This ID represents one local visit, including the time before the server assigns a session ID.
    const id = crypto.randomUUID();
    const release = holdSessionNotifications();
    const ready = setMockQuiet(id, true);
    hold.current = { id, release, ready };
    try { await ready; }
    catch (error) {
      if (hold.current?.id === id) await leave().catch(() => {});
      throw error;
    }
  }, [leave]);
  useEffect(() => () => { void leave().catch(() => {}); }, [leave]);
  return { enter, leave };
}
