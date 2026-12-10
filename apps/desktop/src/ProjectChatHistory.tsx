import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { listen } from "@tauri-apps/api/event";
import type { WorkspaceRequestScope } from "./api";
import { AgentIcon } from "./AgentIcon";
import { ProjectChatEvidence } from "./ProjectChatEvidence";
import { meetingAnswerParts, ProjectMeetingAnswer } from "./ProjectMeetingAnswer";
import type { ChatDestination } from "./ProjectChatStorage";
import { deleteProjectChat, listProjectChats, readProjectChat, type LocalChatGroup, type SavedProjectTurn } from "./localProjectChat";
import { SessionRecordings } from "./SessionRecordings";
import { Button, ConfirmDialog, EmptyState, Input, SegmentedControl, SkeletonList } from "./ui";
import { Icon } from "./ui/Icon";
import "./projectChatHistory.css";

function useChatRead<T>(load: () => Promise<T>, destination: ChatDestination, sessionId?: string) {
  const [round, setRound] = useState(0);
  const [value, setValue] = useState<T | null>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    let active = true;
    let sequence = 0;
    const read = () => {
      if (!active) return;
      const ticket = ++sequence;
      void load().then(result => {
        if (active && sequence === ticket) { setValue(result); setError(false); }
      }, () => { if (active && sequence === ticket) setError(true); });
    };
    if (destination === "server") {
      read();
      window.addEventListener("focus", read);
      return () => { active = false; window.removeEventListener("focus", read); };
    }
    const subscription = listen<string>("local-project-chat-changed", ({ payload }) => {
      if (active && (!sessionId || payload === sessionId)) read();
    });
    // Subscribe before reading so an intervening save is visible to History.
    void subscription.then(read, read);
    return () => { active = false; void subscription.then(stop => stop(), () => {}); };
  }, [load, round, sessionId, destination]);
  return { value, error, reload: () => setRound(r => r + 1) };
}

function dateLabel(date: Date) {
  return date.toLocaleString(undefined, {
    month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
  });
}

function stamp(ms: number) {
  const date = new Date(ms);
  return <time dateTime={date.toISOString()}>{dateLabel(date)}</time>;
}

const statusLabels: Record<SavedProjectTurn["status"], string> = {
  queued: "Queued", running: "In progress", completed: "Answered", failed: "Failed", expired: "Expired",
};

const choices = [["local", "On this device"], ["server", "Server History"]] as const;

export function SessionProjectChats({ workspaceScope, sessionId }: { workspaceScope: WorkspaceRequestScope; sessionId: string }) {
  const [destination, setDestination] = useState<ChatDestination>("local");
  return <div className="saved-project-chat">
    <SegmentedControl size="sm" label="Chat storage" value={destination} options={choices} onChange={setDestination} />
    <ProjectChatRecording key={JSON.stringify([workspaceScope.accountScope, workspaceScope.profile, sessionId, destination])} workspaceScope={workspaceScope} sessionId={sessionId} destination={destination} standalone={false} />
  </div>;
}

