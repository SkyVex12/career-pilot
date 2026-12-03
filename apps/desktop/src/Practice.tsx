import { useEffect, useRef, useState } from "react";
import { request, POLL_READ } from "./api";
import { usePolling } from "./usePolling";
import { Badge, Banner, Button, Card, ConfirmDialog, Field, Input, Select, SkeletonList, Spinner } from "./ui";
import "./feature-pages.css";
import { registerPracticePause } from "./practiceAudio";
import { MockInterviewOverlay } from "./MockInterviewOverlay";
import type { MockInterviewCommand, MockInterviewSnapshot } from "./mockInterview";
import { usePracticeOverlayHost } from "./practiceOverlayBridge";
import { useMockInterviewAudio } from "./useMockInterviewAudio";
import { usePracticeWindow } from "./usePracticeWindow";
export type PracticeEntry = { application_id?: string; source_question?: { session_id: string; channel: "them" | "me"; seg_id: number }; topic?: string; launch?: boolean; n: number };
export const openPractice = (entry: Omit<PracticeEntry, "n">) => window.dispatchEvent(new CustomEvent("copilot:open-practice", { detail: entry }));
type Feedback = { rubric_version: string; dimensions: Record<string, number | { score: number; reason?: string }>; strengths: string[]; improvements: string[]; excerpts: string[]; uncertainty: string[]; suggested_wording: string };
type Question = { id: string; text: string; kind: string; source?: { id: string; kind: string; label?: string; start_ms?: number }; hint?: string; sample?: string; saved_for_later: boolean; assistance: string[]; attempts: { id: string; answer: string; assistance: string[]; feedback: Feedback | null; comparison?: { comparable: boolean; note: string; summary?: string; improvements?: string[]; remaining_gaps?: string[]; recurring_gaps?: string[]; evidence?: { previous: string[]; current: string[] }; dimensions: Record<string, { previous: number; current: number }> } }[]; comparison?: unknown };
type Session = { id: string; status: string; setup: { topic: string; application_id?: string }; current_question_id: string | null; questions: Question[]; elapsed_seconds: number; sources: { id: string; label: string }[]; spoken_language: string; voice_available?: boolean; speech_available?: boolean; error?: string; retention_notice?: string; rubric?: Record<string, string>; score_scale?: Record<string, string> };
const inProgress = (s: Session | null) => !!s && ["answering", "preparing", "processing"].includes(s.status);
type HistoryItem = Pick<Session, "id" | "status" | "setup">;
const base = "/practice/sessions";
const generalTopic = "General interview preparation";
type InterviewSetup = { topic: string; application_id: string | null; interview_type: string; duration_minutes: number; retain_audio: false; source_question?: PracticeEntry["source_question"] };
export function Practice({ active, running, entry }: { active: boolean; running: boolean; entry?: PracticeEntry | null }) {
  const [loadingSession, setLoadingSession] = useState(false);
  const [sessions, setSessions] = useState<HistoryItem[]>([]), [current, setCurrent] = useState<Session | null>(null);
  const [topic, setTopic] = useState(generalTopic), [application, setApplication] = useState(""), [kind, setKind] = useState("behavioral"), [duration, setDuration] = useState(15);
  const [applications, setApplications] = useState<{ id: string; label: string }[]>([]);
  const [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null), [deleting, setDeleting] = useState(false), [consent, setConsent] = useState(false);
  const [context, setContext] = useState<{ sources: { id: string; label: string; excerpt: string }[]; notice: string } | null>(null);
  const [originalSource, setOriginalSource] = useState<{ content: string; start_ms?: number } | null>(null);
  const [voice, setVoice] = useState(true);
  const [sourceQuestion, setSourceQuestion] = useState(entry?.source_question);
  const [handsFree, setHandsFree] = useState(true);
  const [room, setRoom] = useState<string | null>(null);
  const [unsent, setUnsent] = useState<{ questionId: string; text: string } | null>(null);
  const allowLaunch = useRef(false), acting = useRef(false), commandRevision = useRef(0);
  const [review, setReview] = useState<string | null>(null);
  const state = useRef(current), alive = useRef(true);
  state.current = current;
  const availability = useRef({ active, running }); availability.current = { active, running };
  const generation = useRef(0), sourceGeneration = useRef(0);
  const historyRead = useRef(0), creating = useRef<number | null>(null);
  const handledEntry = useRef<number | null>(null);
  const directRequest = useRef<{ entry: number; id: string } | null>(null);
  const [openingEntry, setOpeningEntry] = useState<number | null>(null), [entryRetry, setEntryRetry] = useState(0);
  const startingDirect = active && !running && entry?.launch && (entry.n !== handledEntry.current || entry.n === openingEntry);
  const valid = (ticket: number) => alive.current && generation.current === ticket;
  const invalidate = () => { generation.current++; sourceGeneration.current++; commandRevision.current++; acting.current = false; setError(null); setBusy(false); setDeleting(false); setLoadingSession(false); };
  const pending = useRef<{ payload: string; id: string } | null>(null);
  const inRoom = !!current && current.id === room && current.status !== "finished" && active && !running;
  const activeQuestion = current?.questions.find(q => q.id === current.current_question_id);
  const audio = useMockInterviewAudio(inRoom && current.status === "answering" && activeQuestion ? {
    sessionId: current.id, questionId: activeQuestion.id, text: activeQuestion.text, language: current.spoken_language,
    microphone: current.voice_available === true, speech: current.speech_available === true,
  } : null, voice, (id, text) => {
    setUnsent({ questionId: id, text });
    act("answer", id, text);
  }, setError);
  const floating = usePracticeWindow(inRoom ? current.id : null, running, setError);
  const accept = (next: Session) => {
    state.current = next;
    setCurrent(next);
    setSessions(list => [{ id: next.id, setup: next.setup, status: next.status }, ...list.filter(s => s.id !== next.id)]);
    if (next.status === "finished") setRoom(null);
  };
  const leaveRoom = () => {
    allowLaunch.current = false;
    audio.stop();
    setRoom(null);
    return floating.close();
  };
  const loadList = () => {
    const ticket = ++historyRead.current;
    return request<{ sessions: HistoryItem[] }>("GET", base).then(v => {
      if (alive.current && ticket === historyRead.current) setSessions(list => [...list, ...v.sessions.filter(s => !list.some(item => item.id === s.id))]);
    });
  };
  const action = async (name: string, questionId?: string, answer?: string) => {
    const session = state.current;
    if (!session || (acting.current && name !== "pause")) return;
    const ticket = generation.current, revision = ++commandRevision.current;
    const stillCurrent = () => valid(ticket) && commandRevision.current === revision;
    if (name !== "save") audio.stop();
    acting.current = true; setBusy(true); setError(null);
    const body = { action: name, ...(questionId ? { question_id: questionId } : {}), ...(answer !== undefined ? { answer } : {}) };
    const payload = session.id + JSON.stringify(body);
    if (pending.current?.payload !== payload) pending.current = { payload, id: crypto.randomUUID() };
    try {
      const entering = ["resume", "retry_generation", "retry"].includes(name);
      let next = await request<Session>("POST", `${base}/${session.id}/actions`, { ...body, request_id: pending.current.id });
      if (entering && inProgress(next) && (!alive.current || !allowLaunch.current || !availability.current.active || availability.current.running)) {
        next = await request<Session>("POST", `${base}/${session.id}/actions`, { action: "pause", request_id: crypto.randomUUID() });
      }
      if (!stillCurrent()) return;
      accept(next);
      if (name === "answer" || name === "skip") setUnsent(null);
      if (entering && allowLaunch.current && availability.current.active && !availability.current.running) setRoom(next.id);
      setReview(null); pending.current = null;
    } catch (e) { if (stillCurrent()) setError(String(e)); throw e; }
    finally { if (stillCurrent()) { acting.current = false; setBusy(false); } }
  };
  function act(name: string, id?: string, answer?: string) { void action(name, id, answer).catch(() => {}); }
  const pauseForExit = async () => {
    const leaving = state.current?.id;
    await leaveRoom();
    if (state.current?.id === leaving && inProgress(state.current)) await action("pause");
  };
  useEffect(() => {
    alive.current = true;
    void loadList().catch(e => setError(String(e)));
    const unregister = registerPracticePause(pauseForExit);
    return () => { alive.current = false; generation.current++; sourceGeneration.current++; unregister(); const s = state.current; if (s && !["paused", "finished", "failed"].includes(s.status)) void request("POST", `${base}/${s.id}/actions`, { request_id: crypto.randomUUID(), action: "pause" }).catch(() => {}); };
  }, []);
  useEffect(() => { if (!active || running) void pauseForExit().catch(() => {}); }, [active, running]);
  useEffect(() => {
    if (!entry || !active || handledEntry.current === entry.n) return;
    if (running && entry.launch) { handledEntry.current = entry.n; return; }
    invalidate(); const ticket = generation.current;
    if (entry.launch) setOpeningEntry(entry.n);
    let cancelled = false;
    void (async () => {
      try { await pauseForExit(); } catch { return; }
      if (cancelled || !valid(ticket)) return;
      handledEntry.current = entry.n;
      const entryTopic = entry.topic?.trim().slice(0, 500) || (entry.source_question ? "Practice a saved interview question" : generalTopic);
      setCurrent(null); state.current = null; setApplication(entry.application_id ?? ""); setSourceQuestion(entry.source_question); setTopic(entryTopic);
      setUnsent(null); setReview(null); setOriginalSource(null); pending.current = null;
      if (entry.launch) {
        if (directRequest.current?.entry !== entry.n) directRequest.current = { entry: entry.n, id: crypto.randomUUID() };
        await createInterview({ topic: entryTopic, application_id: entry.application_id ?? null, interview_type: "behavioral", duration_minutes: 15,
          retain_audio: false, source_question: entry.source_question }, directRequest.current.id);
      }
    })();
    return () => { cancelled = true; };
  }, [entry?.n, active, running, entryRetry]);
  usePolling(async () => {
    const session = state.current; if (!session || acting.current) return;
    const ticket = generation.current, revision = commandRevision.current;
    try { const next = await request<Session>("GET", `${base}/${session.id}`, undefined, POLL_READ); if (valid(ticket) && commandRevision.current === revision && state.current?.id === session.id) { setError(null); accept(next); } }
    catch (e) { if (valid(ticket) && revision === commandRevision.current) setError(String(e)); return false; }
  }, 1200, active && !!current && ["preparing", "processing"].includes(current.status), { key: `${current?.id}/${current?.status}`, whileHidden: inRoom && floating.supported, onTimeout: () => setError("Automatic checks paused. Reopen this practice session to check its progress.") });
  useEffect(() => {
    if (!active || current || startingDirect) return;
    let cancelled = false;
    void request<{ options: { id: string; label: string }[] }>("GET", "/ask/context-options?kind=application").then(v => {
      if (!cancelled) setApplications(v.options);
    }).catch(e => { if (!cancelled) setError(String(e)); });
    return () => { cancelled = true; };
  }, [active, current?.id, startingDirect]);
  useEffect(() => {
    if (!active || current || startingDirect) return;
    let cancelled = false; setContext(null);
    void request<{ sources: { id: string; label: string; excerpt: string }[]; notice: string }>("GET", `/practice/context${application ? `?application_id=${encodeURIComponent(application)}` : ""}`).then(v => { if (!cancelled) setContext(v); }).catch(e => { if (!cancelled) setError(`Context preview unavailable: ${String(e)}`); });
    return () => { cancelled = true; };
  }, [active, application, current?.id, startingDirect]);
  async function createInterview(setup: InterviewSetup, requestId: string) {
    const ticket = generation.current;
    if (!availability.current.active || availability.current.running || creating.current === ticket) return;
    creating.current = ticket;
    audio.enter(handsFree); allowLaunch.current = true; setBusy(true); setError(null);
    try {
      let value = await request<Session>("POST", base, { ...setup, request_id: requestId });
      if ((!valid(ticket) || !allowLaunch.current || !availability.current.active || availability.current.running) && inProgress(value)) {
        value = await request<Session>("POST", `${base}/${value.id}/actions`, { action: "pause", request_id: crypto.randomUUID() });
      }
      if (!valid(ticket)) return;
      accept(value); pending.current = null; setOpeningEntry(null);
      if (allowLaunch.current && availability.current.active && !availability.current.running) setRoom(value.id);
    } catch (e) { if (valid(ticket)) setError(String(e)); }
    finally {
      if (creating.current === ticket) creating.current = null;
      if (valid(ticket)) setBusy(false);
    }
  }
  const start = () => {
    if (!consent || busy || loadingSession || !topic.trim() || !Number.isFinite(duration) || duration < 3 || duration > 60) return;
    const setup: InterviewSetup = { topic, application_id: application || null, interview_type: kind, duration_minutes: duration, retain_audio: false, source_question: sourceQuestion };
    const payload = JSON.stringify(setup);
    if (pending.current?.payload !== payload) pending.current = { payload, id: crypto.randomUUID() };
    return createInterview(setup, pending.current.id);
  };
  const question = current?.questions.find(q => q.id === (review ?? current.current_question_id));
  useEffect(() => { sourceGeneration.current++; setOriginalSource(null); }, [current?.id, question?.id]);
  const choose = async (id: string) => {
    invalidate(); const ticket = generation.current;
    try { await pauseForExit(); } catch { return; }
    if (!valid(ticket)) return;
    setUnsent(null); setReview(null); setOriginalSource(null); pending.current = null; setCurrent(null);
    if (!id) { setSourceQuestion(undefined); return; }
    setLoadingSession(true);
    try {
      const value = await request<Session>("GET", `${base}/${id}`);
      if (!valid(ticket)) return;
      accept(value);
      if ((inProgress(value) || value.status === "failed") && availability.current.active && !availability.current.running) {
        allowLaunch.current = true; audio.enter(false); setRoom(value.id);
      }
    } catch (e) { if (valid(ticket)) setError(String(e)); } finally { if (valid(ticket)) setLoadingSession(false); }
  };
  const inspect = async (source: NonNullable<Question["source"]>) => {
    const ticket = generation.current, sourceTicket = ++sourceGeneration.current;
    try { const value = await request<{content:string;start_ms?:number}>("GET", `/ask/sources/${encodeURIComponent(source.kind)}/${encodeURIComponent(source.id)}`); if (valid(ticket) && sourceTicket === sourceGeneration.current) setOriginalSource(value); }
    catch (e) { if (valid(ticket) && sourceTicket === sourceGeneration.current) setError(`Original transcript unavailable: ${String(e)}`); }
  };
  const remove = async () => {
    const ticket = generation.current, id = current?.id; await leaveRoom();
    try { if (id) await request("DELETE", `${base}/${id}`); if (!valid(ticket)) return; invalidate(); setCurrent(null); setUnsent(null); setSessions(list => list.filter(s => s.id !== id)); }
    catch (e) { if (valid(ticket)) setError(String(e)); }
  };
  const returnToInterview = (name: "resume" | "retry" | "retry_generation", id?: string) => {
    if (running || !active || acting.current) return;
    allowLaunch.current = true;
    audio.enter(inRoom ? undefined : false);
    act(name, id);
  };
  const command = (event: MockInterviewCommand) => {
    if (!inRoom || !current) return;
    if (event.type === "stop_audio") { audio.stopByUser(); return; }
    if (acting.current) return;
    switch (event.type) {
      case "resume": case "retry_generation": returnToInterview(event.type); return;
      case "pause": case "finish": act(event.type); return;
    }
    if (current.status !== "answering" || !activeQuestion) return;
    switch (event.type) {
      case "record": void audio.record(); break;
      case "done": void audio.finish(); break;
      case "repeat": void audio.speak(); break;
      case "retry_transcription": audio.retry(); break;
      case "answer": if (event.text.trim()) act("answer", activeQuestion.id, event.text); break;
      case "skip": act("skip", activeQuestion.id); break;
    }
  };
  const snapshot: MockInterviewSnapshot | null = inRoom ? {
    sessionId: current.id, topic: current.setup.topic, language: current.spoken_language, status: current.status,
    phase: audio.phase, busy, canSpeak: audio.canSpeak, canRecord: audio.canRecord,
    questionId: current.current_question_id, error: error ?? current.error, canRetryTranscription: audio.canRetry,
    unsentAnswer: unsent?.questionId === activeQuestion?.id ? unsent?.text : undefined,
    questions: current.questions.map(q => ({ id: q.id, text: q.text, answers: q.attempts.map(a => a.answer) })),
  } : null;
  usePracticeOverlayHost(snapshot, command);
  if (startingDirect) return <div className="practice-workspace feature-page">
    {error && !busy ? <div role="alert">
      <p>Could not start the mock interview. {error}</p>
      <Button onClick={() => { handledEntry.current = null; setEntryRetry(value => value + 1); }}>Retry mock interview</Button>
    </div> : <div className="practice-progress" role="status"><Spinner size="sm" label={null} />Starting mock interview…</div>}
  </div>;
  const statusLabel = ({ answering: "Your turn", preparing: "Preparing a question", processing: "Reviewing your answer", paused: "Paused", finished: "Practice complete", failed: "Needs attention" }[current?.status ?? ""] ?? current?.status);
  return <><div className="practice-workspace feature-page">
    {!current && <header className="feature-heading"><div><h2>Interview practice</h2><p>Meet a simulated interviewer in the call overlay.</p></div></header>}
    {running && <Banner tone="warning">Finish the real call before starting or resuming practice.</Banner>}
    {error && !inRoom && <Banner tone="warning">{error}</Banner>}
    <div className="feature-toolbar practice-toolbar"><Field label="Practice history"><Select aria-label="Practice history" value={current?.id ?? ""} onChange={e => void choose(e.target.value)}><option value="">New practice</option>{sessions.map(s => <option key={s.id} value={s.id}>{s.setup.topic} — {s.status.replace(/_/g, " ")}</option>)}</Select></Field>{current && <Button onClick={() => void choose("")}>New practice</Button>}</div>
    {loadingSession ? <SkeletonList rows={3} label="Loading practice" /> : !current ? <div className="practice-setup"><div className="practice-setup-main"><div className="feature-form-grid">
      <Field label="Application"><Select value={application} onChange={e => setApplication(e.target.value)}><option value="">Current profile only</option>{applications.map(a => <option key={a.id} value={a.id}>{a.label}</option>)}</Select></Field>
      <Field label="Role or topic"><Input value={topic} onChange={e => setTopic(e.target.value)} maxLength={500} /></Field>
      <Field label="Interview type"><Select value={kind} onChange={e => setKind(e.target.value)}><option value="recruiter">Recruiter screen</option><option value="behavioral">Behavioral</option><option value="technical">Technical discussion</option><option value="system_design">System design</option></Select></Field>
      <Field label="Practice length (minutes)" hint="Between 3 and 60 minutes."><Input type="number" min={3} max={60} value={duration} onChange={e => setDuration(Number(e.target.value))} /></Field>
      </div><label className="feature-check"><input type="checkbox" checked={voice} onChange={e => setVoice(e.target.checked)} /> Read interviewer questions aloud</label>
      <label className="feature-check"><input type="checkbox" checked={handsFree} onChange={e => setHandsFree(e.target.checked)} /> Open my microphone after each question and submit my spoken answer after a pause</label>

      </div><aside className="practice-setup-aside"><h3>How the interview works</h3><ol className="practice-steps"><li><strong>Listen to the interviewer</strong><span>Questions follow your role, interview type, and earlier answers.</span></li><li><strong>Answer in your own words</strong><span>Speak naturally. A three-second pause ends your turn, or you can select Finish answer.</span></li><li><strong>Review afterward</strong><span>Your transcript and feedback are saved in practice history.</span></li></ol>
      {context && <details><summary>Review context ({context.sources.length} sources)</summary><p>{context.notice}</p>{context.sources.map(s => <section key={s.id}><strong>{s.label}</strong><p>{s.excerpt}</p></section>)}</details>}
      </aside><footer className="practice-setup-footer"><label className="feature-check"><input type="checkbox" checked={consent} onChange={e => setConsent(e.target.checked)} /> Save practice transcripts and feedback until I delete them. Raw microphone audio is never retained.</label>
      <Button variant="primary" loading={busy} disabled={!consent || running || !topic.trim() || !Number.isFinite(duration) || duration < 3 || duration > 60} onClick={() => void start()}>Start mock interview</Button>
    </footer></div> : snapshot ? <>
      <MockInterviewOverlay key={snapshot.sessionId} snapshot={snapshot} onCommand={command} embedded />
      <div className="ui-row-inline practice-session-actions">
        {floating.supported && <Button onClick={floating.show}>Show floating overlay</Button>}
        {activeQuestion && <Button disabled={busy || audio.phase !== "idle"} onClick={() => act("save", activeQuestion.id)}>{activeQuestion.saved_for_later ? "Saved for later" : "Save question"}</Button>}
        {["paused", "failed"].includes(current.status) && <Button onClick={() => void leaveRoom()}>Review saved answers</Button>}
        <Button size="sm" variant="danger-ghost" disabled={busy} onClick={() => { audio.stopByUser(); setDeleting(true); }}>Delete practice</Button>
      </div>
    </> : <>
      <div className="practice-session-head"><div><h2>{current.setup.topic}</h2><p>{Math.floor(current.elapsed_seconds / 60)} min practiced · {current.spoken_language}</p></div><Badge tone={current.status === "finished" ? "success" : current.status === "paused" ? "neutral" : "info"}><span role="status">{statusLabel}</span></Badge><Button size="sm" variant="danger-ghost" onClick={() => setDeleting(true)}>Delete practice</Button></div>
      {["preparing", "processing"].includes(current.status) && <div className="practice-progress" role="status"><Spinner size="sm" label={null} /><div><strong>{current.status === "preparing" ? "Preparing your next question" : "Reviewing your answer"}</strong><p>{current.status === "preparing" ? "Your question will appear here when it is ready." : "Your answer is saved. Feedback will appear here when it is ready."}</p></div></div>}
      {current.status === "paused" && <Banner tone="info">Your progress is saved. Resume when you are ready to continue.</Banner>}
      {current.status === "finished" && <Banner tone="success">Your practice is saved. Review your answers below, or start a new practice.</Banner>}
      <details className="feature-disclosure"><summary>Context and scoring</summary>{current.sources.map(s => <p key={s.id}>{s.label}</p>)}{Object.entries(current.rubric ?? {}).map(([k,v]) => <p key={k}>{k}: {v}</p>)}<p>{Object.entries(current.score_scale ?? {}).map(([k,v]) => `${k}: ${v}`).join(" · ")}. Scores describe this answer, not hiring prospects.</p></details>
      {current.status === "failed" && current.error && <Banner tone="warning">{current.error}<Button disabled={busy || running} onClick={() => returnToInterview("retry_generation")}>Retry generation</Button></Banner>}
      {question && <Card className="practice-question"><div className="ui-stack"><p className="feature-eyebrow">Question {current.questions.indexOf(question) + 1} · {question.kind === "original" ? "Original saved question" : "Generated interviewer question"}{question.source?.label ? ` · ${question.source.label}` : ""}</p><h2 dir="auto" lang={current.spoken_language}>{question.text}</h2>{question.source && <Button onClick={() => void inspect(question.source!)}>View original transcript</Button>}{originalSource && <div><p>Original transcript{originalSource.start_ms !== undefined ? ` at ${Math.floor(originalSource.start_ms / 1000)} seconds` : ""}</p><blockquote dir="auto">{originalSource.content}</blockquote><Button onClick={() => { sourceGeneration.current++; setOriginalSource(null); }}>Close source</Button></div>}
        <Button disabled={busy} onClick={() => act("save", question.id)}>{question.saved_for_later ? "Saved for later" : "Save question"}</Button>
        {question.attempts.map((a, i) => <details className="practice-attempt feature-disclosure" key={a.id} open={i === question.attempts.length - 1}><summary>Attempt {i + 1} · {a.assistance.length ? "Coached" : "Independent"}</summary><div className="practice-submitted-answer"><span className="feature-eyebrow">Your answer</span><p dir="auto">{a.answer}</p></div>{a.feedback ? <PracticeFeedback feedback={a.feedback} /> : current.status === "finished" ? <p className="ui-field-hint">This attempt has no saved feedback.</p> : <p className="ui-field-hint">Feedback pending</p>}{a.comparison && <div className="practice-comparison"><h3>Progress since your last attempt</h3><p>{a.comparison.summary ?? a.comparison.note}</p><p className="ui-field-hint">{a.comparison.note}</p>{!!a.comparison.improvements?.length && <><h4>What improved</h4><ul>{a.comparison.improvements.map((text,index) => <li key={index}>{text}</li>)}</ul></>}{!!a.comparison.remaining_gaps?.length && <><h4>What to work on next</h4><ul>{a.comparison.remaining_gaps.map((text,index) => <li key={index}>{text}</li>)}</ul></>}{!!a.comparison.recurring_gaps?.length && <p>Still recurring: {a.comparison.recurring_gaps.join(" · ")}</p>}{a.comparison.evidence && <details><summary>Compare supporting excerpts</summary><p>Previous answer</p>{a.comparison.evidence.previous.map((text,index) => <blockquote key={index}>{text}</blockquote>)}<p>This answer</p>{a.comparison.evidence.current.map((text,index) => <blockquote key={index}>{text}</blockquote>)}</details>}{Object.entries(a.comparison.dimensions).map(([k,v]) => <p key={k}>{k}: {v.previous} → {v.current}</p>)}</div>}</details>)}
        {question.comparison != null && <p>Attempt comparison: {typeof question.comparison === "string" ? question.comparison : JSON.stringify(question.comparison)}</p>}
        {question.attempts.length > 0 && <Button disabled={busy || running} onClick={() => returnToInterview("retry", question.id)}>Retry this question</Button>}
      </div></Card>}
      <div className="ui-row-inline practice-session-actions">
        {current.status === "paused" && <Button disabled={busy || running} onClick={() => returnToInterview("resume")}>Resume</Button>}
        {inProgress(current) && <Button disabled={busy || running} onClick={() => { allowLaunch.current = true; audio.enter(false); setRoom(current.id); }}>Open mock interview</Button>}
        {current.status !== "finished" && <Button disabled={busy} onClick={() => act("finish")}>Finish practice</Button>}
        {review && <Button onClick={() => setReview(null)}>Current question</Button>}
      </div>
      <details className="feature-disclosure practice-question-history"><summary>Questions and previous attempts</summary>{current.questions.map(q => <p key={q.id}><Button onClick={() => { setReview(q.id); }}>{q.text}{q.saved_for_later ? " · Saved" : ""} · {q.attempts.length} attempts</Button></p>)}</details>
      <p className="feature-footnote">{current.retention_notice}</p>
    </>}
  </div><ConfirmDialog open={deleting} title="Delete practice?" confirmLabel="Delete" onOpenChange={setDeleting} onConfirm={remove}>Deletes questions, answers, feedback, and cached generated speech.</ConfirmDialog></>;
}

