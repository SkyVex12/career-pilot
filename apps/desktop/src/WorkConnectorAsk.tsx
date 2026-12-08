import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { atBottom } from "./follow";
import { ProjectAIModelPicker } from "./ProjectAIModelPicker";
import { ProjectChatDelivery, ProjectChatTurn } from "./ProjectChatTurn";
import { createProjectChat, pendingTurn, type ChatTurn } from "./projectChatSession";
import { Button, ConfirmDialog, IconButton } from "./ui";
import { Icon } from "./ui/Icon";
import {
  listWorkConnectors, projectAIOptions, removeWorkConnector, supportsProjectAIOptions,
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
  manageConnections?: boolean;
  sessionId?: string;
  requestedQuestion?: WorkQuestionRequest | null;
}

export function WorkConnectorAsk(props: WorkConnectorAskProps) {
  return <WorkConnectorQuestions key={JSON.stringify([props.accountScope, props.sessionId])} {...props} />;
}

function WorkConnectorQuestions({ candidates, accountScope, manageConnections = false, sessionId, requestedQuestion }: WorkConnectorAskProps) {
  const [store] = useState(() => createProjectChat(accountScope, sessionId));
  const { turns, preferences } = useSyncExternalStore(store.subscribe, store.getSnapshot);
  useEffect(store.connect, [store]);
  const { project: selectedId, automatic } = preferences;
  const [connectors, setConnectors] = useState<WorkConnector[]>([]);
  const [listError, setListError] = useState("");
  const [loading, setLoading] = useState(true);
  const [refresh, setRefresh] = useState(0);
  const [notice, setNotice] = useState("");
  const [removeTarget, setRemoveTarget] = useState<WorkConnector | null>(null);
  const [draft, setDraft] = useState({ project: "", text: "" });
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
  const focused = replyFocus?.project === selectedId ? visibleTurns.find(t => t.key === replyFocus.key) : latest;
  const reply = focused?.response?.status === "completed" && selected && supportsProjectAIOptions(selected) ? focused : null;
  const text = draft.project === selectedId ? draft.text : "";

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
    if (supportsProjectAIOptions(target)) {
      if (target.id === pref.project && pref.options) options = { ...pref.options };
      if (parent?.connector.id === target.id && parent.response?.status === "completed") {
        options = { ...options, parent_id: parent.jobId };
      }
    }
    return store.add({ jobId: questionId ?? crypto.randomUUID(), connector: target, source, question, options });
  }, [store]);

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

  function sendDraft(question = text, parent = reply) {
    if (!selected) return;
    const key = submit(selected, question, "user", undefined, parent);
    if (!key) return;
    setDraft({ project: selected.id, text: "" });
    setReplyFocus({ project: selected.id, key });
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
              {item.label} · {item.project_label} · {item.agent === "claude" ? "Claude Code" : "Codex"}{item.online ? "" : " (offline)"}
            </option>)}
          </select> : <strong>{loading ? "Finding work laptops…" : "Work laptops"}</strong>}
          <IconButton size="sm" label="Refresh work laptops" icon={<Icon name="refresh" size={14} />} onClick={() => setRefresh(n => n + 1)} />
        </div>
        {listError && <p role="alert" className="project-chat-error">{listError}</p>}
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
            : <button type="button" className="project-chat-starter" onClick={() => sendDraft("Where is the main entry point for this project?", null)}>
              Find the project entry point <Icon name="arrow" size={13} /></button>)}
        </div>}
        {visibleTurns.map(turn => <ProjectChatTurn key={turn.key} turn={turn} activeReply={reply?.key === turn.key}
          onRetry={() => store.retry(turn)} onReply={() => { setReplyFocus({ project: selectedId, key: turn.key }); composer.current?.focus(); }} />)}
      </div>
      {awayFromLatest && visibleTurns.length > 0 && <button type="button" className="project-chat-latest" onClick={() => {
        if (feed.current) feed.current.scrollTop = feed.current.scrollHeight;
        followsLatest.current = true; setAwayFromLatest(false);
      }}>Jump to latest <Icon name="chevronDown" size={13} /></button>}
      {connectors.length > 0 && <form className="project-chat-compose" onSubmit={e => { e.preventDefault(); sendDraft(); }}>
        {notice && <p role="status">{notice}</p>}
        {reply && <div className="project-chat-reply">
          <div className="project-chat-reply-target"><Icon name="restore" size={13} /><span title={reply.question}>Replying to {reply.question}</span>
            <IconButton size="sm" label="Start a new question" icon={<Icon name="close" size={12} />} onClick={() => setReplyFocus({ project: selectedId, key: null })} />
          </div>
          {!text && <div className="project-chat-prompts">
            <button type="button" onClick={() => sendDraft("Show me the source evidence for that answer.")}>Show evidence</button>
            <button type="button" onClick={() => sendDraft("Give me a one-sentence version I can use in the meeting.")}>Summarize for the meeting</button>
          </div>}
        </div>}
        <div className="project-chat-input">
          <textarea ref={composer} aria-label="Project question" value={text} disabled={!selected} maxLength={4000} rows={2}
            placeholder={selected ? reply ? "Ask a follow-up…" : "Ask about this project…" : "Choose a project to ask a question"}
            onChange={event => {
              if (!text) setReplyFocus({ project: selectedId, key: reply?.key ?? null });
              setDraft({ project: selectedId, text: event.target.value });
            }}
            onKeyDown={event => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                event.preventDefault(); event.stopPropagation(); sendDraft();
              }
            }} />
          <div className="project-chat-compose-bar">
            {selected && supportsProjectAIOptions(selected) && <ProjectAIModelPicker compact provider={selected.agent}
              value={preferences.options ?? projectAIOptions(selected)} onChange={options => store.setPreferences({ options })} />}
            {selected && preferences.options && <IconButton label="Use project defaults" size="sm" icon={<Icon name="restore" size={13} />} onClick={() => store.setPreferences({ options: null })} />}
            <button type="submit" aria-label="Ask work laptop" title="Send question (Enter)" className="project-chat-send" disabled={!selected || !text.trim()}><Icon name="arrow" size={16} /></button>
          </div>
        </div>
      </form>}
      {manageConnections && removeTarget && <ConfirmDialog open onOpenChange={open => { if (!open) setRemoveTarget(null); }}
        title={`Remove ${removeTarget.label} from this account?`} confirmLabel="Remove work laptop" onConfirm={() => revoke(removeTarget)}>
        The laptop will lose access to questions for {removeTarget.project_label}. This removes its queued questions and answers.
      </ConfirmDialog>}
    </section>
  );
}