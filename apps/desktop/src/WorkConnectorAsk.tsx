import { useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { Button, ConfirmDialog } from "./ui";
import "./workConnector.css";
import {
  createWorkQuestion,
  getWorkQuestion,
  listWorkConnectors,
  removeWorkConnector,
  type WorkConnector,
  type WorkQuestion,
} from "./workConnector";

export interface WorkQuestionCandidate {
  id: string;
  question: string;
}

interface SubmittedQuestion {
  id: string;
  text: string;
  connector: WorkConnector;
  accountScope?: string;
}

function QuestionResult({ submission }: { submission: SubmittedQuestion }) {
  const [result, setResult] = useState<WorkQuestion | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const accepted = useRef(false);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function update() {
      try {
        const next = accepted.current
          ? await getWorkQuestion(submission.connector.id, submission.id, submission.accountScope)
          : await createWorkQuestion(submission.connector.id, submission.id, submission.text, submission.accountScope);
        if (!active) return;
        accepted.current = true;
        setError("");
        setResult(next);
        if (next.status === "queued" || next.status === "running") {
          timer = setTimeout(() => void update(), 1500);
        }
      } catch (cause) {
        if (active) setError(cause instanceof Error ? cause.message : String(cause));
      }
    }
    void update();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [submission, attempt]);

  const status = result?.status;
  return (
    <article className="work-connector-result">
      <strong>{submission.text}</strong>
      <small>{submission.connector.label} · {submission.connector.project_label}</small>
      <div role="status" aria-live="polite">
        {error ? (
          <>
            <p>{error}</p>
            <Button size="sm" onClick={() => { setError(""); setAttempt(n => n + 1); }}>Retry</Button>
          </>
        ) : status === "completed" ? (
          <p className="work-connector-answer">{result?.answer}</p>
        ) : status === "failed" || status === "expired" ? (
          <p>{result?.error || (status === "expired" ? "The question expired before the work laptop answered." : "The work laptop could not answer this question.")}</p>
        ) : (
          <p>{status === "running" ? "Checking the project…" : status === "queued" ? "Waiting for the work laptop…" : "Sending…"}</p>
        )}
      </div>
    </article>
  );
}

interface WorkConnectorAskProps {
  candidates?: readonly WorkQuestionCandidate[];
  accountScope?: string;
  manageConnections?: boolean;
}

export function WorkConnectorAsk(props: WorkConnectorAskProps) {
  return <WorkConnectorQuestions key={props.accountScope ?? ""} {...props} />;
}

