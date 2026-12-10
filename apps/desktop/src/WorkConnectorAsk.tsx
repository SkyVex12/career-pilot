import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { atBottom } from "./follow";
import { listen } from "@tauri-apps/api/event";
import { accessRejected, api, inTauri } from "./api";
import { useProjectChatStorage, type ChatDestination } from "./ProjectChatStorage";
import { createProjectChatWriter } from "./localProjectChat";
import { PaneDivider } from "./PaneDivider";
import { ProjectChatPanelHeader } from "./ProjectChatPanelHeader";
import { ProjectChatComposer, entryQuestion, evidenceQuestion, summaryQuestion } from "./ProjectChatComposer";
import { ProjectChatUsage, reportedLimits } from "./ProjectChatUsage";
import { ProjectChatRecovery, chatFailure } from "./ProjectChatFailure";
import { ProjectChatDelivery, ProjectChatTurn } from "./ProjectChatTurn";
import { ProjectChatApproval } from "./ProjectChatApproval";
import { createProjectChat, pendingTurn, projectChatRoute, type ChatTurn } from "./projectChatSession";
import { followupContext } from "./projectChatContext";
import { meetingDiscussion, type ProjectMeeting } from "./projectMeetingContext";
import { Button, ConfirmDialog, IconButton, Select } from "./ui";
import { Icon } from "./ui/Icon";
import {
  getLocalWorkProjects, lastConnectorCheckIn, listWorkConnectors, projectAIAgentLabel, projectAIOptions, removeWorkConnector, supportsProjectAIOptions, supportsProjectAIFollowups,
  type WorkConnector, type WorkQuestionOptions,
} from "./workConnector";
import "./workConnector.css";

const localSetupOption = "setup:local-project";

function chatRoute(project?: WorkConnector, preferred?: string) {
  if (!project) return;
  const { agents, default_agent_id, ...connector } = project;
  if (!agents) return { connector: project, agentId: undefined };
  const agent = preferred ? agents.find(item => item.id === preferred)
    : agents.find(item => item.id === default_agent_id) ?? agents[0];
  if (!agent) return;
  const inheritsDefaults = agent.id === agent.provider && agent.provider === project.agent;
  return {
    agentId: agent.id,
    connector: {
      ...connector, agent: agent.provider, agent_label: agent.name,
      supports_model_settings: agent.provider !== "acp",
      model: inheritsDefaults ? project.model : null, effort: inheritsDefaults ? project.effort : null,
      rate_limits: null, rate_limits_observed_at: null,
    },
  };
}

