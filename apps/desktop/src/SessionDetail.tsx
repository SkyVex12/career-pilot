import { useSessionNoteDrafts, type SessionNoteDraft } from "./SessionNoteDrafts";
import { openAsk } from "./Ask";
// One call after it ended: the Call screen right after it ends, and a past call opened from
// History. Polls compact status for up to 5 minutes until the outputs are ready, then shows
// them; when the transcript was stored, also the call as the overlay showed it (Replay) and the
// plain transcript (Transcript).
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type Ref } from "react";
import { rest, POLL_READ, type InterviewIdentity, type OutputKind, type Replay, type SessionDetail as Detail, type WorkspaceRequestScope } from "./api";
import { useDataActivity } from "./usePolling";
import { ReplayAnswers } from "./AnswerReading";
import { ConversationView, ViewControls } from "./ConversationView";
import { useViewPrefs } from "./viewPreferences";
import { fromReplay } from "./session";
import { sessionDateTime } from "./shared";
import { OUTPUT_TITLES, isSummaryNotice, outputsInOrder, pollSession, transcriptRows, waitingText, type PollState, type TranscriptRow } from "./postcall";
import { Banner, Button, Card, ConfirmDialog, EmptyState, Field, Menu, PageHeader, Skeleton, SkeletonList, Spinner, Tabs, Textarea, useToast } from "./ui";
import { canEditInterviewIdentity, InterviewContext, sessionIdentity, sessionLabels, SessionTypeBadge } from "./calls";
import { InterviewIdentityEditor } from "./InterviewIdentityEditor";
import { InlineInterviewTitle } from "./InlineInterviewTitle";
import { SessionRecordings } from "./SessionRecordings";
import { SessionProjectChats } from "./ProjectChatHistory";
import { EndedSessionFeedback } from "./EndedSessionFeedback";
import { Icon } from "./ui/Icon";

export type TranscriptFocus = { sessionId: string; startMs?: number; channel?: "me" | "them"; segId?: number };

export function SessionReviewHeader({ title, titleLabel, mode, meta, actions, onClose }: {
  title: ReactNode; titleLabel?: string; mode?: Detail["mode"] | "mock_interview"; meta: ReactNode; actions: ReactNode; onClose?: () => void;
}) {
  return <PageHeader title={title} titleLabel={titleLabel} titleBadge={mode && <SessionTypeBadge mode={mode} />} meta={meta} actions={actions} back={onClose &&
    <Button variant="ghost" size="sm" onClick={onClose}>← Session history</Button>} />;
}

export function SessionTranscript({ rows, notice, focusKey, focusedRow, language }: {
  rows: TranscriptRow[]; notice?: ReactNode; focusKey?: string | null;
  focusedRow?: Ref<HTMLLIElement>; language?: string;
}) {
  if (!rows.length) return <EmptyState icon={<Icon name="mic" size={28} />} title="Nothing was transcribed" />;
  return <div className="sd-transcript-panel">
    <div className="sd-output-toolbar">
      {notice}
      <CopyButton text={rows.map(row => [row.at, row.who + ":", row.text].filter(Boolean).join(" ")).join("\n")} />
    </div>
    <ol className="sd-transcript">{rows.map(row => <li key={row.key} ref={row.key === focusKey ? focusedRow : undefined}
      aria-current={row.key === focusKey ? "location" : undefined}>
      <span className="sd-at ui-num">{row.at}</span>
      <span className={row.who === "You" ? "sd-who is-you" : "sd-who"}>{row.who}</span>
      <span className="sd-text" dir="auto" lang={language}>{row.key === focusKey ? <mark style={{ background:"var(--accent-soft)", color:"var(--accent)", borderRadius:3 }}>{row.text}</mark> : row.text}</span>
    </li>)}</ol>
  </div>;
}

