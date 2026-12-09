import { useEffect, useId, useRef, useState } from "react";
import type { FormEvent } from "react";
import { Button, ConfirmDialog, Input } from "./ui";
import { ProjectAIModelPicker } from "./ProjectAIModelPicker";
import { useStandaloneProjectChat, WorkConnectorAsk } from "./WorkConnectorAsk";
import "./workConnector.css";
import {
  chooseWorkProject,
  disableWorkConnector,
  enableWorkConnector,
  getWorkConnectorStatus,
  lastConnectorCheckIn,
  listWorkConnectors,
  getWorkAgentHub,
  projectAIAgentLabel,
  projectAIOptions,
  recommendedProjectAIOptions,
  setWorkConnectorAccess,
  updateWorkConnectorSettings,
  type ProjectAIOptions,
  type LocalWorkConnector,
  type WorkAgentHub,
  type WorkAgentProfile,
  type WorkConnector,
} from "./workConnector";

const builtinAgents: WorkAgentProfile[] = [
  { id: "codex", provider: "codex", name: "Codex", available: true },
  { id: "claude", provider: "claude", name: "Claude Code", available: true },
];

type WorkLaptopSettingsProps = { initialLocalOnly?: boolean; accountReady?: boolean; accountScope?: string; accountLabel?: string | null; profile?: string | null };

export function WorkConnectorSettings(props: WorkLaptopSettingsProps) {
  if (props.accountReady === false) return <section aria-label="Work laptop">
    <p role="status">Sign in under Settings → Account to connect this laptop.</p>
  </section>;
  return <AccountWorkLaptopSettings key={props.accountScope} {...props} />;
}

