import { useCallback, useEffect, useId, useRef, useState, type RefObject } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { inTauri } from "./api";
import { isWindows } from "./platform";
import { Button, IconButton } from "./ui";
import { Icon } from "./ui/Icon";

const choices = [
  { rating: "yes", label: "Yes", icon: "check" },
  { rating: "partially", label: "Partially", icon: "minus" },
  { rating: "no", label: "No", icon: "close" },
] as const;

type Rating = typeof choices[number]["rating"];

export function EndedSessionFeedback({ sessionId, nextFocus }: {
  sessionId: string;
  nextFocus: RefObject<HTMLButtonElement | null>;
}) {
  const [offered, setOffered] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  const panel = useRef<HTMLElement>(null);
  const active = useRef(false);
  const writing = useRef(false);
  const revision = useRef(0);
  const questionId = useId();

  const hide = useCallback(() => {
    if (panel.current?.contains(document.activeElement)) nextFocus.current?.focus();
    setOffered(false);
  }, [nextFocus]);

  useEffect(() => {
    if (!inTauri || !isWindows()) return;
    active.current = true;
    let disposed = false;
    async function refresh() {
      const request = ++revision.current;
      const pending = await invoke<boolean>("pending_session_feedback", { sessionId }).catch(() => false);
      if (disposed || request !== revision.current) return;
      if (pending) setOffered(true);
      else hide();
    }
    // Subscribe before reading so an offer created as the review opens cannot be missed.
    const subscription = listen<string>("copilot://session-feedback-changed", event => {
      if (!disposed && event.payload === sessionId) void refresh();
    });
    void subscription.catch(() => {}).then(() => { if (!disposed) void refresh(); });
    return () => {
      disposed = true;
      active.current = false;
      void subscription.then(unlisten => unlisten()).catch(() => {});
    };
  }, [sessionId, hide]);

  async function respond(rating?: Rating) {
    if (writing.current) return;
    writing.current = true;
    setSaving(true);
    setError(false);
    try {
      if (rating) await invoke<boolean>("choose_session_feedback", { sessionId, rating });
      else await invoke<boolean>("dismiss_session_feedback", { sessionId });
      // A false result also closes the card when Windows already handled the prompt.
      if (active.current) { ++revision.current; hide(); }
    } catch {
      if (active.current) setError(true);
    } finally {
      writing.current = false;
      if (active.current) setSaving(false);
    }
  }

  if (!offered) return null;
  return <section ref={panel} className="sd-feedback" aria-labelledby={questionId} aria-busy={saving || undefined}>
    <strong id={questionId}>Did CoRuby’s AI answers help during your session?</strong>
    <div className="sd-feedback-choices">
      {choices.map(({ rating, label, icon }) => <Button key={rating} size="sm" aria-disabled={saving}
        icon={<Icon name={icon} size={15} />} onClick={() => void respond(rating)}>{label}</Button>)}
    </div>
    <IconButton className="sd-feedback-dismiss" size="sm" label="Dismiss session feedback" aria-disabled={saving}
      icon={<Icon name="close" size={15} />} onClick={() => void respond()} />
    {error && <span className="ui-field-error" role="alert">Couldn’t save that change. Try again.</span>}
  </section>;
}
