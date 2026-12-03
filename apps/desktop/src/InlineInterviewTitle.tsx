import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { rest, type WorkspaceRequestScope } from "./api";

export function InlineInterviewTitle({ sessionId, title, historyTitle, workspaceScope, onSaved, onWrite }: {
  sessionId: string;
  title: string;
  historyTitle: string | null;
  workspaceScope?: WorkspaceRequestScope;
  onSaved: (title: string | null) => void;
  onWrite?: (sessionId: string, request: Promise<boolean> | null) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const startedWith = useRef("");
  const pending = useRef(false);
  const restoreFocus = useRef(false);
  const input = useRef<HTMLInputElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const mounted = useRef(false);
  const errorId = useId();
  const editing = draft !== null;
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      onWrite?.(sessionId, null);
    };
  }, [sessionId, onWrite]);
  useLayoutEffect(() => {
    if (editing) {
      input.current?.focus();
      input.current?.select();
    } else if (restoreFocus.current) {
      trigger.current?.focus();
      restoreFocus.current = false;
    }
  }, [editing]);

  function finish(focus: boolean) {
    onWrite?.(sessionId, null);
    restoreFocus.current = focus && document.activeElement === input.current;
    setError("");
    setDraft(null);
  }

  async function save(focus: boolean) {
    if (draft === null || pending.current) return;
    const value = draft.trim();
    if (value === startedWith.current || (value || null) === historyTitle) {
      finish(focus);
      return;
    }
    pending.current = true;
    setSaving(true);
    setError("");
    try {
      const request = rest.updateSessionTitle(sessionId, value || null, workspaceScope);
      onWrite?.(sessionId, request.then(() => true, () => false));
      const saved = await request;
      if (mounted.current) {
        finish(focus);
        onSaved(saved.history_title);
      }
    } catch (reason) {
      if (mounted.current) setError(String(reason));
    } finally {
      pending.current = false;
      if (mounted.current) setSaving(false);
    }
  }

  if (draft === null) return <button ref={trigger} type="button" className="history-edit-title ui-truncate"
    aria-label={`Edit title: ${title}`} onClick={() => { startedWith.current = title; setDraft(title); }}>
    {title}
  </button>;
  return <span className="history-title-editor">
    <input ref={input} className="history-title-input" aria-label="Session title" value={draft}
      maxLength={200} readOnly={saving} aria-busy={saving || undefined}
      aria-invalid={Boolean(error) || undefined} aria-describedby={error ? errorId : undefined}
      onChange={event => { setDraft(event.target.value); setError(""); }}
      onBlur={() => void save(false)}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Escape") {
          event.preventDefault();
          if (!pending.current) finish(true);
        } else if (event.key === "Enter") {
          event.preventDefault();
          void save(true);
        }
      }} />
    {error && <span className="ui-field-error" id={errorId} role="alert">{error}</span>}
  </span>;
}