function AccountWorkLaptopSettings({ accountScope, accountLabel, initialLocalOnly = false, profile: workspaceProfile }: WorkLaptopSettingsProps) {
  const [status, setStatus] = useState<LocalWorkConnector | null>(null);
  const [share, setShare] = useState(!initialLocalOnly);
  const [workContext, setWorkContext] = useState(true);
  const [justPaired, setJustPaired] = useState<string | null>(null);
  const [relay, setRelay] = useState<WorkConnector | "checking" | "unlisted" | "unavailable">("checking");
  const [projectPath, setProjectPath] = useState("");
  const [hub, setHub] = useState<WorkAgentHub | null>();
  const [pickedProfileId, setPickedProfileId] = useState<string | null>(null);
  const [label, setLabel] = useState("Work laptop");
  const [statusError, setStatusError] = useState("");
  const [actionError, setActionError] = useState("");
  const actionErrorId = useId();
  const githubHintId = useId();
  const workHintId = useId();
  const [busy, setBusy] = useState<"choosing" | "connecting" | "saving" | "github" | "workContext" | "disconnecting" | null>(null);
  const [editedOptions, setEditedOptions] = useState<ProjectAIOptions | null>(null);
  const [justSaved, setJustSaved] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [openedRemoteCheck, setOpenedRemoteCheck] = useState(false);
  const standaloneId = useStandaloneProjectChat(accountScope, workspaceProfile);
  const [clearing, setClearing] = useState(false);
  const revision = useRef(0);
  const profiles = hub?.profiles.length ? hub.profiles : builtinAgents;
  const profile = profiles.find(item => item.id === pickedProfileId)
    ?? profiles.find(item => item.id === hub?.default_id)
    ?? profiles.find(item => item.available) ?? profiles[0];
  const activeProvider = (status?.enabled && status.provider) || profile.provider;
  const pairedAgentLabel = status?.agentLabel || profiles.find(item => item.id === status?.agentProfileId)?.name;
  const agentLabel = projectAIAgentLabel({ agent: activeProvider, agent_label: status?.enabled ? pairedAgentLabel : profile.name });
  const defaults = status?.enabled ? projectAIOptions(status) : recommendedProjectAIOptions(activeProvider);
  const options = editedOptions ?? defaults;
  const changed = options.model !== defaults.model || options.effort !== defaults.effort;
  const connected = Boolean(status?.enabled);

  useEffect(() => {
    if (connected) {
      setActionError("");
      setEditedOptions(null);
    }
  }, [connected]);

  useEffect(() => {
    let active = true;
    // Earlier desktop shells can pair both built-ins before they gain the Agents settings page.
    getWorkAgentHub().then(
      result => { if (active) setHub(result?.profiles ? result : null); },
      () => { if (active) setHub(null); },
    );
    return () => { active = false; };
  }, [refresh]);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function read(retry = false) {
      const before = revision.current;
      try {
        const next = await getWorkConnectorStatus(accountScope, retry);
        if (active && revision.current === before) {
          setStatus(next);
          setStatusError("");
        }
      } catch (cause) {
        if (active && revision.current === before) {
          setStatusError(cause instanceof Error ? cause.message : String(cause));
        }
      } finally {
        if (active) timer = setTimeout(() => void read(), 15000);
      }
    }
    void read(refresh > 0);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [refresh]);

  const sharedId = status?.enabled && !status.localOnly ? status.connectorId : null;
  useEffect(() => {
    if (!accountScope || !sharedId) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setRelay("checking");
    async function check(passive = false) {
      let delay = 15000;
      try {
        const rows = await listWorkConnectors(accountScope, passive);
        if (!active) return;
        const match = rows.find(item => item.id === sharedId);
        setRelay(match ?? "unlisted");
        if (!match?.online) delay = 4000;
      } catch {
        if (active) setRelay("unavailable");
      } finally {
        if (active) timer = setTimeout(() => void check(true), delay);
      }
    }
    void check();
    return () => { active = false; clearTimeout(timer); };
  }, [accountScope, sharedId, refresh]);

  async function chooseProject() {
    setBusy("choosing");
    setActionError("");
    try {
      const chosen = await chooseWorkProject(accountScope);
      if (chosen) setProjectPath(chosen);
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!status || busy) return;
    if (status.enabled ? activeProvider === "acp" || !changed : hub === undefined || !profile.available) return;
    revision.current++;
    setBusy(status.enabled ? "saving" : "connecting");
    setJustSaved(false);
    setActionError("");
    try {
      const next = status.enabled
        ? await updateWorkConnectorSettings({ ...options, ...(accountScope ? { accountScope } : {}) })
        : await enableWorkConnector({
            workContext,
            projectPath, provider: profile.provider, label: share ? label.trim() : "This computer", ...options, ...(!share ? { localOnly: true } : {}), ...(accountScope ? { accountScope } : {}),
            ...(profile.provider === "acp" ? { agentProfileId: profile.id } : {}),
          });
      setStatus(next);
      setEditedOptions(null);
      setJustSaved(status.enabled);
      if (!status.enabled) setJustPaired(next.connectorId);
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      revision.current++;
      setBusy(null);
    }
  }

  async function disconnect() {
    revision.current++;
    setBusy("disconnecting");
    setActionError("");
    try {
      setStatus(await disableWorkConnector(accountScope));
      setJustPaired(null);
      setEditedOptions(null);
      setJustSaved(false);
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      revision.current++;
      setBusy(null);
    }
  }

  async function changeAccess(source: "github" | "workContext", enabled: boolean) {
    if (!accountScope || !status?.enabled || !status.connectorId || busy) return;
    revision.current++;
    setBusy(source);
    setActionError("");
    try {
      setStatus(await setWorkConnectorAccess(accountScope, status.connectorId, source, enabled));
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      revision.current++;
      setBusy(null);
    }
  }

  const workContextField = <div>
    <label className="work-connector-sharing"><input type="checkbox"
      checked={connected ? Boolean(status?.workContext) : workContext} disabled={Boolean(busy)} aria-describedby={workHintId}
      onChange={event => connected ? void changeAccess("workContext", event.target.checked) : setWorkContext(event.target.checked)} /> Use work agent context</label>
    <p className="ui-field-hint" id={workHintId} aria-live="polite">
      {busy === "workContext" ? "Updating work agent access…" :
        "Meeting questions can use work tools you’ve authorized, such as Jira and Slack, and search saved Claude Code and Codex chats for this folder."}
    </p>
  </div>;

  const modelPicker = activeProvider === "acp"
    ? <p className="ui-field-hint">{agentLabel} uses the model and reasoning settings in its agent configuration.</p>
    : <ProjectAIModelPicker provider={activeProvider} value={options} disabled={Boolean(busy)}
    onChange={next => { setEditedOptions(next); setJustSaved(false); }} />;

  return (
    <section className="work-connector-settings" aria-label="Work laptop">
      {accountLabel && <p className="ui-field-hint">Project access for {accountLabel}</p>}
      {statusError && statusError !== actionError && <p role="alert">{statusError}</p>}
      {status?.lastError && <p role="alert">{status.lastError}</p>}
      {!status ? (
        statusError
          ? <div className="ui-row-inline">
              <Button size="sm" onClick={() => setRefresh(n => n + 1)}>Refresh connection</Button>
              <Button size="sm" variant="danger-ghost" onClick={() => setClearing(true)}>Clear saved connection…</Button>
            </div>
          : <p role="status">Checking this laptop…</p>
      ) : (
        <form onSubmit={save}>
          {status.enabled ? (
            <>
              <p><strong>{status.label}</strong> · {agentLabel}</p>
              <p className="work-connector-path">{status.projectPath}</p>
              {!status.lastError && <p role="status">{status.localOnly ? "Ready on this computer. Sharing with other computers is off." : !accountScope ? "Project access is enabled on this computer."
                : relay === "checking" ? "Checking the connection to your account…"
                : relay === "unavailable" ? "Ready on this computer. Couldn’t check access from other computers."
                : relay === "unlisted" ? "Ready on this computer. The relay has no matching shared connection in this account. To restore sharing, disconnect and choose the folder again."
                : relay.online ? "Ready on this computer and shared with your other computers."
                : "Ready on this computer. The relay is waiting for a check-in before other computers can use the project. " + (lastConnectorCheckIn(relay) ?? "")}</p>}
              {accountScope && status.connectorId && workContextField}
              {accountScope && status.connectorId && <div>
                <label className="work-connector-sharing"><input type="checkbox"
                  checked={Boolean(status.githubRepository)} disabled={Boolean(busy)} aria-describedby={githubHintId}
                  onChange={event => void changeAccess("github", event.target.checked)} /> Read GitHub pull requests</label>
                <p className="ui-field-hint" id={githubHintId} aria-live="polite">
                  {busy === "github" ? "Updating GitHub access…" : status.githubRepository
                    ? <>Project AI can check pull requests for <strong>{status.githubRepository}</strong> using this computer’s GitHub CLI sign-in.</>
                    : "Use this computer’s GitHub CLI sign-in to check pull requests for this project."}
                </p>
              </div>}
              {modelPicker}
              <div className="ui-row-inline">
                {activeProvider !== "acp" && <Button type="submit" size="sm" variant="primary" aria-describedby={actionError ? actionErrorId : undefined} disabled={Boolean(busy) || !changed}>
                  {busy === "saving" ? "Saving…" : "Save defaults"}
                </Button>}
                {accountScope && !status.localOnly && <Button size="sm" disabled={Boolean(busy)} onClick={() => setRefresh(n => n + 1)}>Refresh connection</Button>}
                <Button size="sm" variant="danger-ghost" disabled={Boolean(busy)} onClick={() => void disconnect()}>
                  {busy === "disconnecting" ? "Disconnecting…" : "Disconnect this project"}
                </Button>
                {justSaved && <span role="status">Defaults saved.</span>}
              </div>
            </>
          ) : (
            <>
              <p>Choose the folder where your local agent will run to answer Project AI questions.</p>
              <label className="work-connector-sharing"><input type="checkbox" checked={share} disabled={Boolean(busy)} onChange={event => {
                setShare(event.target.checked);
                setActionError("");
              }} /> Also allow my other computers</label>
              {share && <p className="ui-field-hint">For remote access, sign in to the same CoRuby account on both computers and keep this one awake.</p>}
              {share && <label>
                Laptop name
                <Input type="text" maxLength={120} value={label} disabled={Boolean(busy)} onChange={event => setLabel(event.target.value)} />
              </label>}
              <label>
                Local AI
                <select className="ui-input" value={profile.id} disabled={Boolean(busy) || hub === undefined} onChange={event => {
                  setPickedProfileId(event.target.value);
                  setEditedOptions(null);
                }}>
                  {profiles.map(item => <option key={item.id} value={item.id} disabled={!item.available}>
                    {item.name}{item.available ? "" : " (unavailable)"}
                  </option>)}
                </select>
              </label>
              {workContextField}
              {modelPicker}
              {activeProvider !== "acp" && <p className="ui-field-hint">Low effort favors faster replies in meetings. You can change either setting during a call.</p>}
              <div className="work-connector-folder">
                <Button size="sm" disabled={Boolean(busy)} onClick={() => void chooseProject()}>Choose project folder</Button>
                {projectPath && <span className="work-connector-path">{projectPath}</span>}
              </div>
              <p>Install and sign in to the selected agent on this computer.</p>
              <Button type="submit" size="sm" variant="primary" aria-describedby={actionError ? actionErrorId : undefined} disabled={Boolean(busy) || !projectPath || (share && !label.trim()) || hub === undefined || !profile.available}>{busy === "connecting" ? "Connecting…" : share ? "Connect this project" : "Use this project on this computer"}</Button>
            </>
          )}
          {actionError && <p id={actionErrorId} role="alert">{actionError}</p>}
          {actionError && !connected && <Button size="sm" disabled={Boolean(busy)} onClick={() => setRefresh(n => n + 1)}>Refresh connection</Button>}
        </form>
      )}
      <details className="feature-disclosure" onToggle={event => {
          if (event.currentTarget.open) setOpenedRemoteCheck(true);
        }}>
          <summary>Manage connected projects</summary>
          {openedRemoteCheck && <WorkConnectorAsk accountScope={accountScope} accountLabel={accountLabel} pairedConnectorId={justPaired} profile={workspaceProfile} standaloneId={standaloneId} manageConnections />}
      </details>
      <ConfirmDialog open={clearing} onOpenChange={setClearing} title="Clear this laptop’s saved connection?" confirmLabel="Clear connection"
        onConfirm={async () => {
          revision.current++;
          try {
            const next = await disableWorkConnector(accountScope);
            setStatusError("");
            setActionError("");
            setStatus(next);
          } finally {
            revision.current++;
          }
        }}>
        This stops the work connector on this computer. Choose the project again to reconnect it.
      </ConfirmDialog>
    </section>
  );
}
