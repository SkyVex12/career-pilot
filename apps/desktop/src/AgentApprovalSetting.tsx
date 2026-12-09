import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Button } from "./ui";
import { getWorkConnectorStatus, setWorkConnectorAccess, type LocalWorkConnector } from "./workConnector";

export function AgentApprovalSetting({ accountScope, onProjectSettings }: {
  accountScope?: string;
  onProjectSettings: () => void;
}) {
  const hintId = useId();
  const request = useRef(0);
  const [status, setStatus] = useState<LocalWorkConnector | null>(null);
  const [busy, setBusy] = useState<"loading" | "saving" | null>(accountScope ? "loading" : null);
  const [error, setError] = useState("");

  const sync = useCallback(async (action: "loading" | "saving", read: () => Promise<LocalWorkConnector>) => {
    const stamp = ++request.current;
    setBusy(action);
    setError("");
    try {
      const next = await read();
      if (stamp === request.current) setStatus(next);
    } catch (cause) {
      if (stamp !== request.current) return;
      setStatus(null);
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (stamp === request.current) setBusy(null);
    }
  }, []);

  const load = useCallback(() => {
    if (accountScope) void sync("loading", () => getWorkConnectorStatus(accountScope));
  }, [accountScope, sync]);
  useEffect(() => {
    load();
    return () => { request.current++; };
  }, [load]);

  const connectorId = status?.enabled && status.workContext ? status.connectorId : null;
  function change(enabled: boolean) {
    if (!accountScope || !connectorId || busy) return;
    void sync("saving", () => setWorkConnectorAccess(accountScope, connectorId, "autoApprove", enabled));
  }

  let hint;
  if (!accountScope) hint = "Sign in on the computer that hosts your project to manage approvals.";
  else if (busy === "loading") hint = "Checking this computer’s project…";
  else if (busy === "saving") hint = "Saving your approval setting…";
  else if (error) hint = "Check this computer’s project connection and try again.";
  else if (!status?.enabled || !status.connectorId) hint = "Connect a project on this computer to manage its work tool approvals.";
  else if (!status.workContext) hint = "Turn on “Use work agent context” in project settings to manage approvals.";
  else {
    const project = status.projectPath?.split(/[\\/]/).filter(Boolean).pop() ?? "this project";
    hint = `Applies to ${project} on this computer. With this off, you can approve a requested read once or for the meeting.`;
  }
  return <section className="agents-chat-storage" aria-label="Work tool approvals">
    <h2>Work tool approvals</h2>
    <label>
      <input type="checkbox" checked={Boolean(connectorId && status?.autoApprove)}
        disabled={!connectorId || !!busy} aria-describedby={hintId}
        onChange={event => change(event.currentTarget.checked)} />
      Automatically approve read-only work tools
    </label>
    <p className="ui-field-hint" id={hintId} aria-live="polite">{hint}</p>
    {error && <p role="alert">{error} <Button size="sm" variant="link" onClick={load}>Try again</Button></p>}
    {accountScope && !busy && !connectorId &&
      <Button size="sm" variant="link" onClick={onProjectSettings}>Project settings</Button>}
  </section>;
}
