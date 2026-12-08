import { invoke } from "@tauri-apps/api/core";
import { request, type WorkspaceRequestScope } from "./api";
import type { ChatDestination } from "./ProjectChatStorage";
import type { ChatTurn } from "./projectChatSession";
import { projectAIAgentLabel, type WorkQuestion } from "./workConnector";

export interface SavedProjectTurn {
  connectorId: string;
  turnId: string;
  jobId: string;
  attempt: number;
  revision: number;
  writer: string;
  startedAt: number;
  source: ChatTurn["source"];
  agent: string;
  project: string;
  question: string;
  status: WorkQuestion["status"];
  answer?: string | null;
  error?: string | null;
  model?: string | null;
  effort?: string | null;
}

export interface LocalChatGroup {
  sessionId: string;
  standalone: boolean;
  project: string;
  question: string;
  startedAt: number;
  updatedAt: number;
  count: number;
}

const archivePath = "/project-chat-history";
const groupPath = (id: string) => archivePath + "/" + encodeURIComponent(id);

export const listProjectChats = async (workspaceScope: WorkspaceRequestScope, destination: ChatDestination) =>
  destination === "local" ? invoke<LocalChatGroup[]>("project_chat_groups", { workspaceScope })
    : (await request<{ groups: LocalChatGroup[] }>("GET", archivePath, undefined, { workspaceScope, refresh: true })).groups;
export const readProjectChat = async (workspaceScope: WorkspaceRequestScope, sessionId: string, destination: ChatDestination) =>
  destination === "local" ? invoke<SavedProjectTurn[]>("project_chat_list", { workspaceScope, sessionId })
    : (await request<{ turns: SavedProjectTurn[] }>("GET", groupPath(sessionId), undefined, { workspaceScope, refresh: true })).turns;
export const deleteProjectChat = (workspaceScope: WorkspaceRequestScope, sessionId: string, destination: ChatDestination) =>
  destination === "local" ? invoke<void>("project_chat_delete", { workspaceScope, sessionId })
    : request<void>("DELETE", groupPath(sessionId), undefined, { workspaceScope });
export const proposeChatKnowledge = (workspaceScope: WorkspaceRequestScope, sessionId: string, turnId: string, connectorId: string, employerId?: string, targetNodeId?: string) =>
  request<{ proposalId: string }>("POST", groupPath(sessionId) + "/turns/" + encodeURIComponent(turnId) + "/knowledge",
    { connectorId, employerId, targetNodeId }, { workspaceScope });

function savedTurn(turn: ChatTurn): SavedProjectTurn {
  const response = turn.response;
  return {
    connectorId: turn.connector.id,
    turnId: turn.key.slice(turn.connector.id.length + 1),
    jobId: turn.jobId,
    attempt: turn.attempt,
    revision: turn.revision,
    writer: turn.writer,
    startedAt: turn.started,
    source: turn.source,
    agent: projectAIAgentLabel(turn.connector),
    project: turn.connector.project_label,
    question: turn.question,
    status: turn.error ? "failed" : response?.status ?? "queued",
    answer: response?.answer || response?.partial_answer || null,
    error: turn.error ?? response?.error ?? null,
    model: response?.model ?? turn.options?.model ?? turn.connector.model ?? null,
    effort: response?.effort ?? turn.options?.effort ?? turn.connector.effort ?? null,
  };
}

// The delivery window journals its own changes. Native version checks also cover
// a late write from the previous delivery window after a handoff.
export function createProjectChatWriter(workspaceScope: WorkspaceRequestScope, session: string | undefined, onFailure: (destination: ChatDestination | null) => void, standaloneId?: string) {
  const sessionId = session ?? standaloneId ?? crypto.randomUUID();
  const pending = new Map<string, { destination: ChatDestination; turn: SavedProjectTurn; localAgent: boolean }>();
  // The gateway can register a new meeting after several persistence cycles.
  const retryDelays = [1500, 3000, 6000, 12000, 20000, 30000, 30000, 30000, 30000];
  let failures = 0;
  let saving = false;
  let active = true;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function schedule(delay: number) {
    if (timer === undefined) timer = setTimeout(flush, delay);
  }

  function flush() {
    clearTimeout(timer);
    timer = undefined;
    if (saving || !pending.size) return;
    saving = true;
    const batch = Array.from(pending);
    pending.clear();
    let failure: ChatDestination | null = null;
    void Promise.all(batch.map(async ([key, item]) => {
      const { destination, turn, localAgent } = item;
      try {
        if (destination === "server") {
          await request<void>("PUT", groupPath(sessionId) + "/turns/" + encodeURIComponent(turn.turnId),
            { destination, standalone: !session, turn, ...(localAgent ? { localAgent: true } : {}) }, { workspaceScope, wake: false });
        } else {
          await invoke("project_chat_save", { workspaceScope, sessionId, standalone: !session, turn });
        }
      } catch {
        failure = destination;
        if (!pending.has(key)) pending.set(key, item);
      }
    })).then(() => {
      saving = false;
      failures = failure ? failures + 1 : 0;
      if (active) onFailure(failure);
      if (pending.size) {
        if (!failure) flush();
        else if (failures <= retryDelays.length) schedule(retryDelays[failures - 1]);
        else if (!active) pending.clear();
      }
    });
  }

  return {
    record(turn: ChatTurn) {
      const value = savedTurn(turn);
      const destination = turn.destination ?? "local";
      pending.set(turn.key, { destination, turn: value, localAgent: turn.connector.local === true });
      if (value.status === "running") schedule(destination === "server" ? 1500 : 750);
      else flush();
    },
    retry() { failures = 0; flush(); },
    connect() {
      active = true;
      const leave = () => flush();
      const online = () => { failures = 0; flush(); };
      window.addEventListener("online", online);
      window.addEventListener("pagehide", leave);
      return () => {
        active = false;
        window.removeEventListener("online", online);
        window.removeEventListener("pagehide", leave);
        // A closed sidebar can still finish its scoped writes while this window lives.
        flush();
      };
    },
  };
}
