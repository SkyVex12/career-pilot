import { useEffect, useState } from "react";
import { request, type Employer, type MemoryItem, type WorkspaceRequestScope } from "./api";
import { proposeChatKnowledge } from "./localProjectChat";
import { Button, Dialog, Field, Select } from "./ui";

export function ProjectChatEvidence({ workspaceScope, sessionId, turnId, connectorId, standalone, onClose, onSubmitted }: {
  workspaceScope: WorkspaceRequestScope; sessionId: string; turnId: string; connectorId: string; standalone: boolean; onClose: () => void; onSubmitted: () => void;
}) {
  const [employers, setEmployers] = useState<Employer[]>([]);
  const [employer, setEmployer] = useState("");
  const [nodes, setNodes] = useState<MemoryItem[]>([]);
  const [target, setTarget] = useState("");
  const [loadError, setLoadError] = useState("");
  const [sendError, setSendError] = useState("");
  const [busy, setBusy] = useState(false);
  const [round, setRound] = useState(0);
  useEffect(() => {
    let active = true;
    setLoadError("");
    void request<{employers: Employer[]}>("GET", "/employers", undefined, { workspaceScope, refresh: true })
      .then(({employers: list}) => { if (active) setEmployers(list); }, () => {
        if (active) setLoadError("Couldn’t load workplaces.");
      });
    return () => { active = false; };
  }, [workspaceScope, round]);
  useEffect(() => {
    let active = true;
    setNodes([]); setTarget("");
    if (!employer) return;
    void request<{memory: MemoryItem[]}>("GET", "/employers/" + encodeURIComponent(employer) + "/memory", undefined, { workspaceScope, refresh: true })
      .then(({memory}) => { if (active) setNodes(memory.filter(node => node.status === "active")); }, () => {
        if (active) setLoadError("Couldn’t load this workplace’s facts.");
      });
    return () => { active = false; };
  }, [workspaceScope, employer, round]);
  const submit = async () => {
    setBusy(true); setSendError("");
    try {
      await proposeChatKnowledge(workspaceScope, sessionId, turnId, connectorId, employer || undefined, target || undefined);
      onSubmitted();
    } catch (reason) { setSendError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  };
  return <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }} title="Use answer as knowledge evidence"
    description="Send this question and answer for review as a new fact or a correction to a saved fact."
    footer={<><Button disabled={busy} onClick={onClose}>Cancel</Button>
      <Button variant="primary" disabled={busy || (standalone && !employer)} onClick={() => void submit()}>Submit for review</Button></>}>
    <div className="saved-project-chat">
      <Field label="Workplace"><Select value={employer} onChange={event => { setEmployer(event.target.value); setLoadError(""); setSendError(""); }}>
        <option value="">{standalone ? "Choose a workplace" : "Use this meeting’s workplace"}</option>
        {employers.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </Select></Field>
      {employer && <Field label="Knowledge update"><Select value={target} onChange={e => setTarget(e.target.value)}>
        <option value="">Propose a new fact</option>
        {nodes.map(node => <option key={node.id} value={node.id}>Update {node.title}</option>)}
      </Select></Field>}
      {loadError && <p role="alert">{loadError} <Button size="sm" onClick={() => setRound(n => n + 1)}>Retry</Button></p>}
      {sendError && <p role="alert">{sendError}</p>}
    </div>
  </Dialog>;
}