function ProjectChatRecording({ workspaceScope, sessionId, destination, standalone, onDeleted }: {
  workspaceScope: WorkspaceRequestScope; sessionId: string; destination: ChatDestination; standalone: boolean; onDeleted?: () => void;
}) {
  const load = useCallback(() => readProjectChat(workspaceScope, sessionId, destination), [workspaceScope, sessionId, destination]);
  const { value, error, reload } = useChatRead(load, destination, sessionId);
  const [evidence, setEvidence] = useState<SavedProjectTurn | null>(null);
  const [submitted, setSubmitted] = useState<string | null>(null);
  const where = destination === "server" ? "in server History" : "on this device";
  const [deleting, setDeleting] = useState(false);
  return <section className="saved-project-chat" aria-label="Saved Project AI conversation">
    <div className="saved-chat-heading">
      <div><h2>Project AI chat</h2><small>Saved {where}</small></div>
      {!!value?.length && <Button size="sm" variant="ghost" onClick={() => setDeleting(true)}>Delete chat</Button>}
    </div>
    {error && <div role="alert" className="saved-chat-error">Couldn’t read this chat. <Button size="sm" onClick={reload}>Try again</Button></div>}
    {!value && !error && <SkeletonList label="Loading chat" rows={2} />}
    {value?.length === 0 && <EmptyState icon={<Icon name="code" size={25} />} title={"No Project AI questions saved " + where} />}
    {!!value?.length && <ol className="saved-chat-turns">
      {value.map(turn => <li key={turn.connectorId + "/" + turn.turnId}>
        <div className="saved-chat-meta"><strong>{turn.source === "meeting" ? "Meeting question" : "You"}</strong>{stamp(turn.startedAt)}</div>
        <p dir="auto" className="saved-chat-question">{turn.question}</p>
        <div className="saved-chat-agent"><AgentIcon id={turn.agent === "Claude Code" ? "claude" : turn.agent === "Codex" ? "codex" : undefined} size={16} />
          <strong>{turn.agent}</strong><span>{[turn.project, turn.model, turn.effort].filter(Boolean).join(" · ")}</span></div>
        {turn.answer && (standalone ? <p dir="auto" className="saved-chat-answer">{turn.answer}</p> :
          <ProjectMeetingAnswer parts={meetingAnswerParts(turn.answer)} />)}
        {turn.status !== "completed" && <small className="saved-chat-status">{turn.answer ? "Partial answer · " : ""}{statusLabels[turn.status]}</small>}
        {turn.error && <p dir="auto" className="saved-chat-error">{turn.error}</p>}
        {destination === "server" && turn.status === "completed" && turn.answer && <div>
          <Button size="sm" variant="ghost" onClick={() => setEvidence(turn)}>Use as knowledge evidence</Button>
          {submitted === turn.connectorId + "/" + turn.turnId && <small role="status">Submitted for knowledge review.</small>}
        </div>}
      </li>)}</ol>}
    {evidence && <ProjectChatEvidence workspaceScope={workspaceScope} sessionId={sessionId} turnId={evidence.turnId} connectorId={evidence.connectorId}
      standalone={standalone} onClose={() => setEvidence(null)} onSubmitted={() => {setSubmitted(evidence.connectorId + "/" + evidence.turnId); setEvidence(null);}} />}
    <ConfirmDialog open={deleting} onOpenChange={setDeleting} title={destination === "server" ? "Delete this server chat?" : "Delete this local chat?"} confirmLabel="Delete chat" onConfirm={async () => {
      await deleteProjectChat(workspaceScope, sessionId, destination);
      setDeleting(false);
      if (onDeleted) onDeleted(); else reload();
    }}>This deletes the saved Project AI questions and answers {where}.</ConfirmDialog>
  </section>;
}

interface HistoryChatsProps {
  workspaceScope: WorkspaceRequestScope;
  typeFilter: ReactNode;
  order: "newest" | "oldest";
  sortButton: ReactNode;
}

export function HistoryProjectChats(props: HistoryChatsProps) {
  const [destination, setDestination] = useState<ChatDestination>("local");
  const filters = useRef<HTMLDivElement>(null);
  const previous = useRef(destination);
  useLayoutEffect(() => {
    if (previous.current !== destination) {
      filters.current?.querySelector<HTMLInputElement>('input[type="radio"]:checked')?.focus({ preventScroll: true });
      previous.current = destination;
    }
  }, [destination]);
  return <ChatResults key={destination} {...props} filters={filters} destination={destination} setDestination={setDestination} />;
}

