import { useEffect, useRef, useState } from "react";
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
  getWorkAgentHub,
  projectAIAgentLabel,
  projectAIOptions,
  recommendedProjectAIOptions,
  updateWorkConnectorSettings,
  type ProjectAIOptions,
  type LocalWorkConnector,
  type WorkAgentHub,
  type WorkAgentProfile,
} from "./workConnector";

const builtinAgents: WorkAgentProfile[] = [
  { id: "codex", provider: "codex", name: "Codex", available: true },
  { id: "claude", provider: "claude", name: "Claude Code", available: true },
];

export function WorkConnectorSettings({ accountReady = true, accountScope, profile: workspaceProfile }: { accountReady?: boolean; accountScope?: string; profile?: string | null }) {
  const [status, setStatus] = useState<LocalWorkConnector | null>(null);
  const [projectPath, setProjectPath] = useState("");
  const [hub, setHub] = useState<WorkAgentHub | null>();
  const [pickedProfileId, setPickedProfileId] = useState<string | null>(null);
  const [label, setLabel] = useState("Work laptop");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<"choosing" | "connecting" | "saving" | "disconnecting" | null>(null);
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
    async function read() {
      const before = revision.current;
      try {
        const next = await getWorkConnectorStatus();
        if (active && revision.current === before) {
          setStatus(next);
          setError("");
        }
      } catch (cause) {
        if (active && revision.current === before) {
          setError(cause instanceof Error ? cause.message : String(cause));
        }
      } finally {
        if (active) timer = setTimeout(() => void read(), 15000);
      }
    }
    void read();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [refresh]);

  async function chooseProject() {
    setBusy("choosing");
    setError("");
    try {
      const chosen = await chooseWorkProject();
      if (chosen) setProjectPath(chosen);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!status || busy || !accountReady) return;
    if (status.enabled ? activeProvider === "acp" || !changed : hub === undefined || !profile.available) return;
    revision.current++;
    setBusy(status.enabled ? "saving" : "connecting");
    setJustSaved(false);
    setError("");
    try {
      const next = status.enabled
        ? await updateWorkConnectorSettings(options)
        : await enableWorkConnector({
            projectPath, provider: profile.provider, label: label.trim(), ...options,
            ...(profile.provider === "acp" ? { agentProfileId: profile.id } : {}),
          });
      setStatus(next);
      setEditedOptions(null);
      setJustSaved(status.enabled);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      revision.current++;
      setBusy(null);
    }
  }

  async function disconnect() {
    revision.current++;
    setBusy("disconnecting");
    setError("");
    try {
      setStatus(await disableWorkConnector());
      setEditedOptions(null);
      setJustSaved(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      revision.current++;
      setBusy(null);
    }
  }

  const modelPicker = activeProvider === "acp"
    ? <p className="ui-field-hint">{agentLabel} uses the model and reasoning settings in its agent configuration.</p>
    : <ProjectAIModelPicker provider={activeProvider} value={options} disabled={Boolean(busy)}
    onChange={next => { setEditedOptions(next); setJustSaved(false); }} />;

  return (
    <section className="work-connector-settings" aria-label="Work laptop">
      {error && <p role="alert">{error}</p>}
      {status?.lastError && <p role="alert">{status.lastError}</p>}
      {!status ? (
        error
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
              {!status.lastError && <p role="status">Ready for project questions while CoRuby is running.</p>}
              {modelPicker}
              <div className="ui-row-inline">
                {activeProvider !== "acp" && <Button type="submit" size="sm" variant="primary" disabled={Boolean(busy) || !accountReady || !changed}>
                  {busy === "saving" ? "Saving…" : "Save defaults"}
                </Button>}
                <Button size="sm" variant="danger-ghost" disabled={Boolean(busy)} onClick={() => void disconnect()}>
                  {busy === "disconnecting" ? "Disconnecting…" : "Disconnect this project"}
                </Button>
                {justSaved && <span role="status">Defaults saved.</span>}
              </div>
            </>
          ) : (
            <>
              <p>Let your meeting laptop ask the AI on this computer questions about a project. Sign in to the same CoRuby account on both laptops.</p>
              <label>
                Laptop name
                <Input type="text" maxLength={120} value={label} disabled={Boolean(busy)} onChange={event => setLabel(event.target.value)} />
              </label>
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
              {modelPicker}
              {activeProvider !== "acp" && <p className="ui-field-hint">Low effort favors faster replies in meetings. You can change either setting during a call.</p>}
              <div className="work-connector-folder">
                <Button size="sm" disabled={Boolean(busy)} onClick={() => void chooseProject()}>Choose project folder</Button>
                {projectPath && <span className="work-connector-path">{projectPath}</span>}
              </div>
              <p>Install and sign in to the selected AI on this laptop. It will use the project folder to answer questions. Keep CoRuby open and this laptop awake during the meeting.</p>
              {!accountReady && <p role="status">Sign in under Settings → Account to connect this laptop.</p>}
              <Button type="submit" size="sm" variant="primary" disabled={Boolean(busy) || !accountReady || !projectPath || !label.trim() || hub === undefined || !profile.available}>{busy === "connecting" ? "Connecting…" : "Connect this project"}</Button>
            </>
          )}
        </form>
      )}
      {accountReady && (
        <details className="feature-disclosure" onToggle={event => {
          if (event.currentTarget.open) setOpenedRemoteCheck(true);
        }}>
          <summary>Manage connected projects</summary>
          {openedRemoteCheck && <WorkConnectorAsk accountScope={accountScope} profile={workspaceProfile} standaloneId={standaloneId} manageConnections />}
        </details>
      )}
      <ConfirmDialog open={clearing} onOpenChange={setClearing} title="Clear this laptop’s saved connection?" confirmLabel="Clear connection"
        onConfirm={async () => {
          revision.current++;
          try {
            const next = await disableWorkConnector();
            setError("");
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
