import { useCallback, useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import type { WorkspaceRequestScope } from "./api";
import { AgentIcon } from "./AgentIcon";
import { ProjectChatEvidence } from "./ProjectChatEvidence";
import type { ChatDestination } from "./ProjectChatStorage";
import { deleteProjectChat, listProjectChats, readProjectChat, type LocalChatGroup, type SavedProjectTurn } from "./localProjectChat";
import { SessionRecordings } from "./SessionRecordings";
import { Button, ConfirmDialog, EmptyState, PageHeader, SegmentedControl, SkeletonList } from "./ui";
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

function stamp(ms: number) {
  const date = new Date(ms);
  return <time dateTime={date.toISOString()}>{date.toLocaleString(undefined, {
    month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
  })}</time>;
}

const statusLabels: Record<SavedProjectTurn["status"], string> = {
  queued: "Queued", running: "In progress", completed: "Answered", failed: "Failed", expired: "Expired",
};

const choices = [["local", "On this device"], ["server", "Server History"]] as const;

export function SessionProjectChats({ workspaceScope, sessionId }: { workspaceScope: WorkspaceRequestScope; sessionId: string }) {
  const [destination, setDestination] = useState<ChatDestination>("local");
  return <div className="saved-project-chat">
    <SegmentedControl size="sm" label="Chat storage" value={destination} options={choices} onChange={setDestination} />
    <ProjectChatRecording key={destination} workspaceScope={workspaceScope} sessionId={sessionId} destination={destination} standalone={false} />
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
        {turn.answer && <p dir="auto" className="saved-chat-answer">{turn.answer}</p>}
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

export function ProjectChatLibrary({ workspaceScope, onClose }: { workspaceScope: WorkspaceRequestScope; onClose: () => void }) {
  const [destination, setDestination] = useState<ChatDestination>("local");
  return <ChatLibrarySource key={destination} workspaceScope={workspaceScope} destination={destination} setDestination={setDestination} onClose={onClose} />;
}

function ChatLibrarySource({ workspaceScope, destination, setDestination, onClose }: {
  workspaceScope: WorkspaceRequestScope; destination: ChatDestination; setDestination: (destination: ChatDestination) => void; onClose: () => void;
}) {
  const load = useCallback(() => listProjectChats(workspaceScope, destination), [workspaceScope, destination]);
  const { value, error, reload } = useChatRead(load, destination);
  const [open, setOpen] = useState<LocalChatGroup | null>(null);
  const [recordings, setRecordings] = useState(false);
  return <div className="feature-page saved-chat-library">
    <PageHeader title="Project AI chats" back={<Button variant="ghost" size="sm" onClick={() => {
      if (open) { setOpen(null); setRecordings(false); } else onClose();
    }}>← {open ? "Project AI chats" : "Session history"}</Button>} />
    {open ? <>
      <ProjectChatRecording key={open.sessionId} workspaceScope={workspaceScope} sessionId={open.sessionId} destination={destination} standalone={open.standalone} onDeleted={() => {
        setOpen(null); setRecordings(false); reload();
      }} />
      {!open.standalone && <div><Button size="sm" aria-expanded={recordings} onClick={() => setRecordings(current => !current)}>
        {recordings ? "Hide meeting recordings" : "Show meeting recordings"}</Button>
        {recordings && <SessionRecordings sessionId={open.sessionId} />}</div>}
    </> : <>
      <div className="saved-chat-heading">
        <SegmentedControl size="sm" label="Chat storage" value={destination} options={choices} onChange={setDestination} />
        <Button size="sm" variant="ghost" onClick={reload}>Refresh chats</Button>
      </div>
      {error && <div role="alert" className="saved-chat-error">Couldn’t read these chats. <Button size="sm" onClick={reload}>Try again</Button></div>}
      {!value && !error && <SkeletonList label="Loading chats" rows={3} />}
      {value?.length === 0 && <EmptyState icon={<Icon name="code" size={25} />} title={destination === "server" ? "No server Project AI chats yet" : "No local Project AI chats yet"} />}
      {!!value?.length && <ul className="saved-chat-groups">{value.map(group => <li key={group.sessionId}>
        <button onClick={() => setOpen(group)} type="button">
          <Icon name={group.standalone ? "code" : "call"} size={20} />
          <span><strong>{group.question}</strong><small>{group.project} · {group.standalone ? "Standalone chat" : "Meeting chat"} · {group.count} {group.count === 1 ? "question" : "questions"}</small></span>
          {stamp(group.updatedAt)}<Icon name="chevronRight" size={14} />
        </button></li>)}</ul>}
    </>}
  </div>;
}
