import { useState } from "react";
import { Button, Card, Field, Input } from "./ui";

export type WorkSyncConnectionSetup = {
  endpoint: string | null;
  available: boolean;
  client_ids?: string[];
};

export function WorkSyncSetup({ companyName, companyId, setup, state, retry }: {
  companyName?: string;
  companyId?: string;
  setup: WorkSyncConnectionSetup | null;
  state: "loading" | "ready" | "failed";
  retry: () => void;
}) {
  const [copyStatus, setCopyStatus] = useState("");
  const endpoint = setup?.available ? setup.endpoint : null;
  const example = `Sync my latest work to ${companyName || "[company name]"} in CoRuby. Read the existing facts, update what changed, and save these release notes to company documents.`;
  const copy = async (value: string, label: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopyStatus(`${label} copied.`);
    } catch {
      setCopyStatus(`Select and copy the ${label.toLowerCase()}.`);
    }
  };

  return <Card title="Sync company context with your AI">
    <p>Update saved facts and add documents from your AI conversation. People with access to the selected company’s profile can see the changes in Work.</p>
    {state === "loading" && <p role="status">Checking MCP setup…</p>}
    {state === "failed" && <div className="ui-row-inline">
      <span>Couldn’t load the MCP setup.</span><Button size="sm" onClick={retry}>Retry setup</Button>
    </div>}
    {state === "ready" && (endpoint ? <>
      <Field label="MCP server URL"><Input readOnly value={endpoint} onFocus={event => event.target.select()} /></Field>
      <Button size="sm" onClick={() => void copy(endpoint, "Server URL")}>Copy server URL</Button>
      <p>Choose Streamable HTTP and OAuth in your AI client. Sign in and approve the work permissions you want to use.</p>
      {Boolean(setup?.client_ids?.length) && <p>Registered client IDs · {setup?.client_ids?.join(", ")}</p>}
      <p>Try “{example}”</p>
      {companyId && <Button size="sm" onClick={() => void copy(`${example}\nCoRuby company ID: ${companyId}`, "Sync request")}>Copy sync request</Button>}
      <span role="status">{copyStatus}</span>
      <details className="feature-disclosure"><summary>Work permissions</summary>
        <p><code>work:read</code> reads company context. <code>work:write</code> adds or updates facts. <code>work:documents</code> uploads Markdown and plain-text files. Reauthorize an existing brief-only connection to add these permissions.</p>
      </details>
    </> : <p className="ui-field-hint">{setup ? "Work sync is unavailable on this server. Your administrator can enable MCP sign-in and register your AI client." : "Update the CoRuby server to enable work sync setup."}</p>)}
  </Card>;
}