export interface WorkQuestionCandidate {
  id: string;
  question: string;
  requiresProjectContext?: boolean;
}
export interface WorkQuestionRequest extends WorkQuestionCandidate {
  requestKey: string;
}
export interface MeetingAutoSendControl {
  sessionId: string;
  checked: boolean;
  canChange: boolean;
  projectLabel?: string;
  setEnabled: (enabled: boolean) => void;
}
interface WorkConnectorAskProps {
  overlay?: boolean;
  onOverlayClose?: () => void;
  candidates?: readonly WorkQuestionCandidate[];
  accountScope?: string;
  accountLabel?: string | null;
  onScopeMismatch?: () => void;
  pairedConnectorId?: string | null;
  profile?: string | null;
  manageConnections?: boolean;
  sessionId?: string;
  meeting?: ProjectMeeting;
  standaloneId?: string;
  requestedQuestion?: WorkQuestionRequest | null;
  onApprovalPending?: () => void;
  onMeetingAutoSendChange?: (control: MeetingAutoSendControl | null) => void;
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

function replyParent(turns: ChatTurn[], focus: ChatTurn | undefined, destination: ChatDestination, waitForAnswer: boolean) {
  if (!focus || (destination === "server" && focus.destination !== "server")) return null;
  if (waitForAnswer && pendingTurn(focus)) return focus;
  // A pending or failed follow-up can still share its completed parent. A new
  // root has no parent, so this never crosses an explicit new conversation.
  const parent = focus.response?.status === "completed" ? focus : turns.find(turn => turn.jobId === focus.options?.parent_id);
  return parent?.response?.status === "completed" && !parent.error && parent.response.answer?.trim()
    && (destination !== "server" || parent.destination === "server") ? parent : null;
}

function WorkConnectorQuestions({ overlay = false, onOverlayClose, candidates, accountScope, accountLabel, onScopeMismatch, pairedConnectorId, profile = null, manageConnections = false, sessionId, meeting, standaloneId, requestedQuestion, onApprovalPending, onMeetingAutoSendChange }: WorkConnectorAskProps) {
  const storage = useProjectChatStorage(accountScope ? { accountScope, profile } : undefined);
  const [saveFailed, setSaveFailed] = useState<ChatDestination | null>(null);
  const [history] = useState(() => inTauri && accountScope
    ? createProjectChatWriter({ accountScope, profile }, sessionId, setSaveFailed, standaloneId) : undefined);
  const [store] = useState(() => createProjectChat(accountScope, sessionId, profile, history?.record));
  useEffect(() => history?.connect(), [history]);
  const { turns, preferences, threads } = useSyncExternalStore(store.subscribe, store.getSnapshot);
  useEffect(store.connect, [store]);
  useEffect(() => {
    for (const turn of turns) if (turn.waitingForTurn) store.prepareFollowup(turn);
  }, [store, turns]);
  const { project: selectedId, automatic } = preferences;
  const [remoteProjects, setRemoteProjects] = useState<WorkConnector[]>([]);
  const [localProjects, setLocalProjects] = useState<WorkConnector[]>([]);
  const [readingLocal, setReadingLocal] = useState(Boolean(accountScope));
  const [localReadFailed, setLocalReadFailed] = useState(false);
  const [confirmedRemote, setConfirmedRemote] = useState<string | null>(null);
  const [setupError, setSetupError] = useState("");
  const connectors = useMemo(() => {
    const byId = new Map<string, WorkConnector>();
    for (const project of [...localProjects, ...remoteProjects]) {
      if (!byId.has(project.id)) byId.set(project.id, project);
    }
    return Array.from(byId.values());
  }, [localProjects, remoteProjects]);
  const appliedPair = useRef<string | null>(null);
  const [announcedId, setAnnouncedId] = useState<string | null>(null);
  const [listError, setListError] = useState("");
  const [readingRemote, setReadingRemote] = useState(true);
  const loading = !localProjects.length && (readingLocal || readingRemote);
  const [refresh, setRefresh] = useState(0);
  const [notice, setNotice] = useState("");
  const [usageOpen, setUsageOpen] = useState(false);
  const [removeTarget, setRemoveTarget] = useState<WorkConnector | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [replyFocus, setReplyFocus] = useState<{ route: string; threadId?: string; key: string | null } | null>(null);
  const removed = useRef(new Set<string>());
  const seenCandidates = useRef(new Set<string>());
  const currentCandidates = useRef(candidates);
  useLayoutEffect(() => { currentCandidates.current = candidates; }, [candidates]);
  const currentMeeting = useRef(meeting);
  useLayoutEffect(() => { currentMeeting.current = meeting; }, [meeting]);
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
      setLocalProjects([]);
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
    void getLocalWorkProjects(accountScope).then(projects => {
      if (active) { setLocalProjects(projects); setLocalReadFailed(false); }
    }, () => {
      if (active) { setLocalProjects([]); setLocalReadFailed(true); }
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
  const pairedHere = localProjects.find(project => project.id === freshPair);
  const suggestedLocal = pairedHere ?? (localProjects.length === 1 ? localProjects[0] : undefined);
  const selectedLocal = localProjects.find(project => project.id === selectedId);
  const missingLocal = !!selectedId && preferences.projectLocal === true && !selectedLocal;
  const remoteReady = !readingLocal && (!localReadFailed || confirmedRemote === selectedId);
  const selected = selectedLocal ?? (!missingLocal && remoteReady ? connectors.find(item => item.id === selectedId) : undefined);
  const route = chatRoute(selected, preferences.agents?.[selectedId]);
  const chatProject = route?.connector;
  const targetId = chatProject?.id;
  const projectLabel = chatProject?.project_label || chatProject?.label;
  const setAutomaticQuestions = useCallback((enabled: boolean) => {
    if (enabled && (!targetId || store.getSnapshot().preferences.project !== targetId)) return;
    for (const question of currentCandidates.current ?? []) seenCandidates.current.add(question.id);
    store.setPreferences({ automatic: enabled });
  }, [store, targetId]);
  useLayoutEffect(() => {
    if (!sessionId || !onMeetingAutoSendChange) return;
    onMeetingAutoSendChange({ sessionId, checked: automatic, canChange: automatic || !!targetId, projectLabel, setEnabled: setAutomaticQuestions });
    return () => onMeetingAutoSendChange(null);
  }, [sessionId, automatic, targetId, projectLabel, setAutomaticQuestions, onMeetingAutoSendChange]);
  const agentNames = new Map<string, number>();
  for (const agent of selected?.agents ?? []) {
    agentNames.set(agent.name, (agentNames.get(agent.name) ?? 0) + 1);
  }
  useEffect(() => {
    if (selected?.local && !preferences.projectLocal) store.setPreferences({ projectLocal: true });
    else if (selectedId && !selected && !missingLocal && !localReadFailed && !readingRemote && !readingLocal && !listError) {
      store.setPreferences({ project: "", projectLocal: false, automatic: false, options: null });
    }
  }, [selectedId, selected, preferences.projectLocal, missingLocal, localReadFailed, readingRemote, readingLocal, listError, store]);
  useEffect(() => {
    if (!suggestedLocal || appliedPair.current === suggestedLocal.id) return;
    const explicitPair = suggestedLocal.id === freshPair;
    const onlyOnline = suggestedLocal.online && connectors.every(item => item.id === suggestedLocal.id || !item.online);
    if ((!selectedId && (manageConnections || explicitPair || onlyOnline)) || (manageConnections && explicitPair)) {
      appliedPair.current = suggestedLocal.id;
      store.setPreferences({ project: suggestedLocal.id, projectLocal: true, automatic: false, options: null });
    }
  }, [suggestedLocal, connectors, freshPair, manageConnections, selectedId, store]);
  const hosts = new Map<string, WorkConnector[]>();
  const labels = new Map<string, number>();
  const hostLabels = new Map<string, number>();
  const hostName = (item: WorkConnector) => item.local ? "This computer" : item.label === "This computer" ? "This computer (shared)" : item.label;
  const choiceText = (item: WorkConnector) => item.agents ? item.project_label : [item.project_label, projectAIAgentLabel(item)].join(" · ");
  for (const item of connectors) {
    if (!item.local) {
      const host = hosts.get(item.label);
      if (host) host.push(item);
      else hosts.set(item.label, [item]);
    }
    const label = choiceText(item).toLocaleLowerCase();
    labels.set(label, (labels.get(label) ?? 0) + 1);
    const onHost = JSON.stringify([hostName(item), label]);
    hostLabels.set(onHost, (hostLabels.get(onHost) ?? 0) + 1);
  }
  const localRoute = missingLocal || !!selected?.local;
  const visibleTurns = projectTurns(turns, selectedId, localRoute);
  const draftKey = projectChatRoute(selectedId, localRoute);
  const threadId = threads[draftKey]?.id;
  const latest = latestInThread(visibleTurns, threadId);
  const failure = latest && chatFailure(latest);
  const focused = replyFocus?.route === draftKey && replyFocus.threadId === threadId ? visibleTurns.find(t => t.key === replyFocus.key) : latest;
  const reply = chatProject && supportsProjectAIFollowups(chatProject)
    ? replyParent(visibleTurns, focused, storage.destination, true) : null;
  const text = drafts[draftKey] ?? "";
  const settings = chatProject ? preferences.options ?? projectAIOptions(chatProject) : null;
  // Context belongs to a particular request. Changing the selected model must
  // not present another model's context window as the current one.
  const candidate = focused ?? latest;
  const requestedModel = candidate?.options?.model === undefined ? candidate?.connector.model : candidate.options.model;
  const usageTurn = candidate && chatProject && candidate.connector.agent === chatProject.agent
    && candidate.options?.agent_id === route?.agentId
    && (requestedModel ?? null) === settings?.model ? candidate : undefined;
  const limits = reportedLimits(chatProject, visibleTurns.filter(turn => turn.options?.agent_id === route?.agentId));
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
    setConfirmedRemote(localReadFailed && !readingLocal ? id : null);
    store.setPreferences({ project: id, projectLocal: connectors.some(item => item.id === id && !!item.local), options: null, automatic: false });
    if (connectors.some(item => item.id === id && !item.online)) setRefresh(n => n + 1);
    setNotice("");
    setReplyFocus(null);
    followsLatest.current = true;
    setAwayFromLatest(false);
  }

  const submit = useCallback((project: WorkConnector, raw: string, source: ChatTurn["source"], questionId?: string, replyTo?: ChatTurn | null) => {
    const question = raw.trim();
    if (!question) return;
    if (Array.from(question).length > 4000) {
      setNotice("The question is longer than 4,000 characters. Shorten it before sending.");
      return;
    }
    setNotice("");
    const snapshot = store.getSnapshot();
    const pref = snapshot.preferences;
    const route = chatRoute(project, pref.agents?.[project.id]);
    if (!route) return;
    const target = route.connector;
    let options: WorkQuestionOptions = {
      answer_mode: sessionId ? (source === "user" ? "meeting_typed" : "meeting") : "standalone",
    };
    const live = currentMeeting.current;
    if (sessionId && live?.sessionId === sessionId) {
      try {
        const context = meetingDiscussion(live, questionId);
        if (context) options.meeting_context = context;
      } catch (cause) {
        setNotice(cause instanceof Error ? cause.message : String(cause));
        return;
      }
    }
    if (route.agentId) options.agent_id = route.agentId;
    if (route.agentId && !pref.agents?.[project.id]) {
      store.setPreferences({ agents: { ...pref.agents, [project.id]: route.agentId } });
    }
    if (supportsProjectAIOptions(target) && target.id === pref.project && pref.options) options = { ...options, ...pref.options };
    let waitingForTurn: string | undefined;
    if (supportsProjectAIFollowups(target) && replyTo !== null) {
      const recent = projectTurns(snapshot.turns, target.id, !!target.local);
      const activeId = snapshot.threads[projectChatRoute(target.id, !!target.local)]?.id;
      const focus = replyTo ? recent.find(turn => turn.key === replyTo.key) : latestInThread(recent, activeId);
      const parent = replyParent(recent, focus, storage.destination, source === "user" && !!replyTo);
      if (parent && pendingTurn(parent)) waitingForTurn = parent.key;
      else if (parent) options = { ...options, ...followupContext(parent, storage.destination, recent) };
    }
    return store.add({ jobId: questionId ?? crypto.randomUUID(), connector: target, source, question, options, destination: storage.destination, waitingForTurn });
  }, [store, storage.destination, sessionId]);

  useEffect(() => {
    for (const item of candidates ?? []) {
      if (seenCandidates.current.has(item.id)) continue;
      if (!automatic) {
        seenCandidates.current.add(item.id);
        continue;
      }
      // Routing, ownership and the project list may arrive in any order.
      // Keep the question eligible until this window can enqueue its stable ID.
      if (item.requiresProjectContext === true && preferences.automaticOwner === store.peer && selected
        && submit(selected, item.question, "meeting", item.id)) seenCandidates.current.add(item.id);
    }
  }, [automatic, preferences.automaticOwner, store, candidates, selected, submit]);

  useEffect(() => {
    if (!requestedQuestion || handledRequest.current === requestedQuestion.requestKey || loading || (!selected && (selectedId || localReadFailed))) return;
    // A deliberate click with one paired project is unambiguous. With multiple
    // targets we keep the clicked question until the person selects one.
    const target = selected ?? (connectors.length === 1 ? connectors[0] : undefined);
    if (!target) return;
    if (!selected) store.setPreferences({ project: target.id, projectLocal: !!target.local, options: null, automatic: false });
    const before = store.getSnapshot();
    const key = submit(target, requestedQuestion.question, "meeting", requestedQuestion.id);
    if (!key) return;
    handledRequest.current = requestedQuestion.requestKey;
    const route = projectChatRoute(target.id, !!target.local);
    const previous = before.turns.find(turn => turn.key === key);
    const activeId = before.threads[route]?.id;
    if (!drafts[route] && (!previous || previous.threadId === activeId)) {
      setReplyFocus(previous ? { route, threadId: activeId, key } : null);
    }
    setRequestedScroll(key);
  }, [requestedQuestion, selectedId, selected, connectors, loading, localReadFailed, route?.agentId, drafts, store, submit]);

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
  const allowLocalSetup = !manageConnections && !!accountScope && !readingLocal;
  function projectOption(item: WorkConnector) {
    const text = choiceText(item);
    const label = text.toLocaleLowerCase();
    const onHost = hostName(item);
    const sameName = (labels.get(label) ?? 0) > 1;
    const sameHost = (hostLabels.get(JSON.stringify([onHost, label])) ?? 0) > 1;
    const status = item.local ? "" : listError ? " (status unknown)" : item.online ? "" : " (offline)";
    return <option key={item.id} value={item.id}>{text}{sameName ? " · " + onHost : ""}{sameHost ? " · " + item.id.slice(-8) : ""}{status}</option>;
  }
  const ProjectSelect = overlay ? Select : "select";
  const projectPicker = connectors.length > 0 ? <ProjectSelect className={overlay ? "project-chat-header-picker" : "project-chat-select"}
      aria-label="Work laptop and project" value={selected ? selectedId : ""}
      {...(overlay && {
        popupClassName: "project-ai-toolbar-menu project-chat-picker-menu",
        popupMinWidth: 220,
        displayValue: selected ? choiceText(selected) : "Select a project",
        renderOption: (value: string, label: string) => {
          const action = value === localSetupOption || !value;
          return <span className={action ? "project-picker-action" : "project-picker-folder"}>
            <Icon name={action ? (value ? "plus" : "close") : "folder"} size={14} /><span>{label}</span>
          </span>;
        },
      })}
      onChange={event => {
        if (event.target.value === localSetupOption) openLocalSetup();
        else pickProject(event.target.value);
      }}>
      {!overlay && <option value="">Select a project</option>}
      {(localProjects.length > 0 || (!overlay && selected && allowLocalSetup)) && <optgroup label="This computer">
        {connectors.filter(item => item.local).map(projectOption)}
        {!overlay && selected && allowLocalSetup && <option value={localSetupOption}>Set up a project on this computer…</option>}
      </optgroup>}
      {Array.from(hosts, ([host, projects]) => <optgroup key={host} label={host === "This computer" ? host + " (shared)" : host}>
        {projects.map(projectOption)}
      </optgroup>)}
      {overlay && selected && allowLocalSetup && <option value={localSetupOption}>Add a local project…</option>}
      {overlay && selected && <option value="">Clear selection</option>}
    </ProjectSelect> : <span className="project-chat-picker-placeholder">{loading ? "Finding projects…" : "No projects"}</span>;
  const agentOptions = selected?.agents?.map(agent => <option key={agent.id} value={agent.id}>
      {agent.name}{(agentNames.get(agent.name) ?? 0) > 1 ? " · " + agent.id.slice(-8) : ""}
    </option>);
  function chooseAgent(agentId: string) {
    if (selected) store.setPreferences({ agents: { ...preferences.agents, [selected.id]: agentId }, options: null });
  }
  const refreshProjects = () => setRefresh(n => n + 1);
  const refreshButton = <IconButton size="sm" label="Refresh work laptops" icon={<Icon name="refresh" size={14} />} onClick={refreshProjects} />;
  const connectionFeedback = <>
    {listError && <p role={localProjects.length ? "status" : "alert"} className={localProjects.length ? "project-chat-hint" : "project-chat-error"}>
      {localProjects.length ? "Couldn’t refresh other computers." : listError}</p>}
    {localReadFailed && <p className="project-chat-hint" role="status">Couldn’t check this computer’s project access. Refresh projects or select a shared project to use it.</p>}
    {missingLocal && !localReadFailed && !readingLocal && <p className="project-chat-hint" role="status">Your local project is unavailable. Choose its folder again or select a shared connection.</p>}
    {selected && !chatProject && <p className="project-chat-hint" role="status">{selected.agents?.length
      ? "Choose an available agent to continue this chat." : "Add an agent on the project computer to ask a question."}</p>}
    {!selected && allowLocalSetup && <div>
      <Button size="sm" onClick={openLocalSetup}>{localProjects.length ? "Add another project on this computer" : "Choose a project on this computer"}</Button>
    </div>}
    {setupError && <p role="alert" className="project-chat-error">{setupError}</p>}
    {storage.error && <p role="status" className="project-chat-hint">{storage.error} <button className="project-chat-text-btn" onClick={storage.reload}>Refresh</button></p>}
    {saveFailed && <div role="status" className="project-chat-hint">Couldn’t save this chat to {saveFailed === "server" ? "server" : "device"} History.{" "}
      <button type="button" className="project-chat-text-btn" onClick={history?.retry}>Retry saving</button></div>}
    {!listError && selected && !selected.local && !selected.online && <p className="project-chat-hint" role="status">
      Open CoRuby on {selected.label} with the same account. In Agents → My agents, check that {selected.project_label} is listed under Projects on this computer.
      {" "}{lastConnectorCheckIn(selected)} Questions can wait up to five minutes.
    </p>}
    {selectedId && suggestedLocal && selectedId !== suggestedLocal.id && (missingLocal || freshPair === suggestedLocal.id || !selected?.online) &&
      <Button size="sm" onClick={() => pickProject(suggestedLocal.id)}>Use this computer · {suggestedLocal.project_label}</Button>}
  </>;
  return (
    <section className="work-connector-ask project-chat" aria-label="Project AI conversation">
      {turns.filter(turn => turn.owner === store.peer && !turn.waitingForTurn && pendingTurn(turn)).map(turn =>
        <ProjectChatDelivery key={turn.key + "/" + turn.jobId + "/" + turn.attempt} turn={turn} store={store} accountScope={accountScope} />)}
      {overlay ? <ProjectChatPanelHeader overlay onClose={onOverlayClose}>
        {projectPicker}
        {selected?.agents?.length ? <label className="project-chat-header-options" title="Project options">
          <Icon name="settings" size={14} />
          <select aria-label="Project options" value={route?.agentId ?? ""} onChange={event => {
            if (event.target.selectedOptions[0]?.dataset.action === "refresh") refreshProjects();
            else chooseAgent(event.target.value);
          }}>
            {!route && <option value="" disabled>Choose an available agent</option>}
            <optgroup label="Chat agent">{agentOptions}</optgroup>
            <option value="action:refresh-projects" data-action="refresh">Refresh projects</option>
          </select>
        </label> : refreshButton}
      </ProjectChatPanelHeader> : <div className="project-chat-connections">
        <div className="project-chat-connection-row">
          <Icon name="monitor" size={16} />
          {projectPicker}
          {refreshButton}
        </div>
        {accountLabel && <p className="project-chat-hint">Projects for {accountLabel}</p>}
        {selected?.agents && <label className="project-chat-agent">Chat agent
          <select className="project-chat-select" aria-label="Chat agent" value={route?.agentId ?? ""} disabled={!selected.agents.length}
            onChange={event => chooseAgent(event.target.value)}>
            {!route && <option value="">{selected.agents.length ? "Choose an available agent" : "No agents available"}</option>}
            {agentOptions}
          </select>
        </label>}
        {chatProject && <p className="project-chat-hint project-chat-route">
          {chatProject.local ? "Questions run on this computer." : `Questions go to ${projectAIAgentLabel(chatProject)} on ${chatProject.label}.`}
        </p>}
        <p className="project-chat-hint">New questions · {storage.destination === "server" ? "Server History and knowledge" : "Device History"}</p>
        {connectionFeedback}
        {manageConnections && selected && !selected.local && <Button size="sm" variant="danger-ghost" onClick={() => setRemoveTarget(selected)}>Remove from account…</Button>}
        {candidates !== undefined && selected && <label className="project-chat-auto">
          <input type="checkbox" checked={automatic} title="Send questions that need project sources, with the discussion so far." onChange={e => setAutomaticQuestions(e.target.checked)} />
          Auto-send project questions
        </label>}
      </div>}
      <div className="project-chat-feed" ref={feed} aria-label="Project conversation" role="region"
        onScroll={e => { followsLatest.current = atBottom(e.currentTarget); setAwayFromLatest(!followsLatest.current); }}>
        {overlay && connectionFeedback}
        {visibleTurns.length === 0 && !loading && <div className="project-chat-empty">
          <span className="project-chat-empty-mark"><Icon name="layers" size={23} /></span>
          <h3>{waitingForTarget ? "Choose a project for this question" : selected ? "Ask about " + selected.project_label : "Choose a project"}</h3>
          {waitingForTarget && <blockquote>{requestedQuestion.question}</blockquote>}
          {!selected && <p>{connectors.length ? "Select the work laptop and project above." : "Choose a local folder, or share one from another computer signed in to this account."}</p>}
          {selected && chatProject && (suggestedQuestions.length > 0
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
      {overlay && <PaneDivider pane="project-input" label="Resize Project AI message input" />}
      {(overlay || connectors.length > 0) && <ProjectChatComposer key={selectedId} disabledHint={selected ? "An available project agent is required" : "Select a project first"} connector={chatProject} options={preferences.options}
        onOptionsChange={options => store.setPreferences({ options, ...(route?.agentId && { agents: { ...preferences.agents, [selectedId]: route.agentId } }) })} editor={composer} text={text} onTextChange={editDraft}
        replyTo={reply?.question} onNewQuestion={() => { store.startNewThread(draftKey); setReplyFocus(null); }}
        onSend={(question, asReply, keepDraft) => sendDraft(question, asReply ? reply : null, keepDraft)} notice={notice}
        recovery={latest && failure && <ProjectChatRecovery turn={latest} failure={failure} limits={limits.windows} hasDraft={Boolean(text.trim()) && text !== latest.question}
          onRefresh={() => setRefresh(n => n + 1)} onRetry={() => store.retry(latest)} onEdit={() => reviseQuestion(latest)} onUsage={() => setUsageOpen(true)} />}
        usage={<ProjectChatUsage connector={chatProject} turn={usageTurn} limits={limits} open={usageOpen} onOpenChange={setUsageOpen} />} />}
      {manageConnections && removeTarget && <ConfirmDialog open onOpenChange={open => { if (!open) setRemoveTarget(null); }}
        title={`Remove ${removeTarget.project_label} from this account?`} confirmLabel="Remove project" onConfirm={() => revoke(removeTarget)}>
        This disconnects {removeTarget.project_label} on {removeTarget.label} and removes this project’s queued questions and answers.
      </ConfirmDialog>}
    </section>
  );
}
