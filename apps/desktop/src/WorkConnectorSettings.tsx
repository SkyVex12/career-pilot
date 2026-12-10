import { useEffect, useId, useRef, useState, type RefObject } from "react";
import { Button, Checkbox, Field, IconButton, Input, Spinner, Tooltip } from "./ui";
import { Icon } from "./ui/Icon";
import { useStandaloneProjectChat, WorkConnectorAsk } from "./WorkConnectorAsk";
import { folderName, savedProject, type ComputerProject, type ProjectInventory } from "./useComputerProjects";
import {
  allowWorkProjectAgentSwitching, chooseWorkProject, disableWorkConnector,
  enableWorkConnector, openWorkProjectFolder,
} from "./workConnector";
import "./workConnector.css";

interface ComputerProjectsProps {
  addButton: RefObject<HTMLButtonElement | null>;
  inventory: ProjectInventory;
  accountScope: string;
  accountLabel?: string | null;
  initialLocalOnly: boolean;
}

function message(cause: unknown) {
  return cause instanceof Error ? cause.message : String(cause);
}

export function ComputerProjects({ addButton, inventory, accountScope, accountLabel, initialLocalOnly }: ComputerProjectsProps) {
  const projects = inventory.projects ?? [];
  const [choosing, setChoosing] = useState(false);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState("");
  const [editor, setEditor] = useState<{ id: string; action: "disconnect" | "agents" } | null>(null);
  const [opening, setOpening] = useState<string | null>(null);
  const triggers = useRef(new Map<string, HTMLButtonElement>());
  const pendingFocus = useRef<string | null>(null);
  const headingId = useId();
  useEffect(() => {
    if (pendingFocus.current) {
      const trigger = triggers.current.get(pendingFocus.current);
      if (trigger) { trigger.focus({ preventScroll: true }); pendingFocus.current = null; }
    }
  }, [projects]);
  async function choose() {
    if (choosing) return;
    setChoosing(true);
    setError("");
    try {
      const path = await chooseWorkProject(accountScope);
      if (path) { setDraft(path); setEditor(null); }
    } catch (cause) { setError(message(cause)); }
    finally { setChoosing(false); }
  }
  return <section className="agent-projects" aria-labelledby={headingId}>
    <div className="agent-projects-heading">
      <h2 id={headingId}>Projects on this computer</h2>
      <Tooltip content="Add project">
        <IconButton ref={addButton} label="Add project" title=""
          icon={choosing ? <Spinner size="sm" label={null} /> : <Icon name="plus" size={17} />}
          disabled={choosing || Boolean(draft) || !inventory.projects} aria-busy={choosing || undefined}
          onClick={() => void choose()} />
      </Tooltip>
    </div>
    {error && <p className="ui-field-error" role="alert">{error}</p>}
    {draft && <ProjectDraft key={draft} path={draft} inventory={inventory} accountScope={accountScope} accountLabel={accountLabel}
      localOnly={initialLocalOnly} onCancel={() => { setDraft(""); requestAnimationFrame(() => addButton.current?.focus()); }} onSave={value => {
        inventory.save(value);
        pendingFocus.current = value.connectorId;
        setDraft("");
        setEditor(null);
      }} />}
    {!inventory.projects && !inventory.error && <p className="work-connector-note" role="status">Loading projects…</p>}
    {inventory.projects && !projects.length && !draft && <p className="agent-project-empty">Connect a folder to use your agent’s work tools, saved chats for that project, and GitHub pull requests.</p>}
    {projects.length > 0 && <ul className="agent-project-list" aria-label="Connected project folders">
      {projects.map(project => {
        const id = project.connectorId;
        const name = folderName(project.projectPath);
        const editing = editor?.id === id ? editor.action : null;
        const region = headingId + "-" + id;
        return <li key={id}>
          <div className="agent-project-line">
            <button type="button" className="agent-project-open" aria-label={"Open " + name}
              title={"Open " + project.projectPath + " in your file manager"}
              aria-describedby={region + "-path " + region + "-scope"} disabled={opening === id}
              ref={button => { if (button) triggers.current.set(id, button); else triggers.current.delete(id); }}
              onClick={async () => {
                setOpening(id); setError("");
                try { await openWorkProjectFolder(accountScope, id); }
                catch (cause) { setError(message(cause)); }
                finally { setOpening(current => current === id ? null : current); }
              }}>
              <span className="project-folder-mark"><Icon name="folder" size={17} /></span>
              <span className="project-folder-label"><strong>{name}</strong><small id={region + "-path"}>{project.projectPath}</small></span>
            </button>
            <span id={region + "-scope"} className="project-access-label"><Icon name={project.localOnly ? "monitor" : "link"} size={13} />{project.localOnly ? "Local" : "Shared"}</span>
            <span className="project-row-actions">
              {!project.computerOwned && <IconButton label={"Allow agent switching for " + name} icon={<Icon name="bot" size={15} />}
                aria-expanded={editing === "agents"} aria-controls={region} onClick={() => setEditor(editing === "agents" ? null : { id, action: "agents" })} />}
              <IconButton label={"Disconnect " + name} icon={<Icon name="unlink" size={15} />}
                aria-expanded={editing === "disconnect"} aria-controls={region} onClick={() => setEditor(editing === "disconnect" ? null : { id, action: "disconnect" })} />
            </span>
          </div>
          <div id={region}>
            {editing === "agents" && !project.computerOwned && <AllowAgentSwitching project={project} accountScope={accountScope} inventory={inventory}
              onClose={() => { setEditor(null); triggers.current.get(id)?.focus(); }} />}
            {project.lastError && <p className="ui-field-error" role="alert">{project.lastError}</p>}
            {editing === "disconnect" && <DisconnectProject project={project} accountScope={accountScope} inventory={inventory}
              onCancel={() => { setEditor(null); triggers.current.get(id)?.focus(); }}
              onRemoved={() => { setEditor(null); addButton.current?.focus(); }} />}
          </div>
        </li>;
      })}
    </ul>}
  </section>;
}

