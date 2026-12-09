import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { atBottom } from "./follow";
import { listen } from "@tauri-apps/api/event";
import { accessRejected, api, inTauri } from "./api";
import { useProjectChatStorage, type ChatDestination } from "./ProjectChatStorage";
import { createProjectChatWriter } from "./localProjectChat";
import { ProjectChatComposer, entryQuestion, evidenceQuestion, summaryQuestion } from "./ProjectChatComposer";
import { ProjectChatUsage, reportedLimits } from "./ProjectChatUsage";
import { ProjectChatRecovery, chatFailure } from "./ProjectChatFailure";
import { ProjectChatDelivery, ProjectChatTurn } from "./ProjectChatTurn";
import { ProjectChatApproval } from "./ProjectChatApproval";
import { createProjectChat, pendingTurn, projectChatRoute, type ChatTurn } from "./projectChatSession";
import { followupContext } from "./projectChatContext";
import { Button, ConfirmDialog, IconButton } from "./ui";
import { Icon } from "./ui/Icon";
import {
  getLocalWorkProject, lastConnectorCheckIn, listWorkConnectors, projectAIAgentLabel, projectAIOptions, removeWorkConnector, supportsProjectAIOptions, supportsProjectAIFollowups,
  type WorkConnector, type WorkQuestionOptions,
} from "./workConnector";
import "./workConnector.css";

const localSetupOption = "setup:local-project";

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
  accountLabel?: string | null;
  onScopeMismatch?: () => void;
  pairedConnectorId?: string | null;
  profile?: string | null;
  manageConnections?: boolean;
  sessionId?: string;
  standaloneId?: string;
  requestedQuestion?: WorkQuestionRequest | null;
  onApprovalPending?: () => void;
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

function projectTurns(turns: ChatTurn[], id: string, local: boolean) {
  return turns.filter(turn => turn.connector.id === id && !!turn.connector.local === local);
}

function latestInThread(turns: ChatTurn[], threadId?: string) {
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i].threadId === threadId) return turns[i];
  }
}

function completedParent(turns: ChatTurn[], focus: ChatTurn | undefined, destination: ChatDestination) {
  if (!focus || (destination === "server" && focus.destination !== "server")) return null;
  // A pending or failed follow-up can still share its completed parent. A new
  // root has no parent, so this never crosses an explicit new conversation.
  const parent = focus.response?.status === "completed" ? focus : turns.find(turn => turn.jobId === focus.options?.parent_id);
  return parent?.response?.status === "completed" && !parent.error && parent.response.answer?.trim()
    && (destination !== "server" || parent.destination === "server") ? parent : null;
}

