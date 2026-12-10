import { useEffect, useRef, useState, type ReactNode } from "react";
import { AgentIcon } from "./AgentIcon";
import type { AgentProfile } from "./agentProviders";
import type { WorkspaceRequestScope } from "./api";
import { Button } from "./ui";
import { useComputerProjects } from "./useComputerProjects";
import { ComputerProjects, ConnectedProjects } from "./WorkConnectorSettings";

export interface ProjectSetupRequest {
  destination: "local-project" | "work-laptop";
  id: number;
}

interface Props {
  profiles?: AgentProfile[];
  refreshKey?: number;
  defaultId?: string;
  workspaceScope?: WorkspaceRequestScope;
  accountLabel?: string | null;
  request?: ProjectSetupRequest;
  onRequestHandled: (request: ProjectSetupRequest) => void;
  onBrowseCatalog: () => void;
  actions: (profile: AgentProfile) => ReactNode;
  toolbar?: ReactNode;
}

export function MyAgentList(props: Props) {
  return <ComputerAgents key={props.workspaceScope?.accountScope ?? "signed-out"} {...props} />;
}

function ComputerAgents({ profiles, defaultId, workspaceScope, accountLabel, request, onRequestHandled, onBrowseCatalog, actions, toolbar, refreshKey }: Props) {
  const available = profiles?.filter(agent => agent.available) ?? [];
  const [localOnly] = useState(request?.destination !== "work-laptop");
  const addButton = useRef<HTMLButtonElement>(null);
  const signIn = useRef<HTMLParagraphElement>(null);
  const accountScope = workspaceScope?.accountScope;
  const inventory = useComputerProjects(accountScope, refreshKey);

  useEffect(() => {
    if (!request) return;
    if (accountScope && !inventory.projects && !inventory.error) return;
    const target = accountScope ? addButton.current : signIn.current;
    target?.focus({ preventScroll: true });
    target?.scrollIntoView?.({ block: "nearest" });
    onRequestHandled(request);
  }, [request, accountScope, inventory.projects, inventory.error, onRequestHandled]);

  return <div className="my-agents-workbench">
    <section className="installed-agent-section" aria-label="Installed agents">
      <div className="agents-section-head"><h2>Installed agents</h2>{toolbar}</div>
      {!profiles ? null : !available.length ? <div className="my-agents-empty">
        <p>No agents available on this computer.</p><Button size="sm" onClick={onBrowseCatalog}>Browse catalog</Button>
      </div> : <ul className="installed-agent-grid" aria-label="Installed agent cards">
        {available.map(agent => {
          const isDefault = agent.id === defaultId;
          return <li key={agent.id} className={"installed-agent-card" + (isDefault ? " is-default" : "")} aria-label={agent.name}>
            <div className="installed-agent-identity">
              <span className="agent-mark"><AgentIcon id={agent.catalog_id ?? agent.provider} size={22} /></span>
              <div className="installed-agent-title">
                <h3 title={agent.program ?? undefined}>{agent.name}</h3>
                {isDefault && <span className="agent-default">Default</span>}
              </div>
            </div>
            <div className="installed-agent-actions">{actions(agent)}</div>
          </li>;
        })}
      </ul>}
    </section>
    {inventory.error && <div className="agents-error" role="alert">{inventory.error}
      <Button size="sm" variant="link" onClick={() => void inventory.read(true)}>Retry</Button></div>}
    {accountScope ? <ComputerProjects addButton={addButton} inventory={inventory} accountScope={accountScope}
      accountLabel={accountLabel} initialLocalOnly={localOnly} /> : <section aria-label="Projects on this computer">
      <h2>Projects on this computer</h2>
      <p ref={signIn} tabIndex={-1} className="work-connector-note" role="status">Sign in under Settings → Account to connect a project.</p>
    </section>}
    {accountScope && <ConnectedProjects accountScope={accountScope} accountLabel={accountLabel} profile={workspaceScope?.profile} />}
  </div>;
}
