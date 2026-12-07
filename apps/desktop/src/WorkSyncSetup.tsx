import { useRef, useState } from "react";
import { Banner, Button, SkeletonList } from "./ui";
import { Icon } from "./ui/Icon";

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
  const [copied, setCopied] = useState(false);
  const [manualCopy, setManualCopy] = useState(false);
  const requestField = useRef<HTMLTextAreaElement>(null);
  if (state === "loading") return <SkeletonList rows={1} label="Checking work sync" />;
  if (state === "failed") return <Banner tone="danger" title="Couldn’t load work sync" action={<Button size="sm" onClick={retry}>Retry</Button>} />;
  if (!setup?.available || !setup.endpoint) return <p className="ui-text-2">{setup ? "Work sync is unavailable on this server. Your administrator can enable MCP sign-in and register a client." : "Update the CoRuby server to enable work sync."}</p>;
  if (!companyId) return <p className="ui-text-2">Choose a company to sync its context.</p>;

  const request = `Sync my latest work to ${companyName || "this company"} in CoRuby. Read the existing facts, update what changed, and save these release notes to company documents.\nCoRuby company ID: ${companyId}`;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(request);
      setCopied(true);
      setManualCopy(false);
    } catch {
      setManualCopy(true);
      requestAnimationFrame(() => { requestField.current?.focus(); requestField.current?.select(); });
    }
  };
  return <div className="work-ai-sync-body">
    <p>Paste this request into your connected AI. The updates will be visible to people with access to <strong>{companyName || "this company"}</strong>.</p>
    <textarea ref={requestField} readOnly aria-label="Company sync request" rows={4} value={request} onFocus={e => e.target.select()} />
    <div><Button variant="primary" icon={<Icon name={copied ? "check" : "copy"} size={16} />} onClick={() => void copy()}>{copied ? "Copied" : "Copy sync request"}</Button>
      <span role="status" className={manualCopy ? "ui-field-hint" : "ui-visually-hidden"}>{manualCopy ? "Copy the selected request." : copied ? "Sync request copied." : ""}</span></div>
    <details><summary><Icon name="shield" size={15} />Work permissions</summary>
      <p><code>work:read</code> reads company context. <code>work:write</code> adds and updates facts. <code>work:documents</code> uploads Markdown and plain text. Approve these permissions in your AI client to enable work sync.</p>
    </details>
  </div>;
}
