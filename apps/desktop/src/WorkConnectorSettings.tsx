import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { Button, ConfirmDialog, Input } from "./ui";
import { WorkConnectorAsk } from "./WorkConnectorAsk";
import "./workConnector.css";
import {
  chooseWorkProject,
  disableWorkConnector,
  enableWorkConnector,
  getWorkConnectorStatus,
  type LocalWorkConnector,
  type WorkAgent,
} from "./workConnector";

export function WorkConnectorSettings({ accountReady = true, accountScope }: { accountReady?: boolean; accountScope?: string }) {
  const [status, setStatus] = useState<LocalWorkConnector | null>(null);
  const [projectPath, setProjectPath] = useState("");
  const [provider, setProvider] = useState<WorkAgent>("codex");
  const [label, setLabel] = useState("Work laptop");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [openedRemoteCheck, setOpenedRemoteCheck] = useState(false);
  const [clearing, setClearing] = useState(false);
  const revision = useRef(0);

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
    setBusy(true);
    setError("");
    try {
      const chosen = await chooseWorkProject();
      if (chosen) setProjectPath(chosen);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  async function changeConnection(event: FormEvent) {
    event.preventDefault();
    if (!status || busy || (!status.enabled && !accountReady)) return;
    revision.current++;
    setBusy(true);
    setError("");
    try {
      const next = status.enabled
        ? await disableWorkConnector()
        : await enableWorkConnector({ projectPath, provider, label: label.trim() });
      setStatus(next);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      revision.current++;
      setBusy(false);
    }
  }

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
        <form onSubmit={changeConnection}>
          {status.enabled ? (
            <>
              <p><strong>{status.label}</strong> · {status.provider === "claude" ? "Claude Code" : "Codex"}</p>
              <p className="work-connector-path">{status.projectPath}</p>
              {!status.lastError && <p role="status">Ready for project questions while CoRuby is running.</p>}
              <Button type="submit" size="sm" disabled={busy}>{busy ? "Disconnecting…" : "Disconnect this project"}</Button>
            </>
          ) : (
            <>
              <p>Let your meeting laptop ask the AI on this computer questions about a project. Sign in to the same CoRuby account on both laptops.</p>
              <label>
                Laptop name
                <Input type="text" maxLength={120} value={label} disabled={busy} onChange={event => setLabel(event.target.value)} />
              </label>
              <label>
                Local AI
                <select className="ui-input" value={provider} disabled={busy} onChange={event => setProvider(event.target.value as WorkAgent)}>
                  <option value="codex">Codex</option>
                  <option value="claude">Claude Code</option>
                </select>
              </label>
              <div className="work-connector-folder">
                <Button size="sm" disabled={busy} onClick={() => void chooseProject()}>Choose project folder</Button>
                {projectPath && <span className="work-connector-path">{projectPath}</span>}
              </div>
              <p>Install and sign in to the selected AI on this laptop. It will use the project folder to answer questions. Keep CoRuby open and this laptop awake during the meeting.</p>
              {!accountReady && <p role="status">Sign in under Settings → Account to connect this laptop.</p>}
              <Button type="submit" size="sm" variant="primary" disabled={busy || !accountReady || !projectPath || !label.trim()}>{busy ? "Working…" : "Connect this project"}</Button>
            </>
          )}
        </form>
      )}
      {accountReady && (
        <details className="feature-disclosure" onToggle={event => {
          if (event.currentTarget.open) setOpenedRemoteCheck(true);
        }}>
          <summary>Manage connected projects</summary>
          {openedRemoteCheck && <WorkConnectorAsk accountScope={accountScope} manageConnections />}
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
