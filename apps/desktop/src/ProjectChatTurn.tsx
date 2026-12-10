import { useEffect, useRef, useState } from "react";
import { CodeAnswer } from "./CodeAnswer";
import { meetingAnswerParts, ProjectMeetingAnswer } from "./ProjectMeetingAnswer";
import { evidenceQuestion } from "./ProjectChatComposer";
import { limitTime } from "./ProjectChatUsage";
import { AgentIcon } from "./AgentIcon";
import { chatFailure, RecoveryAction, useFailureReset } from "./ProjectChatFailure";
import { COPIED_MS, copyText } from "./follow";
import type { ChatTurn, ProjectChatStore } from "./projectChatSession";
import { fileReferences } from "./projectChatContext";
import { IconButton } from "./ui";
import { Icon } from "./ui/Icon";
import { createLocalWorkQuestion, createWorkQuestion, getLocalWorkQuestion, getWorkQuestion, projectAIAgentLabel, supportsProjectAIFollowups, type WorkRateLimit } from "./workConnector";

/** One window submits and reads a turn. Other windows render its shared progress. */
export function ProjectChatDelivery({ store, turn, accountScope }: {
  store: ProjectChatStore; turn: ChatTurn; accountScope?: string;
}) {
  // The component is keyed by job and retry. Progress must not restart its POST.
  const initial = useRef(turn).current;
  useEffect(() => {
    let active = true;
    const createQuestion = initial.connector.local ? createLocalWorkQuestion : createWorkQuestion;
    const readQuestion = initial.connector.local ? getLocalWorkQuestion : getWorkQuestion;
    let last = initial.response;
    let watch = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function run() {
      try {
        const result = last
          ? await readQuestion(initial.connector.id, initial.jobId, accountScope, watch ? { after: last.revision } : undefined)
          : await createQuestion(initial.connector.id, initial.jobId, initial.question, accountScope, store.deliveryOptions(initial));
        if (!active) return;
        // The first GET starts immediately. A watch-capable relay waits on changes;
        // older relays and those without notifications keep the ordinary polling cadence.
        if (last) watch = Boolean(result.revision);
        last = result;
        store.received(initial.key, initial.jobId, result);
        if (result.status === "running" || result.status === "queued") {
          if (watch) void run();
          else timer = setTimeout(() => void run(), initial.connector.supports_streaming ? 400 : 1500);
        }
      } catch (cause) {
        if (active) store.failed(initial.key, initial.jobId, cause instanceof Error ? cause.message : String(cause));
      }
    }
    void run();
    return () => { active = false; clearTimeout(timer); };
  }, [initial, accountScope, store]);
  return null;
}

export function ProjectChatTurn({ turn, onReply, onRetry, onEdit, onRefresh, hasDraft, hasRecovery, activeReply, limits, onEvidence, onSummary }: {
  turn: ChatTurn; onReply: () => void; onRetry: () => void; onEdit: () => void; onRefresh: () => void; hasDraft: boolean; hasRecovery: boolean; activeReply: boolean;
  limits: WorkRateLimit[]; onEvidence: () => void; onSummary: () => void;
}) {
  const [copyState, setCopyState] = useState<"" | "copied" | "failed">("");
  useEffect(() => {
    if (!copyState) return;
    const timer = setTimeout(() => setCopyState(""), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copyState]);
  const response = turn.response;
  const status = response?.status;
  const complete = status === "completed";
  const failure = chatFailure(turn);
  const reset = useFailureReset(turn, hasRecovery ? undefined : failure, limits);
  const answer = complete ? response?.answer : response?.partial_answer;
  const meeting = turn.options?.answer_mode ? turn.options.answer_mode !== "standalone" : turn.source === "meeting";
  const streaming = !complete && !failure;
  const spoken = meeting && answer ? meetingAnswerParts(answer, streaming) : undefined;
  const copyAnswer = spoken?.reply ?? answer;
  const source = turn.source === "meeting" ? "Meeting question" : "You";
  const label = projectAIAgentLabel(turn.connector);
  const references = complete && answer && !spoken?.evidence ? fileReferences(answer) : [];
  const meta = [response?.model ?? turn.options?.model, response?.effort ?? turn.options?.effort].filter(Boolean).join(" · ");
  const waiting = turn.connector.local ? "Waiting for the local agent…" : "Waiting for the work laptop…";
  const phase = turn.waitingForTurn ? "Waiting for the previous answer…" : response?.pending_approval ? "Waiting for permission…" : status === "queued" ? waiting : status === "running"
    ? answer ? "Answering…" : "Checking the project…" : complete ? "Answer ready" : "Sending…";
  return (
    <article className="project-chat-turn" data-project-turn={turn.key}>
      <div className="project-chat-question">
        <span className="project-chat-byline"><Icon name={turn.source === "meeting" ? "mic" : "user"} size={13} />{source}</span>
        <p>{turn.question}</p>
      </div>
      {(!failure || answer) && <section className="project-chat-answer" aria-label={label + " answer"}>
        <div className="project-chat-byline">
          <span className="project-chat-ai-mark"><AgentIcon id={turn.connector.agent} size={15} /></span>
          <strong>{label}</strong>
          {meta && <small>{meta}</small>}
          {complete && copyAnswer && <IconButton label={copyState === "copied" ? "Copied answer" : "Copy answer"}
            size="sm" icon={<Icon name={copyState === "copied" ? "check" : "copy"} size={14} />}
            onClick={() => { void copyText(copyAnswer).then(ok => setCopyState(ok ? "copied" : "failed")); }} />}
        </div>
        {answer && <div className="project-chat-body" aria-live="off">{spoken
          ? <ProjectMeetingAnswer parts={spoken} streaming={streaming} showEvidence={turn.question === evidenceQuestion} />
          : <CodeAnswer text={answer} streaming={streaming} />}</div>}
        {!failure && <div className={complete ? "project-chat-sr" : "project-chat-phase"} role="status">{phase}</div>}
        {copyState === "failed" && <small role="status">Couldn’t copy. Select the answer to copy it.</small>}
        {references.length > 0 && <details className="project-chat-sources">
          <summary>{references.length === 1 ? "1 source reference" : references.length + " source references"}</summary>
          <ul>{references.map(ref => <li key={ref}><code>{ref}</code></li>)}</ul>
        </details>}
        {complete && supportsProjectAIFollowups(turn.connector) && <div className="project-chat-turn-actions">
          <button className="project-chat-text-btn" type="button" aria-pressed={activeReply} onClick={onReply}><Icon name="restore" size={13} />Follow up</button>
          {activeReply && <>
            <button className="project-chat-text-btn" type="button" onClick={onEvidence}><Icon name="files" size={13} />Show evidence</button>
            <button className="project-chat-text-btn" type="button" aria-label="Summarize for the meeting" onClick={onSummary}><Icon name="textLength" size={13} />Summarize</button>
          </>}
        </div>}
      </section>}
      {failure && <div className="project-chat-interruption">
        <div role="status"><Icon name={failure.icon} size={15} /><span>{failure.summary}</span></div>
        {!hasRecovery && <details>
          <summary>Recovery options</summary>
          <p>{failure.detail}</p>
          {reset > 0 && <p>Limit resets <time dateTime={new Date(reset * 1000).toISOString()}>{limitTime(reset)}</time>.</p>}
          <div className="project-chat-recovery-actions">
            <RecoveryAction failure={failure} reset={reset} hasDraft={hasDraft} onEdit={onEdit} onRetry={onRetry} onRefresh={onRefresh} />
          </div>
        </details>}
      </div>}
    </article>
  );
}