export function SessionDetail({
  sessionId,
  onDeleted,
  onClose,
  identityFor = sessionIdentity,
  identityPending,
  editableIdentity,
  onIdentitySaved,
  workspaceScope,
  onTitleSaved,
  canReadAloud = false,
  justEnded = false,
  onNewCall,
  transcriptFocus,
}: {
  sessionId: string;
  onDeleted?: () => void;
  onClose?: () => void;
  identityFor?: (session: Detail) => InterviewIdentity;
  identityPending?: (session: Detail) => boolean;
  editableIdentity?: boolean;
  onIdentitySaved?: (identity: InterviewIdentity) => void;
  workspaceScope?: WorkspaceRequestScope;
  onTitleSaved?: (title: string | null) => void;
  /** The Call screen's view right after a call: "Session ended" and a New session button. */
  canReadAloud?: boolean;
  justEnded?: boolean;
  onNewCall?: () => void;
  /** Open a cited transcript moment only when it belongs to this session. */
  transcriptFocus?: TranscriptFocus;
}) {
  const newSessionButton = useRef<HTMLButtonElement>(null);
  const [state, setState] = useState<PollState>({ phase: "waiting", session: null, elapsedMs: 0, error: null });
  const [round, setRound] = useState(0); // bumped by "Look again"
  const [replayRound, setReplayRound] = useState(0);
  const active = useDataActivity();
  const [transcript, setTranscript] = useState<TranscriptRow[] | null>(null);
  const [replay, setReplay] = useState<Replay | null>(null);
  const [replayError, setReplayError] = useState<string | null>(null);
  const [tab, setTab] = useState("primary");
  const [deleting, setDeleting] = useState(false);
  const [editingIdentity, setEditingIdentity] = useState<string | null>(null);
  const [leaving, setLeaving] = useState<(() => void) | null>(null);
  const drafts = useSessionNoteDrafts();
  const [notes, setNotes] = useState<SessionNoteDraft>(() => drafts?.get(sessionId) ?? { id: sessionId, loaded: false, saved: "", draft: "" });
  useEffect(() => {
    if (notes.id !== sessionId) return;
    if (notes.draft !== notes.saved) drafts?.set(sessionId, notes);
    else drafts?.delete(sessionId);
  }, [drafts, notes, sessionId]);
  const [notesReview, setNotesReview] = useState<string | null>(null);
  const [savingNotes, setSavingNotes] = useState(false);
  const [notesError, setNotesError] = useState<string | null>(null);
  const [notesSaved, setNotesSaved] = useState(false);
  const notesEditor = useRef<HTMLTextAreaElement>(null);
  const focusedRow = useRef<HTMLLIElement>(null);
  const currentId = useRef(sessionId);
  currentId.current = sessionId;

  useEffect(() => {
    setTab("primary");
    setLeaving(null);
    setNotes(drafts?.get(sessionId) ?? { id: sessionId, loaded: false, saved: "", draft: "" });
    setNotesError(null);
    setNotesReview(null);
    setNotesSaved(false);
    setSavingNotes(false);
  }, [sessionId]);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    let last: Detail | null = null;
    pollSession(async () => {
      if (!last) return last = await rest.session(sessionId, round ? { refresh: true } : undefined);
      const status = await rest.sessionStatus(sessionId);
      return last = status.status === "ready" ? await rest.session(sessionId, POLL_READ) : { ...last, status: status.status };
    }, (s) => !cancelled && setState(s), { cancelled: () => cancelled });
    return () => { cancelled = true; };
  }, [sessionId, round, active]);

  useEffect(() => {
    setState({ phase: "waiting", session: null, elapsedMs: 0, error: null });
    setTranscript(null);
    setReplay(null);
    setReplayError(null);
  }, [sessionId]);

  const session = state.phase === "gone" ? null : state.session;
  const identity = session?.id === sessionId ? identityFor(session) : null;
  const { title, context } = session ? sessionLabels({ ...session, ...identity }) : { title: "Session", context: "" };
  const canEditIdentity = session && identity && editableIdentity !== false && canEditInterviewIdentity(session) && !identityPending?.(session);
  const stored = Boolean(session?.store_transcript);
  const outputs: [OutputKind, string | null][] = state.phase === "ready" ? outputsInOrder(state.session) : [];
  if (!outputs.some(([kind]) => kind === "summary")) {
    const position = outputs[0]?.[0] === "standup_report" ? 1 : 0;
    outputs.splice(position, 0, ["summary", null]);
  }
  const sessionFacts = session && facts(session);
  const matchingFocus = transcriptFocus?.sessionId === sessionId ? transcriptFocus : undefined;
  const wantsReplay = session?.id === sessionId && stored && state.phase === "ready" && (tab === "transcript" || tab === "replay" || !!matchingFocus);
  useEffect(() => {
    if (!active || !wantsReplay) return;
    let cancelled = false;
    setReplayError(null);
    void rest.replay(sessionId, replayRound ? { refresh: true } : undefined).then(r => {
      if (!cancelled) { setReplay(r); setTranscript(transcriptRows(r.segments)); }
    }, e => { if (!cancelled) setReplayError(String(e)); });
    return () => { cancelled = true; };
  }, [sessionId, wantsReplay, active, replayRound]);
  const focusKey = useMemo(() => {
    if (!matchingFocus || replay?.session_id !== sessionId) return null;
    if (matchingFocus.channel && Number.isInteger(matchingFocus.segId)) {
      const exact = replay.segments.find(s => s.channel === matchingFocus.channel && s.seg_id === matchingFocus.segId);
      if (exact) return `${exact.channel}:${exact.seg_id}`;
    }
    const at = matchingFocus.startMs;
    if (at === undefined || !Number.isFinite(at) || at < 0) return null;
    const containing = replay.segments.find(s => s.start_ms <= at && at <= s.end_ms);
    const nearest = containing ?? [...replay.segments].sort((a,b) => Math.abs(a.start_ms-at)-Math.abs(b.start_ms-at))[0];
    if (!nearest || (!containing && Math.abs(nearest.start_ms-at)>2000)) return null;
    return `${nearest.channel}:${nearest.seg_id}`;
  }, [sessionId, replay, matchingFocus?.sessionId, matchingFocus?.channel, matchingFocus?.segId, matchingFocus?.startMs]);
  useEffect(() => {
    if (matchingFocus && stored && state.phase === "ready") setTab("transcript");
  }, [sessionId, matchingFocus?.sessionId, matchingFocus?.channel, matchingFocus?.segId, matchingFocus?.startMs, stored, state.phase]);
  useEffect(() => {
    if (tab === "transcript" && focusKey) focusedRow.current?.scrollIntoView({ block:"center", behavior:"auto" });
  }, [tab, focusKey, transcript]);


  useEffect(() => {
    if (session?.id !== sessionId || typeof session.notes !== "string") return;
    const saved = session.notes;
    setNotes((current) => current.id === sessionId && current.loaded && current.draft !== current.saved ? current : { id: sessionId, loaded: true, saved, draft: saved, revision: session.revision });
  }, [sessionId, session?.id, session?.notes, session?.revision]);

  const leave = (action: () => void) => {
    if (notes.draft !== notes.saved) setLeaving(() => action);
    else action();
  };

  const saveNotes = async () => {
    const draft = notes.draft;
    setSavingNotes(true);
    setNotesError(null);
    setNotesSaved(false);
    try {
      const saved = await rest.saveSessionNotes(sessionId, draft, notes.revision);
      const cached = drafts?.get(sessionId);
      if (cached?.draft === draft) drafts?.delete(sessionId);
      else if (cached) drafts?.set(sessionId, { ...cached, saved: saved.notes, revision: saved.revision ?? cached.revision });
      if (currentId.current !== sessionId) return;
      setNotes((current) => ({ ...current, saved: saved.notes, revision: saved.revision ?? current.revision }));
      setNotesSaved(true);
      setNotesReview(null);
    } catch (e) {
      if (currentId.current === sessionId) setNotesError(String(e));
    } finally {
      if (currentId.current === sessionId) setSavingNotes(false);
    }
  };

  const reloadNotes = async () => {
    setSavingNotes(true);
    try {
      const latest = await rest.session(sessionId, { refresh: true });
      if (currentId.current !== sessionId) return;
      setNotes(current => ({ ...current, saved: latest.notes ?? "", revision: latest.revision }));
      setNotesReview(latest.notes ?? "");
      setNotesError(null);
    } catch (e) { if (currentId.current === sessionId) setNotesError(String(e)); }
    finally { if (currentId.current === sessionId) setSavingNotes(false); }
  };

  const pendingOutput = (
    <div className="sd-reading">
      {state.phase === "ready" && (
        <EmptyState icon={<Icon name="document" size={28} />} title="No summary">
          {stored ? "The transcript and replay are available in their tabs." : "No summary or transcript was stored for this session."}
        </EmptyState>
      )}
      {state.phase === "waiting" && (
        <div>
          <div className="ui-row-inline waiting-line" role="status"><Spinner size="sm" label={null} /><span>{waitingText(state, stored)}</span></div>
          <div className="ui-stack waiting-skeleton" aria-hidden="true"><Skeleton width="92%" height={12} /><Skeleton width="80%" height={12} /><Skeleton width="64%" height={12} /></div>
          {state.error && <p className="ui-field-hint">Still trying: {state.error}</p>}
        </div>
      )}
      {state.phase === "timeout" && <Banner tone="warning" action={<Button size="sm" onClick={() => setRound((r) => r + 1)}>Look again</Button>}>{waitingText(state, stored)}</Banner>}
      {state.phase === "gone" && <Banner tone="neutral">{waitingText(state, stored)}</Banner>}
    </div>
  );

  const notesPanel = (
    <div className="sd-reading sd-notes">
      {notes.loaded ? <>
        <Field label="Session notes" hint="Private notes saved with this session. The transcript setting does not affect these notes." hintMode="tooltip">
          <Textarea ref={notesEditor} rows={4} maxLength={20000} value={notes.draft} disabled={savingNotes} placeholder="Add reminders, questions or next steps…" onChange={(e) => { setNotes((n) => ({ ...n, draft: e.target.value })); setNotesSaved(false); }} />
        </Field>
        <div className="sd-notes-actions">
          <span className="ui-field-hint" role="status">{savingNotes ? "Saving…" : notes.draft !== notes.saved ? "Unsaved changes" : notesSaved ? "Saved" : ""}</span>
          <Button size="sm" disabled={savingNotes || notes.draft === notes.saved} onClick={() => { setNotes((n) => ({ ...n, draft: n.saved })); setNotesError(null); setNotesSaved(false); }}>Discard</Button>
          <Button size="sm" variant="primary" loading={savingNotes} disabled={notes.draft === notes.saved || notesError?.includes("HTTP 409")} onClick={saveNotes}>Save notes</Button>
        </div>
        {notesError && <Banner tone="danger" title="Could not save notes" action={notesError.includes("HTTP 409") ? <Button size="sm" onClick={reloadNotes} loading={savingNotes}>Load latest notes</Button> : <Button size="sm" onClick={saveNotes} loading={savingNotes}>Retry</Button>}>{notesError}</Banner>}
        {notesReview !== null && <Card title="Latest saved notes"><p>Your draft is preserved above. Review the saved version before saving again.</p><div className="feature-prose">{notesReview || "No saved notes."}</div></Card>}
      </> : <Banner tone="neutral">Notes are unavailable with this server version.</Banner>}
    </div>
  );

  const outputTabs = outputs.map(([kind, text], index) => {
    const content = text === null ? pendingOutput : kind === "summary" && isSummaryNotice(text) ? <section className="sd-reading sd-unavailable">
      <div><h2>{stored ? "No conversation was captured" : "No written summary"}</h2>
        <p>{stored ? "CoRuby did not receive a transcript for this session. Check microphone and system audio before your next session." : "The transcript wasn't saved, so a written summary isn't available. You can still keep your own notes."}</p>
        {notes.loaded && <Button size="sm" onClick={() => notesEditor.current?.focus()}>Add session notes</Button>}
      </div>
    </section> : <section className="sd-reading">
      <div className="sd-output-toolbar"><CopyButton text={text} /></div>
      <ReviewText text={text} />
      {kind === "standup_report" && session?.employer_id && <p className="ui-field-hint sd-output-note">Commitments are saved under Work context → Saved facts.</p>}
      {!stored && index === 0 && <p className="ui-field-hint detail-note">The transcript was not stored, so transcript and replay are unavailable.</p>}
    </section>;
    return {
      value: index === 0 ? "primary" : kind,
      label: OUTPUT_TITLES[kind],
      content: kind === "summary" && state.phase === "ready"
        ? <div className="sd-summary">{content}{notesPanel}</div>
        : content,
    };
  });

  const replayPanel = replayError ? (
    <Banner tone="danger" title="Could not load the replay" action={<Button size="sm" onClick={() => setReplayRound((r) => r + 1)}>Retry</Button>}>
      {replayError}
    </Banner>
  ) : replay ? (
    <CallReplay key={replay.session_id} replay={replay} canReadAloud={canReadAloud && active} language={session?.spoken_language || navigator.language} />
  ) : (
    <SkeletonList rows={3} label="Loading the replay" />
  );

  const transcriptPanel = transcript === null ? (
    replayError ? replayPanel : <SkeletonList rows={4} label="Loading the transcript" />
  ) : (
    <SessionTranscript rows={transcript} focusKey={focusKey} focusedRow={focusedRow}
      notice={matchingFocus && <span className="ui-field-hint">{focusKey ? "Supporting transcript moment highlighted." : "The referenced transcript moment is unavailable."}</span>} />
  );

  return (
    <article className="session-detail" data-just-ended={justEnded || undefined}>
      <SessionReviewHeader
        onClose={onClose && !justEnded ? () => leave(onClose) : undefined}
        mode={session?.mode}
        titleLabel={!justEnded && canEditIdentity ? title : undefined}
        title={justEnded ? `Session ended${session ? ` · ${title}` : ""}` : canEditIdentity && session ? (
          <InlineInterviewTitle key={sessionId} sessionId={sessionId} title={title} historyTitle={session.history_title ?? null}
            workspaceScope={workspaceScope} onSaved={value => {
              setState(current => current.phase !== "gone" && current.session?.id === sessionId
                ? { ...current, session: { ...current.session, history_title: value } } : current);
              setRound(previous => previous + 1);
              onTitleSaved?.(value);
            }} />
        ) : title}
        meta={session ? <>{session.mode === "interview" ? <InterviewContext company={identity?.company} context={context} /> : context}{context && sessionFacts && " · "}{sessionFacts}</> : <Skeleton width={260} height={12} />}
        actions={
          <>
            <Button onClick={() => openAsk({ kind: "call", id: sessionId })}>Ask about this session</Button>
            {justEnded && onNewCall && (
              <Button ref={newSessionButton} variant="primary" onClick={() => leave(onNewCall)}>
                New session
              </Button>
            )}
            {(canEditIdentity || onDeleted) && <Menu label="More actions" trigger="⋯" items={[
              ...(canEditIdentity ? [{ label: "Edit role and company", onSelect: () => setEditingIdentity(sessionId) }] : []),
              ...(onDeleted ? [{ label: "Delete session…", danger: true, onSelect: () => setDeleting(true) }] : []),
            ]} />}
          </>
        }
      />
      {justEnded && <EndedSessionFeedback key={sessionId} sessionId={sessionId} nextFocus={newSessionButton} />}
      {canEditIdentity && editingIdentity === sessionId && <InterviewIdentityEditor key={sessionId} id={sessionId} initial={identity}
        onClose={() => setEditingIdentity(null)} onSaved={names => {
          setState(current => current.phase !== "gone" && current.session?.id === sessionId
            ? { ...current, session: { ...current.session, ...names } } : current);
          setEditingIdentity(null); setRound(previous => previous + 1); onIdentitySaved?.(names);
        }} />}
      <Tabs label="Session review" value={tab} onChange={setTab} items={[
          ...outputTabs,
          ...(state.phase === "ready" && stored ? [{ value: "transcript", label: "Transcript", content: transcriptPanel }, { value: "replay", label: "Replay", content: replayPanel }] : []),
          { value: "recordings", label: "Recordings", content: <SessionRecordings key={sessionId} sessionId={sessionId} /> },
          ...(workspaceScope ? [{ value: "project-chat", label: "Project AI chat", content: <SessionProjectChats
            key={JSON.stringify([workspaceScope.accountScope, workspaceScope.profile, sessionId])}
            workspaceScope={workspaceScope} sessionId={sessionId} /> }] : []),
        ]} />
      <ConfirmDialog open={leaving !== null} onOpenChange={(open) => !open && setLeaving(null)} title="Discard unsaved notes?" confirmLabel="Discard notes" onConfirm={async () => { drafts?.delete(sessionId); leaving?.(); setLeaving(null); }}>Your changes have not been saved.</ConfirmDialog>
      {onDeleted && (
        <ConfirmDialog
          open={deleting}
          onOpenChange={setDeleting}
          title="Delete this session?"
          confirmLabel="Delete session"
          onConfirm={async () => {
            await rest.deleteSession(sessionId);
            drafts?.delete(sessionId);
            onDeleted();
          }}
        >
          Its notes, transcript and outputs are deleted. Local recording files stay on this device. To find them later, choose Open folder in the overlay’s recording menu. To find saved local chats, open History and choose Project AI chats in the Session type filter. Facts already approved into your memory stay.
        </ConfirmDialog>
      )}
    </article>
  );
}