function WorkConnectorQuestions({ candidates, accountScope, manageConnections = false }: WorkConnectorAskProps) {
  const [connectors, setConnectors] = useState<WorkConnector[]>([]);
  const [selectedId, setSelectedId] = useState("");
  const [listError, setListError] = useState("");
  const [loading, setLoading] = useState(true);
  const [refresh, setRefresh] = useState(0);
  const [automatic, setAutomatic] = useState(false);
  const [draft, setDraft] = useState("");
  const [questionNotice, setQuestionNotice] = useState("");
  const [removeTarget, setRemoveTarget] = useState<WorkConnector | null>(null);
  const removed = useRef(new Set<string>());
  const [submissions, setSubmissions] = useState<SubmittedQuestion[]>([]);
  const seenCandidates = useRef(new Set<string>());

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function update(passive = false) {
      try {
        const next = await listWorkConnectors(accountScope, passive);
        if (!active) return;
        const available = next.filter(item => !removed.current.has(item.id));
        setConnectors(available);
        setListError("");
        setSelectedId(current => available.some(item => item.id === current) ? current : "");
      } catch (cause) {
        if (active) setListError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        if (active) {
          setLoading(false);
          timer = setTimeout(() => void update(true), 15000);
        }
      }
    }
    void update();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [accountScope, refresh]);

  const selected = connectors.find(item => item.id === selectedId);
  const submit = useCallback((connector: WorkConnector, question: string, id: string = crypto.randomUUID()) => {
    const text = question.trim();
    if (!text) return;
    if (text.length > 4000) {
      setQuestionNotice("A meeting question exceeded 4,000 characters. Enter a shorter version below.");
      return;
    }
    const submission = { id, text, connector, accountScope };
    setSubmissions(current => [submission, ...current]);
  }, [accountScope]);

  useEffect(() => {
    for (const item of candidates ?? []) {
      if (seenCandidates.current.has(item.id)) continue;
      seenCandidates.current.add(item.id);
      // Both live windows receive the same question UUID and can share its relay job.
      if (automatic && selected) submit(selected, item.question, item.id);
    }
  }, [automatic, candidates, selected, submit]);

  function setAutomaticForwarding(value: boolean) {
    for (const item of candidates ?? []) seenCandidates.current.add(item.id);
    setAutomatic(value);
  }

  function send(event: FormEvent) {
    event.preventDefault();
    if (!selected || !draft.trim()) return;
    setQuestionNotice("");
    submit(selected, draft);
    setDraft("");
  }

  async function revoke(target: WorkConnector) {
    await removeWorkConnector(target.id, accountScope);
    removed.current.add(target.id);
    setConnectors(current => current.filter(item => item.id !== target.id));
    setSelectedId(current => current === target.id ? "" : current);
    setSubmissions(current => current.filter(item => item.connector.id !== target.id));
    setAutomatic(false);
    setRemoveTarget(null);
    setRefresh(n => n + 1);
  }

  return (
    <section className="work-connector-ask" aria-label="Ask your work laptop">
      <div className="work-connector-heading">
        <strong>Ask your work laptop</strong>
        <Button size="sm" onClick={() => setRefresh(n => n + 1)} aria-label="Refresh work laptops">Refresh</Button>
      </div>
      {listError && <p role="alert">{listError}</p>}
      {loading ? <p role="status">Finding work laptops…</p> : connectors.length === 0 ? (
        !listError && <p>To connect a project, open Settings → Work laptop on that computer.</p>
      ) : (
        <form onSubmit={send}>
          <label>
            Work laptop and project
            <select className="ui-input" value={selectedId} onChange={event => { setAutomaticForwarding(false); setSelectedId(event.target.value); }}>
              <option value="">Select a project</option>
              {connectors.map(item => (
                <option key={item.id} value={item.id}>
                  {item.label} · {item.project_label} · {item.agent === "claude" ? "Claude Code" : "Codex"}{item.online ? "" : " (offline)"}
                </option>
              ))}
            </select>
          </label>
          {manageConnections && selected && (
            <Button size="sm" variant="danger-ghost" onClick={() => setRemoveTarget(selected)}>Remove from account…</Button>
          )}
          {selected && !selected.online && <p role="status">This laptop is offline. Questions can wait up to five minutes for it to reconnect.</p>}
          {questionNotice && <p role="status">{questionNotice}</p>}
          <label>
            Project question
            <textarea className="ui-input" value={draft} maxLength={4000} rows={2} onChange={event => setDraft(event.target.value)} />
          </label>
          <Button type="submit" variant="primary" size="sm" disabled={!selected || !draft.trim()}>Ask work laptop</Button>
          {candidates !== undefined && (
            <label className="work-connector-toggle">
              <input type="checkbox" checked={automatic && Boolean(selected)} disabled={!selected} onChange={event => setAutomaticForwarding(event.target.checked)} />
              Send new meeting questions to this project automatically
            </label>
          )}
        </form>
      )}
      {submissions.map(item => <QuestionResult key={item.id} submission={item} />)}
      {manageConnections && removeTarget && (
        <ConfirmDialog open onOpenChange={open => { if (!open) setRemoveTarget(null); }}
          title={`Remove ${removeTarget.label} from this account?`} confirmLabel="Remove work laptop"
          onConfirm={() => revoke(removeTarget)}>
          The laptop will lose access to questions for {removeTarget.project_label}. This removes its queued questions and answers.
        </ConfirmDialog>
      )}
    </section>
  );
}