function ChatResults({ workspaceScope, filters, destination, setDestination, typeFilter, order, sortButton }: HistoryChatsProps & {
  filters: RefObject<HTMLDivElement | null>;
  destination: ChatDestination; setDestination: (destination: ChatDestination) => void;
}) {
  const load = useCallback(() => listProjectChats(workspaceScope, destination), [workspaceScope, destination]);
  const { value, error, reload } = useChatRead(load, destination);
  const [open, setOpen] = useState<LocalChatGroup | null>(null);
  const [recordings, setRecordings] = useState(false);
  const [query, setQuery] = useState("");
  const resultsList = useRef<HTMLUListElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const returnTo = useRef<{ group?: string } | null>(null);
  useEffect(() => {
    if (open) back.current?.focus();
    else if (returnTo.current) {
      const row = Array.from(resultsList.current?.querySelectorAll("button") ?? [])
        .find(button => button.dataset.sessionId === returnTo.current?.group);
      (row ?? search.current)?.focus();
      returnTo.current = null;
    }
  }, [open]);
  const words = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const matches = value?.filter(group => {
    const updated = new Date(group.updatedAt);
    const text = [group.project, group.question, group.standalone ? "Standalone chat" : "Meeting chat",
      updated.toISOString().slice(0, 10), updated.toLocaleDateString(), dateLabel(updated)].join(" ").toLocaleLowerCase();
    return words.every(word => text.includes(word));
  }).sort((a, b) => order === "newest" ? b.updatedAt - a.updatedAt : a.updatedAt - b.updatedAt);
  function close(deleted = false) {
    returnTo.current = { group: deleted ? undefined : open?.sessionId };
    setOpen(null);
    setRecordings(false);
    if (deleted) reload();
  }
  return <>
    {!open && <div className="history-summary-line">
      <div className="history-counts ui-num" role="group" aria-label="Chat summary">{value && <span><strong>{value.length}</strong> {value.length === 1 ? "chat" : "chats"}</span>}</div>
      <Button size="sm" variant="ghost" icon={<Icon name="refresh" size={15} />} onClick={reload}>Refresh chats</Button>
    </div>}
    <div className="history-controls">
      {open ? <Button size="sm" variant="ghost" ref={back} icon={<span aria-hidden="true">←</span>} onClick={() => close()}>Back to chat list</Button>
        : <div className="history-search-field" data-tour="history-filters">
          <Icon name="search" size={16} /><Input type="search" ref={search} aria-label="Search chats" placeholder="Search by project, question, or date" value={query} onChange={event => setQuery(event.target.value)} />
        </div>}
      <div className="history-filters" ref={filters}>
        <SegmentedControl size="sm" label="Chat storage" value={destination} options={choices} onChange={setDestination} />
        <div className="history-options">{typeFilter}{!open && sortButton}</div>
      </div>
    </div>
    {open ? <>
      <ProjectChatRecording key={open.sessionId} workspaceScope={workspaceScope} sessionId={open.sessionId} destination={destination} standalone={open.standalone} onDeleted={() => close(true)} />
      {!open.standalone && <div><Button size="sm" aria-expanded={recordings} onClick={() => setRecordings(current => !current)}>
        {recordings ? "Hide meeting recordings" : "Show meeting recordings"}</Button>
        {recordings && <SessionRecordings sessionId={open.sessionId} />}</div>}
    </> : <>
      {error && <div role="alert" className="saved-chat-error">Couldn’t read these chats. <Button size="sm" onClick={reload}>Try again</Button></div>}
      {!value && !error && <SkeletonList label="Loading chats" rows={3} />}
      {value?.length === 0 && <EmptyState icon={<Icon name="code" size={25} />} title={destination === "server" ? "No server Project AI chats yet" : "No local Project AI chats yet"} />}
      {!!value?.length && !matches?.length && <EmptyState title="No matching chats" action={<Button size="sm" onClick={() => setQuery("")}>Clear search</Button>} />}
      {!!matches?.length && <ul ref={resultsList} className="saved-chat-groups" aria-label="Saved Project AI chats">{matches.map(group => <li key={group.sessionId}>
        <button onClick={() => setOpen(group)} type="button" data-session-id={group.sessionId}>
          <Icon name={group.standalone ? "code" : "call"} size={20} />
          <span><strong>{group.question}</strong><small>{group.project} · {group.standalone ? "Standalone chat" : "Meeting chat"} · {group.count} {group.count === 1 ? "question" : "questions"}</small></span>
          {stamp(group.updatedAt)}<Icon name="chevronRight" size={14} />
        </button></li>)}</ul>}
    </>}
  </>;
}
