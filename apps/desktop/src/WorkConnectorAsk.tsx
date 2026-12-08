import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { atBottom } from "./follow";
import { inTauri } from "./api";
import { useProjectChatStorage, type ChatDestination } from "./ProjectChatStorage";
import { createProjectChatWriter } from "./localProjectChat";
import { ProjectChatComposer, entryQuestion, evidenceQuestion, summaryQuestion } from "./ProjectChatComposer";
import { ProjectChatUsage, reportedLimits } from "./ProjectChatUsage";
import { ProjectChatRecovery, chatFailure } from "./ProjectChatFailure";
import { ProjectChatDelivery, ProjectChatTurn } from "./ProjectChatTurn";
import { createProjectChat, pendingTurn, type ChatTurn } from "./projectChatSession";
import { Button, ConfirmDialog, IconButton } from "./ui";
import { Icon } from "./ui/Icon";
import {
  listWorkConnectors, projectAIAgentLabel, projectAIOptions, removeWorkConnector, supportsProjectAIOptions, supportsProjectAIFollowups,
  type WorkConnector, type WorkQuestionOptions,
} from "./workConnector";
import "./workConnector.css";

export interface WorkQuestionCandidate {
  id: string;
  question: string;
}
export interface WorkQuestionRequest extends WorkQuestionCandidate {
  requestKey: string;
}
interface WorkConnectorAskProps {
  candidates?: readonly WorkQuestionCandidate[];
  accountScope?: string;
  profile?: string | null;
  manageConnections?: boolean;
  sessionId?: string;
  standaloneId?: string;
  requestedQuestion?: WorkQuestionRequest | null;
}

/** Keep a standalone conversation attached to this surface across temporary account reads. */
export function useStandaloneProjectChat(accountScope?: string | null, profile?: string | null, sessionId?: string) {
  const groups = useRef(new Map<string, string>());
  let id: string | undefined;
  if (accountScope && !sessionId) {
    const workspace = JSON.stringify([accountScope, profile ?? null]);
    id = groups.current.get(workspace);
    if (!id) { id = crypto.randomUUID(); groups.current.set(workspace, id); }
  }
  return id;
}

export function WorkConnectorAsk(props: WorkConnectorAskProps) {
  return <WorkConnectorQuestions key={JSON.stringify([props.accountScope, props.profile, props.sessionId, props.standaloneId])} {...props} />;
}

