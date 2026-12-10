import { useEffect, useRef, useState } from "react";
import type { ChatTurn, ProjectChatStore } from "./projectChatSession";
import { decideWorkApproval, projectAIAgentLabel, type WorkApproval } from "./workConnector";
import { Button } from "./ui";

export function ProjectChatApproval({ turn, read, store, accountScope, meeting, onAttention }: {
  turn: ChatTurn; read: WorkApproval; store: ProjectChatStore; accountScope: string;
  meeting: boolean; onAttention?: () => void;
}) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const answered = useRef(false);
  const autoAttempted = useRef(false);
  const notified = useRef(false);
  const agentId = turn.response?.agent_id ?? turn.options?.agent_id;
  const remembered = store.allowsMeetingRead(turn.connector, read, agentId);
  const ownsDelivery = turn.owner === store.peer;
  async function choose(choice: "once" | "meeting" | "deny") {
    if (inFlight.current || answered.current) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    try {
      await decideWorkApproval(turn.connector, turn.jobId, read.approval_id, choice === "deny" ? "deny" : "allow", accountScope);
      answered.current = true;
      if (choice === "meeting") store.rememberMeetingRead(turn.connector, read, agentId);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setBusy(false);
    } finally {
      inFlight.current = false;
    }
  }
  useEffect(() => {
    if (!ownsDelivery) return;
    if (remembered && !autoAttempted.current) {
      autoAttempted.current = true;
      void choose("once");
    } else if (!remembered && !notified.current) {
      notified.current = true;
      onAttention?.();
    }
    // Each mounted card is keyed by the immutable request ID.
  }, [ownsDelivery, remembered]);
  return <section className="project-chat-approval" aria-label="Project AI access request">
    <strong>{projectAIAgentLabel(turn.connector)} wants to read from {read.server}</strong>
    <small>{turn.connector.project_label} · <code>{read.tool}</code></small>
    <div>
      <Button size="sm" variant="primary" disabled={busy} onClick={() => void choose("once")}>Allow once</Button>
      {meeting && <Button size="sm" disabled={busy} onClick={() => void choose("meeting")}>Allow for this meeting</Button>}
      <Button size="sm" variant="ghost" disabled={busy} onClick={() => void choose("deny")}>Deny</Button>
    </div>
    {error && <small role="alert">{error}</small>}
  </section>;
}
