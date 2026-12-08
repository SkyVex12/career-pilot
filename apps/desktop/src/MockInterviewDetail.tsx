import { useCallback, useEffect, useRef, useState } from "react";
import { POLL_READ, request, type HistorySession, type ReadPolicy } from "./api";
import { historyStatus, InterviewContext, minutes, sessionLabels } from "./calls";
import { openPractice } from "./Practice";
import type { PracticeComparison, PracticeFeedbackData, PracticeQuestion, PracticeSession } from "./practiceReviewTypes";
import { SessionReviewHeader, SessionTranscript } from "./SessionDetail";
import { plural, sessionDateTime } from "./shared";
import { Banner, Button, ConfirmDialog, Dialog, EmptyState, Menu, SkeletonList, Tabs } from "./ui";
import { usePolling } from "./usePolling";
import { Icon } from "./ui/Icon";

export function MockInterviewDetail({ sessionId, item, labelsFor, running, onClose, onDeleted, onChanged }: {
  sessionId: string; item?: HistorySession; labelsFor: typeof sessionLabels; running: boolean;
  onClose: () => void; onDeleted: () => void; onChanged: () => void;
}) {
  const path = `/practice/sessions/${encodeURIComponent(sessionId)}`;
  const [session, setSession] = useState<PracticeSession | null>(null);
  const [tab, setTab] = useState("summary");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const revision = useRef(0);
  const mutating = useRef(false);
  const pending = useRef<{ action: string; questionId?: string; id: string } | null>(null);
  const load = useCallback(async (policy?: ReadPolicy) => {
    if (mutating.current) return;
    const ticket = ++revision.current;
    try {
      const result = await request<PracticeSession>("GET", path, undefined, policy);
      if (ticket === revision.current) { setSession(result); setError(""); }
    } catch (e) {
      if (ticket === revision.current) setError(String(e));
      return false;
    }
  }, [path]);
  useEffect(() => {
    void load();
    return () => { revision.current++; };
  }, [load]);
  usePolling(() => load(POLL_READ), 2000, session?.status === "processing" || session?.status === "preparing",
    { key: session?.status, onTimeout: () => setError("Automatic updates paused. Refresh to check the session.") });

  const act = async (action: "save" | "finish", questionId?: string) => {
    if (mutating.current) return;
    if (pending.current?.action !== action || pending.current.questionId !== questionId) {
      pending.current = { action, questionId, id: crypto.randomUUID() };
    }
    mutating.current = true;
    const ticket = ++revision.current;
    setBusy(true); setError("");
    try {
      const updated = await request<PracticeSession>("POST", path + "/actions", {
        action, request_id: pending.current.id, ...(questionId && { question_id: questionId }),
      });
      if (ticket !== revision.current) return;
      pending.current = null;
      setSession(updated);
      if (action === "finish") onChanged();
    } catch (e) {
      if (ticket === revision.current) setError(String(e));
    } finally {
      mutating.current = false;
      if (ticket === revision.current) setBusy(false);
    }
  };

  const { title, context } = labelsFor({ ...item, mode: "mock_interview",
    title: session?.setup.topic ?? item?.title, job_id: session?.setup.application_id ?? item?.job_id });
  const started = item?.started_at ?? session?.created_at;
  const duration = session ? minutes({ ended_at: null, billed_seconds: 0, elapsed_seconds: session.elapsed_seconds }) : "";
  const details = [duration, session?.spoken_language, session && historyStatus(session.status)].filter(Boolean).join(" · ");
  const resume = (questionId?: string) => openPractice({ session_id: sessionId, ...(questionId && { question_id: questionId }) });
  const finished = session?.status === "finished";
  const transcript = session?.questions.flatMap((question, index) => [
    { key: question.id, at: `Q${index + 1}`, who: "Interviewer", text: question.text },
    ...question.attempts.map(attempt => ({ key: attempt.id, at: "", who: "You", text: attempt.answer })),
  ]) ?? [];

  return <article className="session-detail">
    <SessionReviewHeader title={title} mode="mock_interview" meta={<>
      <InterviewContext company={item?.company} context={context} />{context && (started || details) && " · "}
      {started && <time dateTime={started}>{sessionDateTime(started)}</time>}{started && details && " · "}{details}
    </>} onClose={onClose} actions={session && <>
      {!finished && <Button disabled={running || busy} icon={<Icon name="speechPractice" size={16} />} onClick={() => resume()}>
        {session.status === "failed" ? "Retry mock interview" : "Resume mock interview"}
      </Button>}
      <Menu label="More actions" trigger="⋯" items={[
        ...(!finished ? [{ label: "Finish interview", disabled: busy, onSelect: () => void act("finish") }] : []),
        { label: "Delete session…", danger: true, disabled: busy, onSelect: () => setDeleting(true) },
      ]} />
    </>} />
    {error && <Banner tone="danger" title="Could not update this session" action={<Button size="sm" disabled={busy} onClick={() => void load({ refresh: true })}>Refresh</Button>}>{error}</Banner>}
    {!session && !error && <SkeletonList rows={3} label="Loading session" />}
    {session && <Tabs label="Session review" value={tab} onChange={setTab} items={[
      { value: "summary", label: "Summary", content: <div className="sd-reading sd-output">
        <section><h3>Questions</h3>
          <p>{plural(session.questions.filter(q => q.attempts.length).length, "question")} answered out of {session.questions.length}.</p>
          {session.questions.map((question, index) => <QuestionReview key={question.id} question={question} index={index}
            language={session.spoken_language} busy={busy} canRetry={!running && !["preparing", "processing"].includes(session.status) && question.attempts.length < 10}
            onSave={() => void act("save", question.id)} onRetry={() => resume(question.id)} />)}
        </section>
        {!!session.sources.length && <section><h3>Interview context</h3><ul>{session.sources.map(source => <li key={source.id}>{source.label}</li>)}</ul></section>}
      </div> },
      { value: "transcript", label: "Transcript", content: <SessionTranscript rows={transcript} language={session.spoken_language} /> },
      { value: "feedback", label: "Feedback", content: <FeedbackReview session={session} /> },
    ]} />}
    <ConfirmDialog open={deleting} onOpenChange={setDeleting} title="Delete this session?" confirmLabel="Delete session" onConfirm={async () => {
      await request("DELETE", path); onDeleted();
    }}>Its questions, answers, and feedback will be deleted.</ConfirmDialog>
  </article>;
}