function WorkConnectorQuestions({ candidates, accountScope, profile = null, manageConnections = false, sessionId, standaloneId, requestedQuestion }: WorkConnectorAskProps) {
  const storage = useProjectChatStorage(accountScope ? { accountScope, profile } : undefined);
  const [saveFailed, setSaveFailed] = useState<ChatDestination | null>(null);
  const [history] = useState(() => inTauri && accountScope
    ? createProjectChatWriter({ accountScope, profile }, sessionId, setSaveFailed, standaloneId) : undefined);
  const [store] = useState(() => createProjectChat(accountScope, sessionId, profile, history?.record));
  useEffect(() => history?.connect(), [history]);
  const { turns, preferences } = useSyncExternalStore(store.subscribe, store.getSnapshot);
  useEffect(store.connect, [store]);
  const { project: selectedId, automatic } = preferences;
  const [connectors, setConnectors] = useState<WorkConnector[]>([]);
  const [listError, setListError] = useState("");
  const [loading, setLoading] = useState(true);
  const [refresh, setRefresh] = useState(0);
  const [notice, setNotice] = useState("");
  const [usageOpen, setUsageOpen] = useState(false);
  const [removeTarget, setRemoveTarget] = useState<WorkConnector | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [replyFocus, setReplyFocus] = useState<{ project: string; key: string | null } | null>(null);
  const removed = useRef(new Set<string>());
  const seenCandidates = useRef(new Set<string>());
  const handledRequest = useRef<string | undefined>(undefined);
  const composer = useRef<HTMLTextAreaElement>(null);
  const feed = useRef<HTMLDivElement>(null);
  const followsLatest = useRef(true);
  const requestedScroll = useRef<string | null>(null);
  const [awayFromLatest, setAwayFromLatest] = useState(false);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function update(passive = false) {
      try {
        const response = await listWorkConnectors(accountScope, passive);
        if (!active) return;
        const available = response.filter(item => !removed.current.has(item.id));
        setConnectors(available);
        setListError("");
        const current = store.getSnapshot().preferences.project;
        if (current && !available.some(c => c.id === current)) {
          store.setPreferences({ project: "", automatic: false, options: null });
        }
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
    return () => { active = false; clearTimeout(timer); };
  }, [accountScope, refresh, store]);

  const selected = connectors.find(item => item.id === selectedId);
  const visibleTurns = turns.filter(turn => turn.connector.id === selectedId);
  const latest = visibleTurns[visibleTurns.length - 1];
  const failure = latest && chatFailure(latest);
  const focused = replyFocus?.project === selectedId ? visibleTurns.find(t => t.key === replyFocus.key) : latest;
  const reply = focused?.response?.status === "completed" && selected && supportsProjectAIFollowups(selected)
    && (storage.destination !== "server" || focused.destination === "server") ? focused : null;
  const text = drafts[selectedId] ?? "";
  const settings = selected ? preferences.options ?? projectAIOptions(selected) : null;
  // Context belongs to a particular request. Changing the selected model must
  // not present another model's context window as the current one.
  const candidate = focused ?? latest;
  const requestedModel = candidate?.options?.model === undefined ? candidate?.connector.model : candidate.options.model;
  const usageTurn = candidate && selected && candidate.connector.agent === selected.agent
    && (requestedModel ?? null) === settings?.model ? candidate : undefined;
  const limits = reportedLimits(selected, visibleTurns);
  function editDraft(value: string) {
    if (!text && value) setReplyFocus({ project: selectedId, key: reply?.key ?? null });
    setDrafts(prev => ({ ...prev, [selectedId]: value }));
  }

  function reviseQuestion(turn: ChatTurn) {
    if (!text.trim()) {
      setDrafts(prev => ({ ...prev, [selectedId]: turn.question }));
      setReplyFocus({ project: selectedId, key: null });
    }
    composer.current?.focus();
  }

  function pickProject(id: string) {
    for (const q of candidates ?? []) seenCandidates.current.add(q.id);
    store.setPreferences({ project: id, options: null, automatic: false });
    setNotice("");
    setReplyFocus(null);
    followsLatest.current = true;
    setAwayFromLatest(false);
  }

  const submit = useCallback((target: WorkConnector, raw: string, source: ChatTurn["source"], questionId?: string, parent?: ChatTurn | null) => {
    const question = raw.trim();
    if (!question) return;
    if (Array.from(question).length > 4000) {
      setNotice("The question is longer than 4,000 characters. Shorten it before sending.");
      return;
    }
    setNotice("");
    const pref = store.getSnapshot().preferences;
    let options: WorkQuestionOptions | undefined;
    if (supportsProjectAIOptions(target) && target.id === pref.project && pref.options) options = { ...pref.options };
    if (supportsProjectAIFollowups(target) && parent?.connector.id === target.id && parent.response?.status === "completed"
        && parent.response.answer && (storage.destination !== "server" || parent.destination === "server")) {
      const exchange = {
        question: Array.from(parent.question).slice(0, 500).join(""),
        answer: Array.from(parent.response.answer).slice(0, 1500).join(""),
      };
      options = { ...options, parent_id: parent.jobId, history: [...(parent.options?.history ?? []).slice(-2), exchange] };
    }
    return store.add({ jobId: questionId ?? crypto.randomUUID(), connector: target, source, question, options, destination: storage.destination });
  }, [store, storage.destination]);

  useEffect(() => {
    for (const item of candidates ?? []) {
      if (seenCandidates.current.has(item.id)) continue;
      seenCandidates.current.add(item.id);
      if (automatic && preferences.automaticOwner === store.peer && selected) submit(selected, item.question, "meeting", item.id);
    }
  }, [automatic, preferences.automaticOwner, store, candidates, selected, submit]);

  useEffect(() => {
    if (!requestedQuestion || handledRequest.current === requestedQuestion.requestKey || loading) return;
    // A deliberate click with one paired project is unambiguous. With multiple
    // targets we keep the clicked question until the person selects one.
    const target = selected ?? (connectors.length === 1 ? connectors[0] : undefined);
    if (!target) return;
    handledRequest.current = requestedQuestion.requestKey;
    if (!selected) store.setPreferences({ project: target.id, options: null, automatic: false });
    const key = submit(target, requestedQuestion.question, "meeting", requestedQuestion.id);
    if (!key) return;
    setReplyFocus({ project: target.id, key });
    requestedScroll.current = key;
  }, [requestedQuestion, selected, connectors, loading, store, submit]);

  useLayoutEffect(() => {
    const list = feed.current;
    if (!list) return;
    const key = requestedScroll.current;
    if (key) {
      const item = Array.from(list.querySelectorAll<HTMLElement>("[data-project-turn]")).find(el => el.dataset.projectTurn === key);
      if (!item) return;
      requestedScroll.current = null;
      list.scrollTop += item.getBoundingClientRect().top - list.getBoundingClientRect().top;
      followsLatest.current = atBottom(list);
      setAwayFromLatest(!followsLatest.current);
    } else if (followsLatest.current) list.scrollTop = list.scrollHeight;
  }, [turns, selectedId, replyFocus]);

  function sendDraft(question = text, parent = reply, keepDraft = false) {
    if (!selected) return;
    const key = submit(selected, question, "user", undefined, parent);
    if (!key) return;
    if (!keepDraft) {
      setDrafts(prev => ({ ...prev, [selected.id]: "" }));
      setReplyFocus({ project: selected.id, key });
    }
    followsLatest.current = true;
    setAwayFromLatest(false);
    composer.current?.focus();
  }

  async function revoke(target: WorkConnector) {
    await removeWorkConnector(target.id, accountScope);
    removed.current.add(target.id);
    setConnectors(current => current.filter(item => item.id !== target.id));
    if (store.getSnapshot().preferences.project === target.id) pickProject("");
    setRemoveTarget(null);
    setRefresh(n => n + 1);
  }

  const waitingForTarget = requestedQuestion && !selected && handledRequest.current !== requestedQuestion.requestKey;
  const suggestedQuestions = [...(candidates ?? [])].slice(-2).reverse();
  return (
    <section className="work-connector-ask project-chat" aria-label="Ask your work laptop">
      {turns.filter(turn => turn.owner === store.peer && pendingTurn(turn)).map(turn =>
        <ProjectChatDelivery key={turn.key + "/" + turn.jobId + "/" + turn.attempt} turn={turn} store={store} accountScope={accountScope} />)}
      <div className="project-chat-connections">
        <div className="project-chat-connection-row">
          <Icon name="monitor" size={16} />
          {connectors.length > 0 ? <select className="project-chat-select" aria-label="Work laptop and project" value={selectedId} onChange={e => pickProject(e.target.value)}>
            <option value="">Select a project</option>
            {connectors.map(item => <option key={item.id} value={item.id}>
              {item.label} · {item.project_label} · {projectAIAgentLabel(item)}{item.online ? "" : " (offline)"}
            </option>)}
          </select> : <strong>{loading ? "Finding work laptops…" : "Work laptops"}</strong>}
          <IconButton size="sm" label="Refresh work laptops" icon={<Icon name="refresh" size={14} />} onClick={() => setRefresh(n => n + 1)} />
        </div>
        {listError && <p role="alert" className="project-chat-error">{listError}</p>}
        <p className="project-chat-hint">New questions · {storage.destination === "server" ? "Server History and knowledge" : "Device History"}</p>
        {storage.error && <p role="status" className="project-chat-hint">{storage.error} <button className="project-chat-text-btn" onClick={storage.reload}>Refresh</button></p>}
        {saveFailed && <div role="status" className="project-chat-hint">Couldn’t save this chat to {saveFailed === "server" ? "server" : "device"} History.{" "}
          <button type="button" className="project-chat-text-btn" onClick={history?.retry}>Retry saving</button></div>}
        {selected && !selected.online && <p className="project-chat-hint" role="status">This laptop is offline. Questions can wait up to five minutes for it to reconnect.</p>}
        {manageConnections && selected && <Button size="sm" variant="danger-ghost" onClick={() => setRemoveTarget(selected)}>Remove from account…</Button>}
        {candidates !== undefined && selected && <label className="project-chat-auto">
          <input type="checkbox" checked={automatic} aria-label="Send new meeting questions to this project automatically" onChange={e => {
            for (const q of candidates) seenCandidates.current.add(q.id);
            store.setPreferences({ automatic: e.target.checked });
          }} />
          Auto-send meeting questions
        </label>}
      </div>
      <div className="project-chat-feed" ref={feed} aria-label="Project conversation" role="region"
        onScroll={e => { followsLatest.current = atBottom(e.currentTarget); setAwayFromLatest(!followsLatest.current); }}>
        {visibleTurns.length === 0 && !loading && <div className="project-chat-empty">
          <span className="project-chat-empty-mark"><Icon name="layers" size={23} /></span>
          <h3>{waitingForTarget ? "Choose a project for this question" : selected ? "Ask about " + selected.project_label : "Connect to your project"}</h3>
          {waitingForTarget && <blockquote>{requestedQuestion.question}</blockquote>}
          {!selected && <p>{connectors.length ? "Select the work laptop and project above." : "Open Settings → Work laptop on the computer with your project."}</p>}
          {selected && (suggestedQuestions.length > 0
            ? <div className="project-chat-prompts">{suggestedQuestions.map(q =>
              <button key={q.id} type="button" onClick={() => submit(selected, q.question, "meeting", q.id)}><Icon name="mic" size={13} />{q.question}</button>)}</div>
            : <button type="button" className="project-chat-starter" onClick={() => sendDraft(entryQuestion, null)}>
              Find the project entry point <Icon name="arrow" size={13} /></button>)}
        </div>}
        {visibleTurns.map(turn => <ProjectChatTurn key={turn.key} turn={turn} activeReply={reply?.key === turn.key}
          hasDraft={Boolean(text.trim()) && text !== turn.question} hasRecovery={turn.key === latest?.key} onRefresh={() => setRefresh(n => n + 1)} onEdit={() => reviseQuestion(turn)} limits={limits.windows} onEvidence={() => sendDraft(evidenceQuestion, turn, Boolean(text))} onSummary={() => sendDraft(summaryQuestion, turn, Boolean(text))}
          onRetry={() => store.retry(turn)} onReply={() => { setReplyFocus({ project: selectedId, key: turn.key }); composer.current?.focus(); }} />)}
      </div>
      {awayFromLatest && visibleTurns.length > 0 && <button type="button" className="project-chat-latest" onClick={() => {
        if (feed.current) feed.current.scrollTop = feed.current.scrollHeight;
        followsLatest.current = true; setAwayFromLatest(false);
      }}>Jump to latest <Icon name="chevronDown" size={13} /></button>}
      {connectors.length > 0 && <ProjectChatComposer key={selectedId} connector={selected} options={preferences.options}
        onOptionsChange={options => store.setPreferences({ options })} editor={composer} text={text} onTextChange={editDraft}
        replyTo={reply?.question} onNewQuestion={() => setReplyFocus({ project: selectedId, key: null })}
        onSend={(question, asReply, keepDraft) => sendDraft(question, asReply ? reply : null, keepDraft)} notice={notice}
        recovery={latest && failure && <ProjectChatRecovery turn={latest} failure={failure} limits={limits.windows} hasDraft={Boolean(text.trim()) && text !== latest.question}
          onRefresh={() => setRefresh(n => n + 1)} onRetry={() => store.retry(latest)} onEdit={() => reviseQuestion(latest)} onUsage={() => setUsageOpen(true)} />}
        usage={<ProjectChatUsage connector={selected} turn={usageTurn} limits={limits} open={usageOpen} onOpenChange={setUsageOpen} />} />}
      {manageConnections && removeTarget && <ConfirmDialog open onOpenChange={open => { if (!open) setRemoveTarget(null); }}
        title={`Remove ${removeTarget.label} from this account?`} confirmLabel="Remove work laptop" onConfirm={() => revoke(removeTarget)}>
        The laptop will lose access to questions for {removeTarget.project_label}. This removes its queued questions and answers.
      </ConfirmDialog>}
    </section>
  );
}