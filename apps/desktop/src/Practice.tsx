import { useEffect, useRef, useState } from "react";
import { request, POLL_READ, type WorkspaceRequestScope } from "./api";
import { usePrepareSessionApplication } from "./usePrepareSessionApplication";
import { useDataActivity, usePolling } from "./usePolling";
import { Banner, Button, ConfirmDialog, Field, Input, Select, Spinner } from "./ui";
import { Icon } from "./ui/Icon";
import "./feature-pages.css";
import { registerPracticePause } from "./practiceAudio";
import { MockInterviewOverlay } from "./MockInterviewOverlay";
import type { MockInterviewCommand, MockInterviewSnapshot } from "./mockInterview";
import { usePracticeOverlayHost } from "./practiceOverlayBridge";
import { useMockInterviewAudio } from "./useMockInterviewAudio";
import { usePracticeWindow } from "./usePracticeWindow";
import { useMockNotificationQuiet } from "./sessionNotificationQuiet";
import type { PracticeSession as Session } from "./practiceReviewTypes";

export type PracticeEntry = { session_id?: string; question_id?: string; application_id?: string; source_question?: { session_id: string; channel: "them" | "me"; seg_id: number }; topic?: string; launch?: boolean; n: number };
export const openPractice = (entry: Omit<PracticeEntry, "n">) => window.dispatchEvent(new CustomEvent("copilot:open-practice", { detail: entry }));
const inProgress = (s: Session | null) => !!s && ["answering", "preparing", "processing"].includes(s.status);
const base = "/practice/sessions";
const generalTopic = "General interview preparation";
type InterviewSetup = { topic: string; application_id: string | null; interview_type: string; duration_minutes: number; retain_audio: false; source_question?: PracticeEntry["source_question"] };
export function Practice({ active, running, entry, workspaceScope, onReview }: { active: boolean; running: boolean; entry?: PracticeEntry | null; workspaceScope?: WorkspaceRequestScope; onReview?: (id: string) => void }) {
  const quiet = useMockNotificationQuiet();
  const [current, setCurrent] = useState<Session | null>(null);
  const [topic, setTopic] = useState(generalTopic), [application, setApplication] = useState(""), [kind, setKind] = useState("behavioral"), [duration, setDuration] = useState(15);
  const [applications, setApplications] = useState<{ id: string; label: string }[]>([]);
  const [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null), [deleting, setDeleting] = useState(false), [consent, setConsent] = useState(false);
  const [context, setContext] = useState<{ sources: { id: string; label: string; excerpt: string }[]; notice: string } | null>(null);
  const [voice, setVoice] = useState(true);
  const [sourceQuestion, setSourceQuestion] = useState(entry?.source_question);
  const [handsFree, setHandsFree] = useState(true);
  const [room, setRoom] = useState<string | null>(null);
  const [unsent, setUnsent] = useState<{ questionId: string; text: string } | null>(null);
  const allowLaunch = useRef(false), acting = useRef(false), commandRevision = useRef(0);
  const state = useRef(current), alive = useRef(true);
  state.current = current;
  const availability = useRef({ active, running }); availability.current = { active, running };
  const generation = useRef(0);
  const creating = useRef<number | null>(null);
  const handledEntry = useRef<number | null>(null);
  const directRequest = useRef<{ entry: number; id: string } | null>(null);
  const [openingEntry, setOpeningEntry] = useState<number | null>(null), [entryRetry, setEntryRetry] = useState(0);
  const startingDirect = active && !running && (entry?.launch || entry?.session_id) && (entry.n !== handledEntry.current || entry.n === openingEntry);
  const valid = (ticket: number) => alive.current && generation.current === ticket;
  const invalidate = () => { generation.current++; commandRevision.current++; acting.current = false; setError(null); setBusy(false); setDeleting(false); };
  const pending = useRef<{ payload: string; id: string } | null>(null);
  const setupVisible = useDataActivity(active && !running && !current && !startingDirect);
  usePrepareSessionApplication(setupVisible ? application : null, workspaceScope, "mock");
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
  const accept = (next: Session, resuming = false) => {
    if (!resuming && !inProgress(next)) void quiet.leave().catch(() => {});
    state.current = next;
    setCurrent(next);
    if (next.status === "finished") setRoom(null);
  };
  const leaveRoom = () => {
    allowLaunch.current = false;
    audio.stop();
    setRoom(null);
    return Promise.all([floating.close(), quiet.leave()]);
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
      if (entering) {
        await quiet.enter();
        if (!stillCurrent() || !allowLaunch.current || !availability.current.active || availability.current.running) return;
      }
      let next = await request<Session>("POST", `${base}/${session.id}/actions`, { ...body, request_id: pending.current.id });
      if (entering && inProgress(next) && (!alive.current || !allowLaunch.current || !availability.current.active || availability.current.running)) {
        next = await request<Session>("POST", `${base}/${session.id}/actions`, { action: "pause", request_id: crypto.randomUUID() });
      }
      if (!stillCurrent()) return;
      accept(next);
      if (name === "answer" || name === "skip") setUnsent(null);
      if (entering && allowLaunch.current && availability.current.active && !availability.current.running) setRoom(next.id);
      pending.current = null;
    } catch (e) {
      if (stillCurrent()) {
        if (!inProgress(session)) void quiet.leave().catch(() => {});
        setError(String(e));
      }
      throw e;
    }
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
    const unregister = registerPracticePause(pauseForExit);
    return () => { alive.current = false; generation.current++; unregister(); const s = state.current; if (s && !["paused", "finished", "failed"].includes(s.status)) void request("POST", `${base}/${s.id}/actions`, { request_id: crypto.randomUUID(), action: "pause" }).catch(() => {}); };
  }, []);
  useEffect(() => { if (!active || running) void pauseForExit().catch(() => {}); }, [active, running]);
  useEffect(() => {
    if (!entry || !active || handledEntry.current === entry.n) return;
    if (running && (entry.launch || entry.session_id)) { handledEntry.current = entry.n; return; }
    invalidate(); const ticket = generation.current;
    if (entry.launch || entry.session_id) setOpeningEntry(entry.n);
    let cancelled = false;
    void (async () => {
      try { await pauseForExit(); } catch { return; }
      if (cancelled || !valid(ticket)) return;
      handledEntry.current = entry.n;
      const entryTopic = entry.topic?.trim().slice(0, 500) || (entry.source_question ? "Practice a saved interview question" : generalTopic);
      setCurrent(null); state.current = null; setApplication(entry.application_id ?? ""); setSourceQuestion(entry.source_question); setTopic(entryTopic);
      reviewed.current = null; setUnsent(null); pending.current = null;
      if (entry.session_id) {
        setBusy(true);
        try {
          await quiet.enter();
          if (!valid(ticket) || !availability.current.active || availability.current.running) return;
          const saved = await request<Session>("GET", `${base}/${entry.session_id}`, undefined, POLL_READ);
          if (!valid(ticket) || !availability.current.active || availability.current.running) return;
          accept(saved, saved.status === "paused" || !!entry.question_id);
          allowLaunch.current = true;
          audio.enter(false);
          if (entry.question_id) await action("retry", entry.question_id);
          else if (saved.status === "paused") await action("resume");
          else if (saved.status !== "finished") setRoom(saved.id);
          if (valid(ticket)) setOpeningEntry(null);
        } catch (e) {
          if (valid(ticket)) { void quiet.leave().catch(() => {}); setError(String(e)); }
        }
        finally { if (valid(ticket)) setBusy(false); }
      } else if (entry.launch) {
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
  }, 1200, active && !!current && ["preparing", "processing"].includes(current.status), { key: `${current?.id}/${current?.status}`, whileHidden: inRoom && floating.supported, onTimeout: () => setError("Automatic checks paused. Reopen this mock interview to check its progress.") });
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
      await quiet.enter();
      if (!valid(ticket) || !allowLaunch.current || !availability.current.active || availability.current.running) return;
      let value = await request<Session>("POST", base, { ...setup, request_id: requestId });
      if ((!valid(ticket) || !allowLaunch.current || !availability.current.active || availability.current.running) && inProgress(value)) {
        value = await request<Session>("POST", `${base}/${value.id}/actions`, { action: "pause", request_id: crypto.randomUUID() });
      }
      if (!valid(ticket)) return;
      accept(value); pending.current = null; setOpeningEntry(null);
      if (allowLaunch.current && availability.current.active && !availability.current.running) setRoom(value.id);
    } catch (e) {
      if (valid(ticket)) { void quiet.leave().catch(() => {}); setError(String(e)); }
    } finally {
      if (creating.current === ticket) creating.current = null;
      if (valid(ticket)) setBusy(false);
    }
  }
  const start = () => {
    if (!consent || busy || !topic.trim() || !Number.isFinite(duration) || duration < 3 || duration > 60) return;
    const setup: InterviewSetup = { topic, application_id: application || null, interview_type: kind, duration_minutes: duration, retain_audio: false, source_question: sourceQuestion };
    const payload = JSON.stringify(setup);
    if (pending.current?.payload !== payload) pending.current = { payload, id: crypto.randomUUID() };
    return createInterview(setup, pending.current.id);
  };
  const remove = async () => {
    const ticket = generation.current, id = current?.id; await leaveRoom();
    try { if (id) await request("DELETE", `${base}/${id}`); if (!valid(ticket)) return; invalidate(); setCurrent(null); setUnsent(null); state.current = null; }
    catch (e) { if (valid(ticket)) setError(String(e)); }
  };
  const openRoom = async (session: Session) => {
    const ticket = generation.current;
    allowLaunch.current = true;
    try {
      if (inProgress(session)) await quiet.enter();
      if (!valid(ticket) || !allowLaunch.current || !availability.current.active || availability.current.running) return;
      audio.enter(false); setRoom(session.id);
    } catch (error) { if (valid(ticket)) setError(String(error)); }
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
  const reviewed = useRef<string | null>(null);
  useEffect(() => {
    if (!active || running || startingDirect || !current || current.status !== "finished") return;
    if (reviewed.current === current.id) return;
    reviewed.current = current.id;
    onReview?.(current.id);
  }, [active, running, startingDirect, current?.id, current?.status, onReview]);
  if (startingDirect) return <div className="practice-workspace feature-page">
    {error && !busy ? <div role="alert">
      <p>Could not start the mock interview. {error}</p>
      <Button icon={<Icon name="speechPractice" size={16} />} onClick={() => { handledEntry.current = null; setEntryRetry(value => value + 1); }}>Retry mock interview</Button>
    </div> : <div className="practice-progress" role="status"><Spinner size="sm" label={null} />Starting mock interview…</div>}
  </div>;
  return <><div className="practice-workspace feature-page">
    {!current && <header className="feature-heading"><div><h2>Mock interview</h2><p>Answer a simulated interviewer's questions in the session overlay.</p></div></header>}
    {running && <Banner tone="warning">End the active session before starting or resuming a mock interview.</Banner>}
    {error && !inRoom && <Banner tone="warning">{error}</Banner>}
    {!current ? <div className="practice-setup"><div className="practice-setup-main"><div className="feature-form-grid">
      <Field label="Application"><Select value={application} onChange={e => setApplication(e.target.value)}><option value="">Current profile only</option>{applications.map(a => <option key={a.id} value={a.id}>{a.label}</option>)}</Select></Field>
      <Field label="Role or topic"><Input value={topic} onChange={e => setTopic(e.target.value)} maxLength={500} /></Field>
      <Field label="Interview type"><Select value={kind} onChange={e => setKind(e.target.value)}><option value="recruiter">Recruiter screen</option><option value="behavioral">Behavioral</option><option value="technical">Technical discussion</option><option value="system_design">System design</option></Select></Field>
      <Field label="Practice length (minutes)" hint="Between 3 and 60 minutes."><Input type="number" min={3} max={60} value={duration} onChange={e => setDuration(Number(e.target.value))} /></Field>
      </div><label className="feature-check"><input type="checkbox" checked={voice} onChange={e => setVoice(e.target.checked)} /> Read interviewer questions aloud</label>
      <label className="feature-check"><input type="checkbox" checked={handsFree} onChange={e => setHandsFree(e.target.checked)} /> Open my microphone after each question and submit my spoken answer after a pause</label>

      </div><aside className="practice-setup-aside"><h3>How the interview works</h3><ol className="practice-steps"><li><strong>Listen to the interviewer</strong><span>Questions follow your role, interview type, and earlier answers.</span></li><li><strong>Answer in your own words</strong><span>Speak naturally. A three-second pause ends your turn, or you can select Finish answer.</span></li><li><strong>Review afterward</strong><span>Your transcript and feedback are saved in Session history.</span></li></ol>
      {context && <details><summary>Review context ({context.sources.length} sources)</summary><p>{context.notice}</p>{context.sources.map(s => <section key={s.id}><strong>{s.label}</strong><p>{s.excerpt}</p></section>)}</details>}
      </aside><footer className="practice-setup-footer"><label className="feature-check"><input type="checkbox" checked={consent} onChange={e => setConsent(e.target.checked)} /> Save mock interview transcripts and feedback until I delete them. Raw microphone audio is never retained.</label>
      <Button variant="primary" icon={<Icon name="speechPractice" size={16} />} loading={busy} disabled={!consent || running || !topic.trim() || !Number.isFinite(duration) || duration < 3 || duration > 60} onClick={() => void start()}>Start mock interview</Button>
    </footer></div> : snapshot ? <>
      <MockInterviewOverlay key={snapshot.sessionId} snapshot={snapshot} onCommand={command} embedded />
      <div className="ui-row-inline practice-session-actions">
        {floating.supported && <Button onClick={floating.show}>Show floating overlay</Button>}
        {activeQuestion && <Button disabled={busy || audio.phase !== "idle"} onClick={() => act("save", activeQuestion.id)}>{activeQuestion.saved_for_later ? "Saved for later" : "Save question"}</Button>}
        {["paused", "failed"].includes(current.status) && <Button onClick={() => onReview?.(current.id)}>View session</Button>}
        <Button size="sm" variant="danger-ghost" disabled={busy} onClick={() => { audio.stopByUser(); setDeleting(true); }}>Delete mock interview</Button>
      </div>
    </> : <div className="ui-row-inline practice-session-actions">
      {current.status !== "finished" && <Button icon={<Icon name="speechPractice" size={16} />} disabled={busy || running} onClick={() => void openRoom(current)}>Open mock interview</Button>}
      <Button onClick={() => onReview?.(current.id)}>View in session history</Button>
    </div>}
  </div><ConfirmDialog open={deleting} title="Delete mock interview?" confirmLabel="Delete" onOpenChange={setDeleting} onConfirm={remove}>Deletes questions, answers, feedback, and cached generated speech.</ConfirmDialog></>;
}
