import { Fragment, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Follower } from "./follow";
import type { MockInterviewCommand, MockInterviewQuestion, MockInterviewSnapshot } from "./mockInterview";
import { Icon } from "./ui/Icon";
import { RubyMark } from "./ui/RubyMark";
import { PaneDivider } from "./PaneDivider";
import { useAnswerAppearance } from "./viewPreferences";
import "./mockInterview.css";

type SendCommand = (command: MockInterviewCommand) => void;

function turnStatus({ status, phase, busy }: MockInterviewSnapshot) {
  if (status === "preparing") return "Preparing your question";
  if (status === "processing") return "Preparing your next turn";
  if (status === "paused") return "Interview paused";
  if (status === "finished") return "Interview complete";
  if (status === "failed") return "Interviewer unavailable";
  if (phase === "opening_mic") return "Opening microphone";
  if (phase === "listening") return "Listening to you";
  if (phase === "speaking") return "Interviewer speaking";
  if (phase === "transcribing") return "Transcribing your answer";
  return busy ? "Working on your turn" : "Your turn";
}

function InterviewTranscript({ questions, language }: Pick<MockInterviewSnapshot, "questions" | "language">) {
  const pane = useRef<HTMLDivElement>(null);
  const follow = useRef(new Follower());
  const turnCount = questions.reduce((count, question) => count + question.answers.length + 1, 0);
  useLayoutEffect(() => {
    if (pane.current) follow.current.onContent(pane.current);
  }, [turnCount]);
  return <section className="ov-pane ov-pane-transcript" aria-label="Transcript">
    <h2 className="ov-pane-head">Transcript</h2>
    <div className="ov-pane-body ov-follow" ref={pane} tabIndex={0} onScroll={event => follow.current.onScroll(event.currentTarget)}>
      {questions.length ? <ol className="tx">
        {questions.map(question => <Fragment key={question.id}>
          <li className="line them"><span className="who">Interviewer</span><p lang={language} dir="auto">{question.text}</p></li>
          {question.answers.map((answer, index) => <li className="line me" key={index}><span className="who">You</span><p lang={language} dir="auto">{answer}</p></li>)}
        </Fragment>)}
      </ol> : <p className="mock-transcript-empty">No turns yet.</p>}
    </div>
  </section>;
}

function TurnControls({ snapshot, onCommand }: { snapshot: MockInterviewSnapshot; onCommand: SendCommand }) {
  const [writing, setWriting] = useState(false);
  const [draft, setDraft] = useState(snapshot.unsentAnswer ?? "");
  const [focusEditor, setFocusEditor] = useState(false);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const previousUnsent = useRef(snapshot.unsentAnswer);
  useEffect(() => {
    const previous = previousUnsent.current;
    const unsent = snapshot.unsentAnswer;
    previousUnsent.current = unsent;
    if (unsent) {
      setDraft(value => value && value !== previous ? value : unsent);
      setWriting(true);
    }
  }, [snapshot.unsentAnswer]);
  useEffect(() => {
    if (focusEditor && textarea.current) {
      textarea.current.focus();
      setFocusEditor(false);
    }
  }, [focusEditor, snapshot.phase]);
  if (snapshot.status !== "answering" || !snapshot.questionId) return null;
  const { busy, canRecord, phase } = snapshot;
  const listening = phase === "listening";
  const opening = phase === "opening_mic";
  const pending = busy || phase === "transcribing";
  const openEditor = () => {
    onCommand({ type: "stop_audio" });
    setWriting(true);
    setFocusEditor(true);
  };
  const record = () => {
    setWriting(false);
    onCommand({ type: "record" });
  };
  return <div className="mock-turn-controls">
    {(!canRecord || writing || snapshot.unsentAnswer) && !listening ? <form className="mock-composer" onSubmit={event => {
      event.preventDefault();
      if (!pending && draft.trim()) onCommand({ type: "answer", text: draft.trim() });
    }}>
      <label>Your answer<textarea className="ui-input ui-textarea" ref={textarea} dir="auto" lang={snapshot.language} maxLength={16000} rows={2}
        value={draft} onChange={event => setDraft(event.target.value)} /></label>
      <div className="mock-actions">
        <button className="mock-button mock-primary" disabled={pending || !draft.trim()}>Submit answer <Icon name="arrow" size={14} /></button>
        {canRecord && <button type="button" className="mock-button" disabled={pending} onClick={record}><Icon name="mic" size={14} />Answer with microphone</button>}
      </div>
    </form> : <div className="mock-actions">
      {opening ? <button type="button" className="mock-button" onClick={() => onCommand({ type: "stop_audio" })}>Cancel microphone</button> : listening ? <>
        <button className="mock-button mock-primary" disabled={pending} onClick={() => onCommand({ type: "done" })}><Icon name="check" size={15} />Finish answer</button>
        <button className="mock-button" disabled={pending} onClick={() => onCommand({ type: "stop_audio" })}>Mute microphone</button>
      </> : <button className="mock-button mock-primary" disabled={pending} onClick={record}><Icon name="mic" size={15} />Answer with microphone</button>}
      <button type="button" className="mock-link" disabled={pending && !opening} onClick={openEditor}>Type an answer</button>
    </div>}
    {snapshot.canRetryTranscription && <button className="mock-button" disabled={pending} onClick={() => onCommand({ type: "retry_transcription" })}>Retry transcription</button>}
  </div>;
}