function ProjectDraft({ path, inventory, accountScope, accountLabel, localOnly, onCancel, onSave }: {
  path: string; inventory: ProjectInventory; accountScope: string; accountLabel?: string | null; localOnly: boolean;
  onCancel: () => void; onSave: (result: ComputerProject) => void;
}) {
  const [share, setShare] = useState(!localOnly);
  const [autoApprove, setAutoApprove] = useState(true);
  const [label, setLabel] = useState("Work laptop");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const errorId = useId();
  const existingIds = useRef(new Set(inventory.projects?.map(project => project.connectorId)));
  const draftHeading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { draftHeading.current?.focus({ preventScroll: true }); }, []);
  useEffect(() => {
    if (!error) return;
    const recovered = inventory.projects?.find(project => !existingIds.current.has(project.connectorId)
      && ((project.projectPath === path && project.localOnly === !share)
        || error.includes("This account already has a project.")));
    if (recovered) onSave(recovered);
  }, [error, inventory.projects, path, share, onSave]);
  async function save() {
    if (busy) return;
    setBusy(true); setError("");
    try {
      const result = await enableWorkConnector({
        projectPath: path, label: share ? label.trim() || "Work laptop" : "This computer",
        localOnly: !share, autoApprove, accountScope,
      });
      onSave(savedProject(result));
    } catch (cause) { setError(message(cause)); }
    finally { setBusy(false); }
  }
  return <div className="project-draft">
    <h5 tabIndex={-1} ref={draftHeading}>Connect {folderName(path)}</h5>
    <code className="work-connector-path">{path}</code>
    <p>Your agent can use its connected work tools, search chats saved for this folder, and look up pull requests with your GitHub sign-in.</p>
    <Checkbox label="Automatically approve read-only work tools" checked={autoApprove} disabled={busy}
      onChange={setAutoApprove} hint="You can change this per agent in Behavior." />
    <Checkbox label="Also allow my other computers" checked={share} disabled={busy} onChange={setShare}
      hint={share ? "Available while this computer is awake and signed in" + (accountLabel ? " as " + accountLabel + "." : ".") : undefined} />
    {share && <Field label="Computer name"><Input maxLength={120} value={label} disabled={busy} onChange={e => setLabel(e.target.value)} /></Field>}
    {error && <p className="ui-field-error" role="alert" id={errorId}>{error}</p>}
    <div className="ui-row-inline">
      <Button size="sm" variant="primary" loading={busy} disabled={busy} aria-describedby={error ? errorId : undefined} onClick={() => void save()}>Connect project</Button>
      {error && <Button size="sm" disabled={busy} onClick={() => void inventory.read(true)}>Refresh connection</Button>}
      <Button size="sm" variant="ghost" disabled={busy} onClick={onCancel}>Cancel</Button>
    </div>
  </div>;
}

function AllowAgentSwitching({ project, accountScope, inventory, onClose }: {
  project: ComputerProject; accountScope: string; inventory: ProjectInventory; onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function allow() {
    setBusy(true); setError("");
    try {
      inventory.save(await allowWorkProjectAgentSwitching(accountScope, project.connectorId));
      onClose();
    } catch (cause) { setError(message(cause)); }
    finally { setBusy(false); }
  }
  return <div className="project-disconnect-confirm">
    <p>Allow other approved agents on this computer to read <strong>{folderName(project.projectPath)}</strong> when you choose them in Project AI?</p>
    <div className="ui-row-inline">
      <Button size="sm" disabled={busy} loading={busy} onClick={() => void allow()}>Allow agent switching</Button>
      <Button size="sm" variant="ghost" disabled={busy} onClick={onClose}>Cancel</Button>
    </div>
    {error && <p className="ui-field-error" role="alert">{error}</p>}
  </div>;
}

function DisconnectProject({ project, accountScope, inventory, onCancel, onRemoved }: {
  project: ComputerProject; accountScope: string; inventory: ProjectInventory; onCancel: () => void; onRemoved: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => { cancel.current?.focus(); }, []);
  async function disconnect() {
    if (busy) return;
    setBusy(true); setError("");
    try {
      const result = await disableWorkConnector(accountScope, project.connectorId);
      inventory.forget(project.connectorId, result); onRemoved();
    } catch (cause) { setError(message(cause)); }
    finally { setBusy(false); }
  }
  return <div className="project-disconnect-confirm">
    <p>Disconnect <strong>{folderName(project.projectPath)}</strong>? Its files stay on this computer.</p>
    <div className="ui-row-inline">
      <Button size="sm" variant="danger-ghost" disabled={busy} loading={busy} onClick={() => void disconnect()}>Disconnect project</Button>
      <Button ref={cancel} size="sm" variant="ghost" disabled={busy} onClick={onCancel}>Cancel</Button>
    </div>
    {error && <p className="ui-field-error" role="alert">{error}</p>}
  </div>;
}

export function ConnectedProjects({ accountScope, accountLabel, profile }: { accountScope: string; accountLabel?: string | null; profile?: string | null }) {
  const [open, setOpen] = useState(false);
  const standaloneId = useStandaloneProjectChat(accountScope, profile);
  return <details className="agent-computers" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary><span>Manage connected projects</span><span className="agent-computers-chevron"><Icon name="chevronDown" size={14} /></span></summary>
    {open && <WorkConnectorAsk accountScope={accountScope} accountLabel={accountLabel} profile={profile} standaloneId={standaloneId} manageConnections />}
  </details>;
}