/** The overlay as it was during the call: the same layouts, text size and compact view, read
 * only (the thumbs show what was rated). */
function CallReplay({ replay, canReadAloud, language }: { replay: Replay; canReadAloud: boolean; language: string }) {
  const s = useMemo(() => fromReplay(replay), [replay]);
  const view = useViewPrefs();
  const [compact, setCompact] = useState(false);
  const ratings = useMemo(() => Object.fromEntries(replay.questions.map((q) => [q.id, q.feedback])), [replay]);
  const answers = <ConversationView
    s={s}
    compact={compact}
    layout={view.layout}
    textScale={view.textScale}
    live={false}
    ratings={ratings}
    emptyAnswers="Nothing was suggested in this session."
    emptyTranscript="Nothing was transcribed."
    showMe
  />;
  return (
    <div className={compact ? "ov ov-replay is-compact" : "ov ov-replay"} style={{ "--ov-alpha": 1 } as CSSProperties}>
      <header className="ov-head">
        <span className="ov-status ov-status-off">
          <span className="ov-status-icon" aria-hidden="true">
            ○
          </span>
          Replay
        </span>
        <span className="ov-replay-count">
          {replay.questions.length} suggestion{replay.questions.length === 1 ? "" : "s"}
        </span>
        <span className="ov-spacer" />
        <ViewControls view={view} compact={compact} onCompact={() => setCompact(!compact)} />
      </header>
      {canReadAloud ? <ReplayAnswers language={language}>{answers}</ReplayAnswers> : answers}
    </div>
  );
}