function PracticeFeedback({ feedback }: { feedback: Feedback }) {
  return <div className="practice-feedback">
    <h3>Feedback on your answer</h3>
    {!!Object.keys(feedback.dimensions).length && <dl className="practice-scores">{Object.entries(feedback.dimensions).map(([key, value]) => <div key={key}><dt>{key.replace(/_/g, " ")}</dt><dd><strong>{typeof value === "number" ? value : value.score}</strong>{typeof value !== "number" && value.reason && <span>{value.reason}</span>}</dd></div>)}</dl>}
    <div className="practice-feedback-columns">
      {!!feedback.strengths.length && <section><h4>What worked well</h4><ul>{feedback.strengths.map((text, index) => <li key={index}>{text}</li>)}</ul></section>}
      {!!feedback.improvements.length && <section><h4>What to improve</h4><ul>{feedback.improvements.map((text, index) => <li key={index}>{text}</li>)}</ul></section>}
    </div>
    {!!feedback.excerpts.length && <details><summary>Supporting excerpts</summary>{feedback.excerpts.map((text,index) => <blockquote key={index} dir="auto">{text}</blockquote>)}</details>}
    {!!feedback.uncertainty.length && <p className="ui-field-hint">{feedback.uncertainty.join(" · ")}</p>}
    {feedback.suggested_wording && <details className="practice-wording"><summary>Suggested wording</summary><p dir="auto">{feedback.suggested_wording}</p></details>}
    <p className="feature-footnote">Scores describe this answer, not hiring prospects. Rubric: {feedback.rubric_version}</p>
  </div>;
}
