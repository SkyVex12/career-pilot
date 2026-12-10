import { useEffect, useRef, useState } from "react";
import { accessRejected } from "./api";
import { Button, Checkbox, Field, Select } from "./ui";
import { folderName, useComputerProjects } from "./useComputerProjects";
import { setWorkConnectorAccess, type WorkAgentProfile } from "./workConnector";

interface Props {
  accountScope?: string;
  profiles: readonly WorkAgentProfile[];
  defaultAgentId?: string;
  onProjectSettings: () => void;
}

export function AgentApprovalSetting(props: Props) {
  return <ProjectPermissions key={props.accountScope ?? "signed-out"} {...props} />;
}

function ProjectPermissions({ accountScope, profiles, defaultAgentId, onProjectSettings }: Props) {
  const inventory = useComputerProjects(accountScope);
  const [projectId, setProjectId] = useState<string>();
  const [agentId, setAgentId] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const active = useRef(true);
  const inFlight = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  const error = saveError || inventory.error;
  const identityLost = Boolean(error && (accessRejected(error) || /(?:sign-in|signed-in account|project (?:access|connection)) changed/i.test(error)));
  const projects = inventory.error || identityLost ? [] : inventory.projects ?? [];
  const project = projectId === undefined ? projects[0] : projects.find(item => item.connectorId === projectId);
  const original = project?.agentProfileId ?? project?.provider;
  const eligible = profiles.filter(item => item.available && project && (
    project.computerOwned || (item.id === original && item.provider === project.provider)
  ));
  const preferredId = project?.computerOwned ? defaultAgentId ?? original : original;
  const agent = agentId !== undefined ? eligible.find(item => item.id === agentId) :
    eligible.find(item => item.id === preferredId) ?? (eligible.length === 1 ? eligible[0] : undefined);
  const access = project && agent ? project.agentAccess?.[agent.id] ??
    (!project.agentAccess && agent.id === original ? project : undefined) : undefined;
  const editable = Boolean(accountScope && project && agent && !saving);
  const loading = Boolean(accountScope && !inventory.projects && !error);

  async function change(source: "github" | "workContext" | "autoApprove", enabled: boolean) {
    if (!editable || !accountScope || !project || !agent || inFlight.current) return;
    inFlight.current = true;
    setSaving(true);
    setSaveError("");
    try {
      const result = await setWorkConnectorAccess(accountScope, project.connectorId, source, enabled, agent.id);
      if (!active.current) return;
      if (result?.connectorId !== project.connectorId) throw new Error("The project connection changed. Refresh its permissions.");
      inventory.save(result);
    } catch (cause) {
      if (active.current) setSaveError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      inFlight.current = false;
      if (active.current) setSaving(false);
    }
  }

  async function retry() {
    await inventory.read(true);
    if (active.current) setSaveError("");
  }

  let status = "";
  if (!accountScope) status = "Sign in on the computer that hosts your project to manage permissions.";
  else if (loading) status = "Checking this computer’s projects…";
  else if (error) status = "Refresh this computer’s permissions to try again.";
  else if (!projects.length) status = "Connect a project on this computer to manage its permissions.";
  else if (!project) status = "Choose a connected project.";
  else if (!eligible.length) status = "This project has no available agent on this computer.";
  else if (!agent) status = "Choose an available agent.";

  return <section className="agents-chat-storage" aria-label="Work tool approvals">
    <h2>Project permissions</h2>
    {projects.length > 0 && <Field label="Project">
      <Select value={project?.connectorId ?? ""} disabled={saving}
        onChange={event => { setProjectId(event.target.value); setAgentId(undefined); }}>
        {!project && <option value="">Choose a project</option>}
        {projects.map(item => <option value={item.connectorId} key={item.connectorId}>{item.projectPath}</option>)}
      </Select>
    </Field>}
    {project && <Field label="Agent profile">
      <Select value={agent?.id ?? ""} disabled={saving || !eligible.length}
        onChange={event => setAgentId(event.target.value)}>
        {!agent && <option value="">Choose an agent</option>}
        {eligible.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}
      </Select>
    </Field>}
    <fieldset>
      <Checkbox label="Use work agent context" checked={Boolean(access?.workContext)} disabled={!editable}
        onChange={enabled => void change("workContext", enabled)}
        hint="Use this agent’s authorized work tools and search saved Claude Code and Codex chats for this folder." />
      <Checkbox label="Read GitHub pull requests" checked={Boolean(access?.githubRepository)} disabled={!editable}
        onChange={enabled => void change("github", enabled)}
        hint={access?.githubRepository ? `Reads pull requests from ${access.githubRepository} using this computer’s GitHub sign-in.` : "Uses the GitHub CLI sign-in on this computer for the project’s origin repository."} />
      <Checkbox label="Automatically approve read-only work tools" checked={Boolean(access?.workContext && access.autoApprove)}
        disabled={!editable || !access?.workContext} onChange={enabled => void change("autoApprove", enabled)}
        hint={status || (!access?.workContext ? "Enable “Use work agent context” to manage automatic approvals." :
          `Applies to ${folderName(project?.projectPath ?? "")} on this computer. With this off, approve reads once or for the meeting.`)} />
    </fieldset>
    {error && <p role="alert">{error} <Button size="sm" variant="link" onClick={() => void retry()}>Try again</Button></p>}
    {accountScope && !loading && !error && (!project || !eligible.length) &&
      <Button size="sm" variant="link" onClick={onProjectSettings}>Project settings</Button>}
  </section>;
}