function facts(s: Detail) {
  const duration = s.billed_seconds != null && s.ended_at ? `${Math.max(1, Math.round(s.billed_seconds / 60))} min` : "";
  if (!s.started_at) return duration;
  return <><time dateTime={s.started_at}>{sessionDateTime(s.started_at)}</time>{duration && ` · ${duration}`}</>;
}

/** Format the stored output without interpreting HTML or inventing section content. */
function ReviewText({ text }: { text: string }) {
  return <div className="sd-output">{text.split(/\n\s*\n/).filter(Boolean).map((block, index) => {
    const lines = block.trim().split("\n");
    const heading = lines[0].match(/^(?:#{1,3}\s+(.+)|\*\*(.+?)\*\*:?)$/);
    return <section key={index}>
      {heading && <h3>{heading[1] ?? heading[2]}</h3>}
      {lines.slice(heading ? 1 : 0).map((line, at) => <p className="sd-output-line" key={at}>{line}</p>)}
    </section>;
  })}</div>;
}

export function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const toast = useToast();
  const copy = useCallback(async () => {
    try {
      try {
        await navigator.clipboard.writeText(text);
      } catch {
        const focused = document.activeElement;
        const area = document.createElement("textarea");
        area.value = text;
        area.readOnly = true;
        area.style.position = "fixed";
        area.style.opacity = "0";
        document.body.appendChild(area);
        try {
          area.select();
          if (!document.execCommand("copy")) throw new Error("Copy was refused");
        } finally {
          area.remove();
          if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
        }
      }
      toast({ tone: "success", text: "Copied" });
    } catch {
      toast({ tone: "error", text: "Could not copy. Select the text and copy it manually." });
    }
  }, [text, toast]);
  return (
    <Button size="sm" onClick={copy}>
      {label}
    </Button>
  );
}