function InterviewPrompt({ snapshot, question, onCommand }: {
  snapshot: MockInterviewSnapshot;
  question?: MockInterviewQuestion;
  onCommand: SendCommand;
}) {
  const canAct = snapshot.status === "answering" && !snapshot.busy && (snapshot.phase === "idle" || snapshot.phase === "speaking");
  const speaking = snapshot.phase === "speaking";
  return <section className="ov-pane mock-prompt" aria-label="Current turn">
    <div className="ov-pane-body" tabIndex={0}>
      <div className="mock-status" data-phase={snapshot.phase} role="status">
        <span className="mock-status-dot" aria-hidden="true" />{turnStatus(snapshot)}
      </div>
      {question && <>
        <h2 className="mock-question" dir="auto" lang={snapshot.language}>{question.text}</h2>
        {snapshot.status === "answering" && <div className="mock-prompt-actions">
          {snapshot.canSpeak ? (speaking
            ? <button type="button" className="mock-link" onClick={() => onCommand({ type: "stop_audio" })}>Stop interviewer</button>
            : <button type="button" className="mock-link" disabled={!canAct} onClick={() => onCommand({ type: "repeat" })}><Icon name="headphones" size={14} />Repeat question</button>)
            : <span className="mock-audio-note">Interviewer audio unavailable</span>}
          <button type="button" className="mock-link" disabled={!canAct} onClick={() => onCommand({ type: "skip" })}>Skip question</button>
        </div>}
      </>}
      {(snapshot.error || snapshot.status === "failed") && <div className="mock-error" role="alert">
        <p>{snapshot.error || "The interviewer could not prepare this turn."}</p>
        {snapshot.status === "failed" && <button className="mock-button" disabled={snapshot.busy} onClick={() => onCommand({ type: "retry_generation" })}>Retry generation</button>}
      </div>}
    </div>
  </section>;
}

export function MockInterviewOverlay({ snapshot, onCommand, embedded = false, compact = false, windowControls, notesPanel, style }: {
  snapshot: MockInterviewSnapshot;
  onCommand: SendCommand;
  embedded?: boolean;
  compact?: boolean;
  windowControls?: ReactNode;
  notesPanel?: ReactNode;
  style?: CSSProperties;
}) {
  const question = snapshot.questions.find(item => item.id === snapshot.questionId);
  const turnKey = JSON.stringify([snapshot.sessionId, snapshot.questionId, question?.answers.length]);
  const paused = snapshot.status === "paused";
  const finished = snapshot.status === "finished";
  const [shortTranscript, setShortTranscript] = useState(false);
  const { attributes } = useAnswerAppearance();
  const drag = embedded ? undefined : "header";
  return <section className={`ov mock-interview${embedded ? " mock-embedded" : ""}${compact ? " is-compact" : ""}`} style={style} aria-label="Mock interview" data-transcript={shortTranscript && !compact}>
    <header className="ov-head mock-header" data-native-drag-region={drag}>
      <div className="ov-head-status" data-native-drag-region={drag}>
        <span className="ov-brand" data-native-drag-region={drag}><RubyMark /></span>
        <strong className="mock-title" data-native-drag-region={drag}>Mock interview</strong>
        <span className="mock-topic" title={snapshot.topic} data-native-drag-region={drag}>{snapshot.topic}</span>
      </div>
      <div className="ov-window-actions">
        {!embedded && !compact && <button type="button" className="ui-icon-btn mock-switch-pane" aria-label={shortTranscript ? "Show current turn" : "Show transcript"}
          title={shortTranscript ? "Show current turn" : "Show transcript"} aria-pressed={shortTranscript} onClick={() => setShortTranscript(value => !value)}>
          <Icon name={shortTranscript ? "practiceTarget" : "document"} size={15} />
        </button>}
        {windowControls}
      </div>
    </header>
    {notesPanel}
    <div className="ov-body ov-split mock-body" {...attributes}>
      {!compact && <InterviewTranscript questions={snapshot.questions} language={snapshot.language} />}
      {!compact && <PaneDivider pane="transcript" label="Resize interview transcript and current turn" />}
      <InterviewPrompt snapshot={snapshot} question={question} onCommand={onCommand} />
    </div>
    {!finished && <>{!embedded && <PaneDivider pane="composer" label="Resize interview controls" />}
    <footer className="mock-footer">
      <TurnControls key={turnKey} snapshot={snapshot} onCommand={onCommand} />
      <div className="mock-session-actions">
        {snapshot.status !== "failed" && <button type="button" className="mock-button" disabled={snapshot.busy} onClick={() => onCommand({ type: paused ? "resume" : "pause" })}>{paused ? "Resume" : "Pause"}</button>}
        <button type="button" className="mock-button mock-end" disabled={snapshot.busy} onClick={() => onCommand({ type: "finish" })}><Icon name="power" size={14} />End interview</button>
      </div>
    </footer></>}
  </section>;
}