function QuestionReview({ question, index, language, busy, canRetry, onSave, onRetry }: {
  question: PracticeQuestion; index: number; language: string; busy: boolean; canRetry: boolean;
  onSave: () => void; onRetry: () => void;
}) {
  const [showSource, setShowSource] = useState(false);
  const [source, setSource] = useState<{ content: string; start_ms?: number } | null>(null);
  const [sourceError, setSourceError] = useState("");
  const reference = question.source;
  useEffect(() => {
    if (!showSource || !reference) return;
    let current = true;
    setSource(null); setSourceError("");
    void request<{ content: string; start_ms?: number }>("GET", `/ask/sources/${encodeURIComponent(reference.kind)}/${encodeURIComponent(reference.id)}`)
      .then(value => { if (current) setSource(value); }, e => { if (current) setSourceError(String(e)); });
    return () => { current = false; };
  }, [showSource, reference?.id, reference?.kind]);

  return <section className="ui-stack">
    <h4 dir="auto" lang={language}>{index + 1}. {question.text}</h4>
    <div className="ui-row-inline">
      <Button size="sm" disabled={busy} aria-pressed={question.saved_for_later} onClick={onSave}>{question.saved_for_later ? "Saved question" : "Save question"}</Button>
      {question.attempts.length > 0 && <Button size="sm" disabled={busy || !canRetry} onClick={onRetry}>Retry question</Button>}
      {reference && <Button size="sm" onClick={() => setShowSource(true)}>View original transcript</Button>}
    </div>
    {reference && <Dialog open={showSource} onOpenChange={setShowSource} title="Original transcript">
      {sourceError ? <Banner tone="warning">{sourceError}</Banner> : source ? <>
        {source.start_ms != null && <p>{Math.floor(source.start_ms / 1000)} seconds into the session</p>}
        <blockquote dir="auto">{source.content}</blockquote>
      </> : <SkeletonList rows={2} label="Loading transcript" />}
    </Dialog>}
  </section>;
}

