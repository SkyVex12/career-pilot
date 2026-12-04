import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { Button, IconButton } from "./ui/Button";
import { Icon } from "./ui/Icon";
import { CoRubyWordmark, RubyMark } from "./ui/RubyMark";
import "./backgroundSuggestion.css";

export type CallSuggestion = {
  id: string;
  platform: string;
  kind: "start" | "end";
  phase?: "incoming" | "active" | null;
};

const VISIBLE_LIFETIME_MS = 20_000;

function suggestionTitle(suggestion: CallSuggestion) {
  if (suggestion.kind === "end") return "Call may have ended";
  if (suggestion.phase === "incoming") return `Incoming ${suggestion.platform} call`;
  if (suggestion.platform === "Browser" || suggestion.platform === "Zoom") return "AI assistant is ready";
  return `${suggestion.platform} call detected`;
}

type OfferLifetime = { id: string; remaining: number; expired: boolean };

/** The same offer can be withdrawn temporarily while Windows suppresses notifications. */
function useStartCountdown(
  id: string | null,
  dismiss: (id: string) => void,
  lifetime: React.RefObject<OfferLifetime | null>,
) {
  const bar = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    if (!id) return;
    if (id !== lifetime.current?.id) lifetime.current = { id, remaining: VISIBLE_LIFETIME_MS, expired: false };
    const offer = lifetime.current;
    const remaining = offer.remaining;
    if (offer.expired) return;

    bar.current?.style.setProperty("--countdown-from", String(remaining / VISIBLE_LIFETIME_MS));
    bar.current?.style.setProperty("--countdown-duration", `${remaining}ms`);
    const started = performance.now();
    const timer = window.setTimeout(() => {
      if (document.hidden) return;
      offer.expired = true;
      dismiss(id);
    }, remaining);
    return () => {
      window.clearTimeout(timer);
      offer.remaining = Math.max(0, remaining - (performance.now() - started));
    };
  }, [id, dismiss, lifetime]);
  return bar;
}

/** This local window only reads and responds to native call suggestions. */
export function BackgroundSuggestion() {
  const [suggestion, setSuggestion] = useState<CallSuggestion | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [visible, setVisible] = useState(() => !document.hidden);
  const current = useRef<CallSuggestion | null>(null);
  const revision = useRef(0);
  const submitting = useRef<string | null>(null);
  const lifetime = useRef<OfferLifetime | null>(null);

  useEffect(() => {
    let alive = true;
    const show = (value: CallSuggestion | null) => {
      if (current.current?.id !== value?.id) setError(null);
      current.current = value;
      setSuggestion(value);
    };
    const load = async () => {
      const read = ++revision.current;
      try {
        const value = await invoke<CallSuggestion | null>("background_suggestion");
        if (alive && read === revision.current) show(value);
      } catch (e) {
        if (alive && read === revision.current) setError(String(e));
      }
    };
    const listener = listen<CallSuggestion | null>("copilot://call-suggestion", ({ payload }) => {
      if (!alive) return;
      if (payload === null) {
        revision.current++;
        show(null);
      } else {
        void load();
      }
    });
    void listener.then(() => { if (alive) void load(); }).catch(e => { if (alive) setError(String(e)); });
    const visibilityChanged = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", visibilityChanged);
    visibilityChanged();
    return () => {
      alive = false;
      current.current = null;
      document.removeEventListener("visibilitychange", visibilityChanged);
      void listener.then(stop => stop()).catch(() => {});
    };
  }, []);

  const respond = useCallback(async (id: string, accept: boolean) => {
    if (current.current?.id !== id || submitting.current === id) return;
    submitting.current = id;
    setBusyId(id);
    setError(null);
    try {
      await invoke("background_respond", { id, accept });
      if (lifetime.current?.id === id) lifetime.current = null;
      if (current.current?.id === id) {
        revision.current++;
        current.current = null;
        setSuggestion(null);
      }
    } catch (e) {
      if (current.current?.id === id) setError(String(e));
    } finally {
      if (submitting.current === id) {
        submitting.current = null;
        setBusyId(null);
      }
    }
  }, []);
  const dismiss = useCallback((id: string) => { void respond(id, false); }, [respond]);
  const busy = !!suggestion && busyId === suggestion.id;
  const timedId = suggestion?.kind === "start" && visible && !busy ? suggestion.id : null;
  const countdown = useStartCountdown(timedId, dismiss, lifetime);

  if (!suggestion && !error) return null;
  return <main className="call-notice" aria-label="CoRuby call suggestion">
    <div className="call-notice-message">
      <span className="call-notice-mark" aria-hidden="true"><RubyMark /></span>
      <div className="call-notice-copy" aria-live="polite">
        {error
          ? <p className="call-notice-error" role="alert">{error}</p>
          : suggestion && <h1>{suggestionTitle(suggestion)}</h1>}
        <span className="call-notice-source"><CoRubyWordmark /></span>
      </div>
    </div>
    {suggestion && <div className="call-notice-actions">
      <Button size="sm" variant="primary" disabled={busy} onClick={() => void respond(suggestion.id, true)}>
        {suggestion.kind === "end" ? "Review end session" : "Open setup"}
      </Button>
      <IconButton className="call-notice-dismiss" label="Not now" size="sm" icon={<Icon name="close" size={12} />}
        disabled={busy} onClick={() => dismiss(suggestion.id)} />
    </div>}
    {timedId && <span className="call-notice-track" aria-hidden="true">
      <span className="call-notice-countdown" key={timedId} ref={countdown} />
    </span>}
  </main>;
}