function WorkConnectorQuestions({ candidates, accountScope, accountLabel, onScopeMismatch, pairedConnectorId, profile = null, manageConnections = false, sessionId, standaloneId, requestedQuestion, onApprovalPending }: WorkConnectorAskProps) {
  const storage = useProjectChatStorage(accountScope ? { accountScope, profile } : undefined);
  const [saveFailed, setSaveFailed] = useState<ChatDestination | null>(null);
  const [history] = useState(() => inTauri && accountScope
    ? createProjectChatWriter({ accountScope, profile }, sessionId, setSaveFailed, standaloneId) : undefined);
  const [store] = useState(() => createProjectChat(accountScope, sessionId, profile, history?.record));
  useEffect(() => history?.connect(), [history]);
  const { turns, preferences, threads } = useSyncExternalStore(store.subscribe, store.getSnapshot);
  useEffect(store.connect, [store]);
  const { project: selectedId, automatic } = preferences;
  const [remoteProjects, setRemoteProjects] = useState<WorkConnector[]>([]);
  const [connectedHere, setConnectedHere] = useState<WorkConnector | null>(null);
  const [readingLocal, setReadingLocal] = useState(Boolean(accountScope));
  const [localReadFailed, setLocalReadFailed] = useState(false);
  const [confirmedRemote, setConfirmedRemote] = useState<string | null>(null);
  const [setupError, setSetupError] = useState("");
  const localId = connectedHere?.id;
  const connectors = useMemo(() => connectedHere
    ? [connectedHere, ...remoteProjects.filter(item => item.id !== connectedHere.id)] : remoteProjects, [connectedHere, remoteProjects]);
  const appliedPair = useRef<string | null>(null);
  const [announcedId, setAnnouncedId] = useState<string | null>(null);
  const [listError, setListError] = useState("");
  const [readingRemote, setReadingRemote] = useState(true);
  const loading = !connectedHere && (readingLocal || readingRemote);
  const [refresh, setRefresh] = useState(0);
  const [notice, setNotice] = useState("");
  const [usageOpen, setUsageOpen] = useState(false);
  const [removeTarget, setRemoveTarget] = useState<WorkConnector | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [replyFocus, setReplyFocus] = useState<{ route: string; threadId?: string; key: string | null } | null>(null);
  const removed = useRef(new Set<string>());
  const seenCandidates = useRef(new Set<string>());
  const handledRequest = useRef<string | undefined>(undefined);
  const composer = useRef<HTMLTextAreaElement>(null);
  const feed = useRef<HTMLDivElement>(null);
  const followsLatest = useRef(true);
  const [requestedScroll, setRequestedScroll] = useState<string | null>(null);
  const [awayFromLatest, setAwayFromLatest] = useState(false);

  useEffect(() => {
    if (!accountScope) return;
    let active = true;
    const changed = listen<{ accountScope: string; connectorId: string | null }>("work-connector-paired", ({ payload }) => {
      if (!active || payload?.accountScope !== accountScope) return;
      setReadingLocal(true);
      setConnectedHere(null);
      setConfirmedRemote(null);
      setAnnouncedId(payload.connectorId);
      setRefresh(n => n + 1);
    });
    const reload = () => setRefresh(n => n + 1);
    window.addEventListener("online", reload);
    window.addEventListener("focus", reload);
    return () => {
      active = false;
      window.removeEventListener("online", reload);
      window.removeEventListener("focus", reload);
      void changed.then(stop => stop(), () => {});
    };
  }, [accountScope]);

  useEffect(() => {
    if (!accountScope) return;
    let active = true;
    void getLocalWorkProject(accountScope).then(project => {
      if (active) { setConnectedHere(project?.local === true ? project : null); setLocalReadFailed(false); }
    }, () => {
      if (active) { setConnectedHere(null); setLocalReadFailed(true); }
    }).finally(() => { if (active) setReadingLocal(false); });
    return () => { active = false; };
  }, [accountScope, refresh, pairedConnectorId]);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function update(passive = false) {
      let delay = 15000;
      try {
        const response = await listWorkConnectors(accountScope, passive);
        if (!active) return;
        const available = response.filter(item => !removed.current.has(item.id)).map(item => ({ ...item, local: false }));
        setRemoteProjects(available);
        setListError("");
        const current = store.getSnapshot().preferences.project;
        if (available.some(c => c.id === current && !c.online)) delay = 4000;
      } catch (cause) {
        if (!active) return;
        setListError(cause instanceof Error ? cause.message : String(cause));
        if (accessRejected(cause) || /(?:workspace|account|login|sign-in) changed/i.test(String(cause))) {
          setRemoteProjects([]);
          onScopeMismatch?.();
        }
      } finally {
        if (active) {
          setReadingRemote(false);
          timer = setTimeout(() => void update(true), delay);
        }
      }
    }
    void update();
    return () => { active = false; clearTimeout(timer); };
  }, [accountScope, refresh, store, onScopeMismatch, pairedConnectorId]);

  const freshPair = announcedId ?? pairedConnectorId;
  const missingLocal = !!selectedId && preferences.projectLocal === true && connectedHere?.id !== selectedId;
  const remoteReady = !readingLocal && (!localReadFailed || confirmedRemote === selectedId);
  const selected = !missingLocal && (remoteReady || connectedHere?.id === selectedId) ? connectors.find(item => item.id === selectedId) : undefined;
  useEffect(() => {
    if (selected?.local && !preferences.projectLocal) store.setPreferences({ projectLocal: true });
    else if (selectedId && !selected && !missingLocal && !localReadFailed && !readingRemote && !readingLocal && !listError) {
      store.setPreferences({ project: "", projectLocal: false, automatic: false, options: null });
    }
  }, [selectedId, selected, preferences.projectLocal, missingLocal, localReadFailed, readingRemote, readingLocal, listError, store]);
  useEffect(() => {
    if (!connectedHere || appliedPair.current === connectedHere.id) return;
    const explicitPair = connectedHere.id === freshPair;
    const onlyOnline = connectedHere.online && connectors.every(item => item.id === connectedHere.id || !item.online);
    if ((!selectedId && (manageConnections || explicitPair || onlyOnline)) || (manageConnections && explicitPair)) {
      appliedPair.current = connectedHere.id;
      store.setPreferences({ project: connectedHere.id, projectLocal: true, automatic: false, options: null });
    }
  }, [connectedHere, connectors, freshPair, manageConnections, selectedId, store]);
  const choiceText = (item: WorkConnector) => [item.label, item.project_label, projectAIAgentLabel(item)].join(" · ");
  const labels = new Map<string, number>();
  for (const item of connectors) {
    const label = choiceText(item).toLocaleLowerCase();
    labels.set(label, (labels.get(label) ?? 0) + 1);
  }
  const localRoute = missingLocal || !!selected?.local;
  const visibleTurns = projectTurns(turns, selectedId, localRoute);
  const draftKey = projectChatRoute(selectedId, localRoute);
  const threadId = threads[draftKey]?.id;
  const latest = latestInThread(visibleTurns, threadId);
  const failure = latest && chatFailure(latest);
  const focused = replyFocus?.route === draftKey && replyFocus.threadId === threadId ? visibleTurns.find(t => t.key === replyFocus.key) : latest;
  const reply = selected && supportsProjectAIFollowups(selected) ? completedParent(visibleTurns, focused, storage.destination) : null;
  const text = drafts[draftKey] ?? "";
  const settings = selected ? preferences.options ?? projectAIOptions(selected) : null;
  // Context belongs to a particular request. Changing the selected model must
  // not present another model's context window as the current one.
  const candidate = focused ?? latest;
  const requestedModel = candidate?.options?.model === undefined ? candidate?.connector.model : candidate.options.model;
  const usageTurn = candidate && selected && candidate.connector.agent === selected.agent
    && (requestedModel ?? null) === settings?.model ? candidate : undefined;
  const limits = reportedLimits(selected, visibleTurns);
  function editDraft(value: string) {
    if (!text && value && focused) setReplyFocus({ route: draftKey, threadId, key: focused.key });
    setDrafts(prev => ({ ...prev, [draftKey]: value }));
  }

  function reviseQuestion(turn: ChatTurn) {
    if (!text.trim()) {
      setDrafts(prev => ({ ...prev, [draftKey]: turn.question }));
      setReplyFocus({ route: draftKey, threadId, key: null });
    }
    composer.current?.focus();
  }

  function openLocalSetup() {
    setSetupError("");
    void api.openMainSettings("local-project").catch(error => setSetupError(String(error)));
  }

  function pickProject(id: string) {
    setSetupError("");
    for (const q of candidates ?? []) seenCandidates.current.add(q.id);
    setConfirmedRemote(localReadFailed && !readingLocal && id !== localId ? id : null);
    store.setPreferences({ project: id, projectLocal: connectors.some(item => item.id === id && !!item.local), options: null, automatic: false });
    if (connectors.some(item => item.id === id && !item.online)) setRefresh(n => n + 1);
    setNotice("");
    setReplyFocus(null);
    followsLatest.current = true;
    setAwayFromLatest(false);
  }

  const submit = useCallback((target: WorkConnector, raw: string, source: ChatTurn["source"], questionId?: string, replyTo?: ChatTurn | null) => {
    const question = raw.trim();
    if (!question) return;
    if (Array.from(question).length > 4000) {
      setNotice("The question is longer than 4,000 characters. Shorten it before sending.");
      return;
    }
    setNotice("");
    const snapshot = store.getSnapshot();
    const pref = snapshot.preferences;
    let options: WorkQuestionOptions | undefined;
    if (supportsProjectAIOptions(target) && target.id === pref.project && pref.options) options = { ...pref.options };
    if (supportsProjectAIFollowups(target) && replyTo !== null) {
      const project = projectTurns(snapshot.turns, target.id, !!target.local);
      const activeId = snapshot.threads[projectChatRoute(target.id, !!target.local)]?.id;
      const focus = replyTo ? project.find(turn => turn.key === replyTo.key) : latestInThread(project, activeId);
      const parent = completedParent(project, focus, storage.destination);
      if (parent) options = { ...options, ...followupContext(parent, storage.destination, project) };
    }
    return store.add({ jobId: questionId ?? crypto.randomUUID(), connector: target, source, question, options, destination: storage.destination });
  }, [store, storage.destination]);

  useEffect(() => {
    if (automatic && selectedId && !selected && readingLocal) return;
    for (const item of candidates ?? []) {
      if (seenCandidates.current.has(item.id)) continue;
      seenCandidates.current.add(item.id);
      if (automatic && preferences.automaticOwner === store.peer && selected) submit(selected, item.question, "meeting", item.id);
    }
  }, [automatic, preferences.automaticOwner, store, candidates, selectedId, selected, readingLocal, submit]);

  useEffect(() => {
    if (!requestedQuestion || handledRequest.current === requestedQuestion.requestKey || loading || (!selected && (selectedId || localReadFailed))) return;
    // A deliberate click with one paired project is unambiguous. With multiple
    // targets we keep the clicked question until the person selects one.
    const target = selected ?? (connectors.length === 1 ? connectors[0] : undefined);
    if (!target) return;
    handledRequest.current = requestedQuestion.requestKey;
    if (!selected) store.setPreferences({ project: target.id, projectLocal: !!target.local, options: null, automatic: false });
    const before = store.getSnapshot();
    const key = submit(target, requestedQuestion.question, "meeting", requestedQuestion.id);
    if (!key) return;
    const route = projectChatRoute(target.id, !!target.local);
    const previous = before.turns.find(turn => turn.key === key);
    const activeId = before.threads[route]?.id;
    if (!drafts[route] && (!previous || previous.threadId === activeId)) {
      setReplyFocus(previous ? { route, threadId: activeId, key } : null);
    }
    setRequestedScroll(key);
  }, [requestedQuestion, selectedId, selected, connectors, loading, localReadFailed, drafts, store, submit]);

  useLayoutEffect(() => {
    const list = feed.current;
    if (!list) return;
    const key = requestedScroll;
    if (key) {
      const item = Array.from(list.querySelectorAll<HTMLElement>("[data-project-turn]")).find(el => el.dataset.projectTurn === key);
      if (!item) return;
      setRequestedScroll(null);
      list.scrollTop += item.getBoundingClientRect().top - list.getBoundingClientRect().top;
      followsLatest.current = atBottom(list);
      setAwayFromLatest(!followsLatest.current);
    } else if (followsLatest.current) list.scrollTop = list.scrollHeight;
  }, [turns, selectedId, requestedScroll]);

  function sendDraft(question = text, parent = reply, keepDraft = false) {
    if (!selected) return;
    const key = submit(selected, question, "user", undefined, parent);
    if (!key) return;
    if (!keepDraft) {
      setDrafts(prev => ({ ...prev, [draftKey]: "" }));
      setReplyFocus(null);
    }
    followsLatest.current = true;
    setAwayFromLatest(false);
    composer.current?.focus();
  }

  async function revoke(target: WorkConnector) {
    await removeWorkConnector(target.id, accountScope);
    removed.current.add(target.id);
    setRemoteProjects(current => current.filter(item => item.id !== target.id));
    if (store.getSnapshot().preferences.project === target.id) pickProject("");
    setRemoveTarget(null);
    setRefresh(n => n + 1);
  }

  const waitingForTarget = requestedQuestion && !selected && handledRequest.current !== requestedQuestion.requestKey;
  const suggestedQuestions = [...(candidates ?? [])].slice(-2).reverse();
  const allowLocalSetup = !manageConnections && !!accountScope && !readingLocal && !connectedHere;
  return (
    <section className="work-connector-ask project-chat" aria-label="Project AI conversation">
      {turns.filter(turn => turn.owner === store.peer && pendingTurn(turn)).map(turn =>
        <ProjectChatDelivery key={turn.key + "/" + turn.jobId + "/" + turn.attempt} turn={turn} store={store} accountScope={accountScope} />)}
      <div className="project-chat-connections">
        <div className="project-chat-connection-row">
          <Icon name="monitor" size={16} />
          {connectors.length > 0 ? <select className="project-chat-select" aria-label="Work laptop and project" value={selected ? selectedId : ""}
            onChange={event => {
              if (event.target.value === localSetupOption) openLocalSetup();
              else pickProject(event.target.value);
            }}>
            <option value="">Select a project</option>
            {connectors.map(item => <option key={item.id} value={item.id}>
              {item.id === localId ? ["This computer", item.project_label, projectAIAgentLabel(item)].join(" · ") : choiceText(item)}{(labels.get(choiceText(item).toLocaleLowerCase()) ?? 0) > 1 ? " · " + item.id.slice(-8) : ""}{item.local ? "" : listError ? " (status unknown)" : item.online ? "" : " (offline)"}
            </option>)}
            {selected && allowLocalSetup && <optgroup label="This computer">
              <option value={localSetupOption}>Set up a project on this computer…</option>
            </optgroup>}
          </select> : <strong>{loading ? "Finding projects…" : "Projects"}</strong>}
          <IconButton size="sm" label="Refresh work laptops" icon={<Icon name="refresh" size={14} />} onClick={() => setRefresh(n => n + 1)} />
        </div>
        {accountLabel && <p className="project-chat-hint">Projects for {accountLabel}</p>}
        {listError && <p role={connectedHere ? "status" : "alert"} className={connectedHere ? "project-chat-hint" : "project-chat-error"}>
          {connectedHere ? "Couldn’t refresh other computers." : listError}</p>}
        {localReadFailed && <p className="project-chat-hint" role="status">Couldn’t check this computer’s project access. Refresh projects or select a shared project to use it.</p>}
        {missingLocal && !localReadFailed && !readingLocal && <p className="project-chat-hint" role="status">Your local project is unavailable. Choose its folder again or select a shared connection.</p>}
        {selected && <p className="project-chat-hint project-chat-route">
          {selected.local ? "Questions run on this computer." : `Questions go to ${projectAIAgentLabel(selected)} on ${selected.label}.`}
        </p>}
        {!selected && allowLocalSetup && <div>
          <Button size="sm" onClick={openLocalSetup}>Choose a project on this computer</Button>
        </div>}
        {setupError && <p role="alert" className="project-chat-error">{setupError}</p>}
        <p className="project-chat-hint">New questions · {storage.destination === "server" ? "Server History and knowledge" : "Device History"}</p>
        {storage.error && <p role="status" className="project-chat-hint">{storage.error} <button className="project-chat-text-btn" onClick={storage.reload}>Refresh</button></p>}
        {saveFailed && <div role="status" className="project-chat-hint">Couldn’t save this chat to {saveFailed === "server" ? "server" : "device"} History.{" "}
          <button type="button" className="project-chat-text-btn" onClick={history?.retry}>Retry saving</button></div>}
        {!listError && selected && !selected.local && !selected.online && <p className="project-chat-hint" role="status">
          The relay hasn’t heard from this laptop. Open CoRuby on it and check Settings → Work laptop under the same account.
          {" "}{lastConnectorCheckIn(selected)} Questions can wait up to five minutes.
        </p>}
        {selectedId && connectedHere && selectedId !== connectedHere.id && (missingLocal || freshPair === connectedHere.id || !selected?.online) &&
          <Button size="sm" onClick={() => pickProject(connectedHere.id)}>Use this computer · {connectedHere.project_label}</Button>}
        {manageConnections && selected && !selected.local && <Button size="sm" variant="danger-ghost" onClick={() => setRemoveTarget(selected)}>Remove from account…</Button>}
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
          <h3>{waitingForTarget ? "Choose a project for this question" : selected ? "Ask about " + selected.project_label : "Choose a project"}</h3>
          {waitingForTarget && <blockquote>{requestedQuestion.question}</blockquote>}
          {!selected && <p>{connectors.length ? "Select the work laptop and project above." : "Choose a local folder, or share one from another computer signed in to this account."}</p>}
          {selected && (suggestedQuestions.length > 0
            ? <div className="project-chat-prompts">{suggestedQuestions.map(q =>
              <button key={q.id} type="button" onClick={() => submit(selected, q.question, "meeting", q.id)}><Icon name="mic" size={13} />{q.question}</button>)}</div>
            : <button type="button" className="project-chat-starter" onClick={() => sendDraft(entryQuestion, null)}>
              Find the project entry point <Icon name="arrow" size={13} /></button>)}
        </div>}
        {visibleTurns.map(turn => <ProjectChatTurn key={turn.key} turn={turn} activeReply={reply?.key === turn.key}
          hasDraft={Boolean(text.trim()) && text !== turn.question} hasRecovery={turn.key === latest?.key} onRefresh={() => setRefresh(n => n + 1)} onEdit={() => reviseQuestion(turn)} limits={limits.windows} onEvidence={() => sendDraft(evidenceQuestion, turn, Boolean(text))} onSummary={() => sendDraft(summaryQuestion, turn, Boolean(text))}
          onRetry={() => store.retry(turn)} onReply={() => { setReplyFocus({ route: draftKey, threadId, key: turn.key }); composer.current?.focus(); }} />)}
      </div>
      {awayFromLatest && visibleTurns.length > 0 && <button type="button" className="project-chat-latest" onClick={() => {
        if (feed.current) feed.current.scrollTop = feed.current.scrollHeight;
        followsLatest.current = true; setAwayFromLatest(false);
      }}>Jump to latest <Icon name="chevronDown" size={13} /></button>}
      {accountScope && turns.map(turn => pendingTurn(turn) && turn.response?.pending_approval &&
        <ProjectChatApproval key={turn.jobId + "/" + turn.response.pending_approval.approval_id}
          turn={turn} read={turn.response.pending_approval} store={store} accountScope={accountScope}
          meeting={Boolean(sessionId)} onAttention={onApprovalPending} />)}
      {connectors.length > 0 && <ProjectChatComposer key={selectedId} connector={selected} options={preferences.options}
        onOptionsChange={options => store.setPreferences({ options })} editor={composer} text={text} onTextChange={editDraft}
        replyTo={reply?.question} onNewQuestion={() => { store.startNewThread(draftKey); setReplyFocus(null); }}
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