function FeedbackReview({ session }: { session: PracticeSession }) {
  const answered = session.questions.filter(question => question.attempts.length > 0);
  return <div className="sd-reading sd-output">
    {!answered.length && <EmptyState title="No answers to review" />}
    {answered.map(question => <section key={question.id}>
      <h3 dir="auto" lang={session.spoken_language}>{question.text}</h3>
      {question.attempts.map((attempt, index) => <section key={attempt.id}>
        <h4>Attempt {index + 1} · {attempt.assistance.length ? "Coached" : "Independent"}</h4>
        <blockquote dir="auto" lang={session.spoken_language}>{attempt.answer}</blockquote>
        {attempt.feedback ? <AnswerFeedback feedback={attempt.feedback} /> :
          <p className="ui-field-hint">{session.status === "finished" ? "No feedback was saved for this answer." : "Feedback pending."}</p>}
        {attempt.comparison && <AttemptComparison comparison={attempt.comparison} />}
      </section>)}
      {typeof question.comparison === "string" && <p>{question.comparison}</p>}
    </section>)}
    {session.rubric && <details className="feature-disclosure"><summary>Scoring rubric</summary>
      <dl>{Object.entries(session.rubric).map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{value}</dd></div>)}</dl>
      <p>{Object.entries(session.score_scale ?? {}).map(([key, value]) => `${key} · ${value}`).join(" / ")}</p>
    </details>}
  </div>;
}

function FeedbackList({ title, items }: { title: string; items?: string[] }) {
  return items?.length ? <div><h4>{title}</h4><ul>{items.map((text, i) => <li key={i}>{text}</li>)}</ul></div> : null;
}

function AnswerFeedback({ feedback }: { feedback: PracticeFeedbackData }) {
  return <div className="practice-feedback">
    <dl className="practice-scores">{Object.entries(feedback.dimensions).map(([key, value]) => <div key={key}>
      <dt>{key.replace(/_/g, " ")}</dt><dd><strong>{typeof value === "number" ? value : value.score}</strong>
        {typeof value !== "number" && value.reason && <span>{value.reason}</span>}</dd></div>)}</dl>
    <FeedbackList title="What worked well" items={feedback.strengths} />
    <FeedbackList title="What to improve" items={feedback.improvements} />
    <FeedbackList title="Supporting excerpts" items={feedback.excerpts} />
    {!!feedback.uncertainty.length && <p className="ui-field-hint">{feedback.uncertainty.join(" · ")}</p>}
    {feedback.suggested_wording && <details><summary>Previously saved wording</summary><p>{feedback.suggested_wording}</p></details>}
  </div>;
}

function AttemptComparison({ comparison }: { comparison: PracticeComparison }) {
  return <details className="feature-disclosure"><summary>Progress since the previous attempt</summary>
    {comparison.summary && <p>{comparison.summary}</p>}<p>{comparison.note}</p>
    <FeedbackList title="Improvements" items={comparison.improvements} />
    <FeedbackList title="Remaining gaps" items={comparison.remaining_gaps} />
    <FeedbackList title="Recurring gaps" items={comparison.recurring_gaps} />
    <FeedbackList title="Previous answer excerpts" items={comparison.evidence?.previous} />
    <FeedbackList title="Current answer excerpts" items={comparison.evidence?.current} />
    {Object.entries(comparison.dimensions).map(([key, score]) => <p key={key}>{key.replace(/_/g, " ")} · {score.previous} → {score.current}</p>)}
  </details>;
}
