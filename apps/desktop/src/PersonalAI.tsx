import { useCallback, useEffect, useId, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Badge, Banner, Button, Card, Dialog, EmptyState, Field, Input, Select, SkeletonList, Textarea } from "./ui";
import { Icon } from "./ui/Icon";
import { WorkSyncSetup, type WorkSyncConnectionSetup } from "./WorkSyncSetup";
import "./feature-pages.css";
type Item = { id: string; text: string; provenance: string; source_ids: string[] };
type Brief = { title: string; prepared_at: string; items: Item[]; sources: { id: string; title: string; url?: string; attribution: string; source_date?: string }[]; coverage_gaps: string[] };
type Request = { id: string; scope: { title: string; questions?: string[]; date_from?: string; date_to?: string }; request_revision: number; active_version_id: string | null; active_brief?: { id: string; brief: Brief; origin: string }; expected_brief_format?: Record<string, unknown>; instructions?: string };
const api = <T,>(method: string, path: string, body?: unknown) => invoke<T>("api_call", { method, path: `/personal-ai${path}`, body: body ?? null });
const today = () => new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0,10);
const preparedDate = (value: string) => { const date = new Date(value); return Number.isNaN(date.getTime()) ? value : date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }); };
const scopeLabels: Record<string, string> = {
  "context:read": "Read requests",
  "context:publish": "Publish briefs",
  "work:read": "Read company context",
  "work:write": "Add and update company facts",
  "work:documents": "Upload company documents",
};
type Grant = { id: string; client_id: string; scope: string; expires_at: number };
export type SessionMcpContext = { kind: "profile" | "application" | "company"; id?: string; label?: string; work: boolean };

function useAIConnections(enabled: boolean) {
  const revision = useRef(0);
  const mounted = useRef(false);
  const [connections, setConnections] = useState<Grant[]>([]);
  const [setup, setSetup] = useState<WorkSyncConnectionSetup | null>(null);
  const [connectionsState, setConnectionsState] = useState<"loading" | "ready" | "failed">("loading");
  const loadConnections = useCallback(async () => {
    const current = ++revision.current;
    setConnectionsState("loading");
    try {
      const result = await api<{ connections: Grant[]; setup?: WorkSyncConnectionSetup }>("GET", "/oauth/connections");
      if (!Array.isArray(result.connections)) throw new Error("Invalid MCP connection response");
      if (mounted.current && current === revision.current) {
        setConnections(result.connections);
        setSetup(result.setup ?? null);
        setConnectionsState("ready");
      }
    } catch (e) {
      if (mounted.current && current === revision.current) setConnectionsState("failed");
      throw e;
    }
  }, []);
  useEffect(() => {
    mounted.current = true;
    if (enabled) void loadConnections().catch(() => {});
    return () => { mounted.current = false; revision.current++; };
  }, [enabled, loadConnections]);
  const disconnect = async (id: string) => {
    revision.current++;
    await api("DELETE", `/oauth/connections/${encodeURIComponent(id)}`);
    if (!mounted.current) return;
    setConnections(grants => grants.filter(grant => grant.id !== id));
    await loadConnections();
  };
  return { connections, setup, connectionsState, loadConnections, disconnect };
}

type CompanyAIProps = { companyName?: string; companyId?: string; onOpenWorkLaptop?: () => void; onOpenMcp?: (context: SessionMcpContext, trigger: HTMLButtonElement) => void };

export function PersonalAI({ companyName, companyId, sessionContext, onOpenMcp, onOpenWorkLaptop }: CompanyAIProps & { sessionContext?: SessionMcpContext } = {}) {
  if (sessionContext) return <BriefWorkspace sessionContext={sessionContext} />;
  return <WorkAiHome key={companyId ?? "profile"} companyName={companyName} companyId={companyId} onOpenMcp={onOpenMcp} onOpenWorkLaptop={onOpenWorkLaptop} />;
}

function WorkAiHome({ companyName, companyId, onOpenMcp, onOpenWorkLaptop }: CompanyAIProps) {
  const [panel, setPanel] = useState<"sync" | "briefs" | null>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  const { setup, connectionsState, loadConnections } = useAIConnections(panel === "sync");
  const context: SessionMcpContext = companyId
    ? { kind: "company", id: companyId, label: companyName, work: true }
    : { kind: "profile", work: true };
  const show = (next: "sync" | "briefs", trigger: HTMLButtonElement) => {
    opener.current = trigger;
    setPanel(next);
  };
  const close = (open: boolean) => {
    if (open) return;
    setPanel(null);
    requestAnimationFrame(() => opener.current?.focus({ preventScroll: true }));
  };
  return <div className="work-ai-home">
    <div className="work-ai-actions" role="group" aria-label="AI tools">
      {onOpenWorkLaptop && <button type="button" className="work-ai-action" onClick={onOpenWorkLaptop}>
        <span className="work-ai-mark work-ai-connect"><Icon name="monitor" size={22} /></span><strong>Connect a work laptop</strong><Icon name="chevronRight" size={15} />
      </button>}
      {onOpenMcp && <button type="button" className="work-ai-action" onClick={e => onOpenMcp(context, e.currentTarget)}>
        <span className="work-ai-mark work-ai-connect"><McpPlugIcon size={22} /></span><strong>Connect MCP</strong><Icon name="chevronRight" size={15} />
      </button>}
      {companyId && <button type="button" className="work-ai-action" onClick={e => show("sync", e.currentTarget)}>
        <span className="work-ai-mark work-ai-sync"><Icon name="repeat" size={22} /></span><strong>Sync company context</strong><Icon name="chevronRight" size={15} />
      </button>}
      <button type="button" className="work-ai-action" onClick={e => show("briefs", e.currentTarget)}>
        <span className="work-ai-mark work-ai-brief"><Icon name="notebook" size={22} /></span><strong>Private briefs</strong><Icon name="chevronRight" size={15} />
      </button>
    </div>
    {(panel === "sync" || panel === "briefs") && <Dialog open onOpenChange={close} size="md"
      title={panel === "sync" ? "Sync company context" : "Private briefs"}
      footer={<Button onClick={() => close(false)}>Done</Button>}>
      {panel === "sync"
        ? <WorkSyncSetup companyName={companyName} companyId={companyId} setup={setup} state={connectionsState} retry={() => void loadConnections().catch(() => {})} />
        : <div className="session-mcp-brief work-private-briefs"><BriefWorkspace sessionContext={context} startWithList /></div>}
    </Dialog>}
  </div>;
}

function BriefWorkspace({ sessionContext, startWithList = false }: { sessionContext: SessionMcpContext; startWithList?: boolean }) {
  const alive = useRef(true); const viewRevision = useRef(0);
  useEffect(() => { alive.current = true; return () => { alive.current = false; viewRevision.current++; }; }, []);
  const operation = useRef(false);
  const importAttempt = useRef<{ fingerprint: string; key: string } | null>(null);
  const [requests, setRequests] = useState<Request[]>([]);
  const [requestsLoaded, setRequestsLoaded] = useState(false);
  const [selected, setSelected] = useState<Request | null>(null);
  const [creating, setCreating] = useState(!startWithList);
  const [title, setTitle] = useState(sessionContext.work ? "Work session preparation" : "Interview preparation");
  const [question, setQuestion] = useState(!sessionContext.work
    ? "Summarize relevant experience and examples for this interview, with sources and any gaps."
    : "Summarize recent progress, decisions, blockers and next steps with sources and coverage gaps.");
  const [from, setFrom] = useState(today()); const [to, setTo] = useState(today());
  const [kind, setKind] = useState<string>(sessionContext?.kind ?? "profile");
  const [target, setTarget] = useState(sessionContext?.id ?? "");
  const [options, setOptions] = useState<{id:string;label:string}[]>(() =>
    sessionContext?.id && sessionContext.label ? [{ id:sessionContext.id, label:sessionContext.label }] : []);
  const [paste, setPaste] = useState(""); const [handoff, setHandoff] = useState("");
  const [error, setError] = useState<string | null>(null); const [busy, setBusy] = useState(false);
  const reload = async () => { const result = await api<{ requests: Request[] }>("GET", "/requests"); if (alive.current) { setRequests(result.requests); setRequestsLoaded(true); } };
  useEffect(() => { void reload().catch(e => { if (alive.current) { setRequestsLoaded(true); setError(String(e)); } }); }, []);
  useEffect(() => {
    let active = true;
    if (kind !== "profile") invoke<{options:{id:string;label:string}[]}>("api_call", { method: "GET", path: `/ask/context-options?kind=${kind}`, body: null })
      .then(result => {
        if (!active) return;
        // The selected session target can be outside the first page of the searchable catalog.
        const initial = sessionContext?.kind === kind && sessionContext.id && sessionContext.label
          ? { id:sessionContext.id, label:sessionContext.label } : null;
        setOptions(initial && !result.options.some(option => option.id === initial.id) ? [initial, ...result.options] : result.options);
      }).catch(e => { if(active) setError(String(e)); });
    return () => { active = false; };
  }, [kind, sessionContext?.kind, sessionContext?.id, sessionContext?.label]);
  const run = async (work: () => Promise<void>) => { if (operation.current) return; operation.current = true; setBusy(true); setError(null); try { await work(); await reload(); } catch(e) { setError(String(e)); } finally { operation.current = false; setBusy(false); } };
  const view = async (id: string, handoffText = "") => { const revision = ++viewRevision.current; const result = await api<Request>("GET", `/requests/${id}`); if(!alive.current || revision !== viewRevision.current) return; setSelected(result); setPaste(""); setHandoff(handoffText); };
  const requestText = (r: Request) => `Prepare context for CoRuby from this conversation and other sources you actually have permission to access. Do not assume access to other chats or memory. Preserve stable item IDs on refresh and state coverage gaps.

If connected, call get_context_request with request_id "${r.id}" for current scope and revision, then publish_context_brief with that request_id, request_revision and a unique idempotency_key.

If the tools are unavailable, return only brief JSON matching the schema below for manual import, without the publication envelope.

Preparation request:
${JSON.stringify({ request_id:r.id, request_revision:r.request_revision, scope:r.scope, instructions:r.instructions, expected_brief_format:r.expected_brief_format }, null, 2)}`;
  const prepareRefresh = async (request: Request) => {
    const revision = ++viewRevision.current;
    setSelected(request);
    setPaste("");
    setHandoff("");
    const updated = await api<Request>("POST", `/requests/${request.id}/refresh`, { expected_revision: request.request_revision });
    if (alive.current && revision === viewRevision.current) await view(updated.id, requestText(updated));
  };
  const importBrief = async () => {
    if (!selected) return;
    const raw = paste.trim().replace(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/, "$1");
    const brief: unknown = JSON.parse(raw);
    if (new TextEncoder().encode(JSON.stringify(brief)).length > 32768) throw new Error("Brief must be at most 32 KiB. Ask your AI for a shorter brief.");
    const fingerprint = JSON.stringify([selected.id, selected.request_revision, brief]);
    if (importAttempt.current?.fingerprint !== fingerprint) importAttempt.current = { fingerprint, key:crypto.randomUUID() };
    await api("POST", `/requests/${selected.id}/publish`, { request_revision:selected.request_revision, idempotency_key:importAttempt.current.key, brief });
    await view(selected.id);
  };
  return <section className="personal-ai-workspace feature-page">
    <div className="session-mcp-brief-tools">
      {creating && requests.length > 0 && <Button size="sm" variant="ghost" onClick={() => setCreating(false)}>View saved briefs</Button>}
      {!creating && !selected && requests.length > 0 && <Button size="sm" onClick={() => setCreating(true)}>New brief</Button>}
    </div>
    {error && <Banner tone="danger" title="Could not complete the request">{error}</Banner>}
    {creating && <Card className="personal-ai-create" title="Preparation request">
      <div className="personal-ai-form">
        <Field label="Title"><Input value={title} maxLength={200} onChange={e => setTitle(e.target.value)} placeholder="For example, Friday team meeting" /></Field>
        <Field label="Context"><Select value={kind} onChange={e => {
          if (e.target.value === kind) return;
          setKind(e.target.value); setTarget(""); setOptions([]);
        }}><option value="profile">Current profile</option><option value="company">Company</option><option value="application">Application</option></Select></Field>
        {kind !== "profile" && <Field label="Selected context"><Select value={target} onChange={e => setTarget(e.target.value)}><option value="">Choose context</option>{options.map(o => <option key={o.id} value={o.id}>{o.label}</option>)}</Select></Field>}
        <Field label="Preparation question" className="personal-ai-question"><Textarea value={question} onChange={e => setQuestion(e.target.value)} rows={3} /></Field>
        <Field label="From"><Input type="date" value={from} onChange={e => setFrom(e.target.value)} /></Field>
        <Field label="Through" error={from && to && from > to ? "Choose a date on or after the start date." : null}><Input type="date" min={from} value={to} onChange={e => setTo(e.target.value)} /></Field>
      </div>
      <div className="feature-card-footer"><span className="ui-field-hint">You can review the request before sharing it.</span><Button variant="primary" loading={busy} disabled={!title.trim() || !question.trim() || !from || !to || from > to || (kind !== "profile" && !target)} onClick={() => void run(async () => { const r = await api<Request>("POST", "/requests", { title, questions:[question], purpose:"call", date_from:from, date_to:to, ...(kind === "company" ? { employer_id:target } : kind === "application" ? { job_id:target } : {}) }); setSelected(r); setHandoff(requestText(r)); setCreating(false); })}>Create request</Button></div>
    </Card>}
    {!requestsLoaded ? <SkeletonList rows={2} label="Loading preparation requests" /> : requests.length === 0 && !creating && !error ? <EmptyState title="No private briefs yet" action={<Button onClick={() => setCreating(true)}>Prepare a brief</Button>} /> : null}
    {!!requests.length && (!creating && !selected) && <div className="personal-ai-requests" aria-label="Preparation requests">{requests.map(r => <div key={r.id} className="personal-ai-request">
      <div className="personal-ai-request-title"><h3>{r.scope.title}</h3><p>{r.active_brief ? `${preparedDate(r.active_brief.brief.prepared_at)} · ${r.active_brief.brief.sources.length} sources` : "Share the request with your AI to prepare a brief."}</p></div>
      <Badge tone={r.active_brief ? "success" : "neutral"}>{r.active_brief ? "Brief ready" : "Awaiting brief"}</Badge>
      <div className="personal-ai-request-actions"><Button size="sm" disabled={busy} onClick={() => void run(() => view(r.id))}>View</Button><Button size="sm" variant="ghost" disabled={busy} onClick={() => void run(() => prepareRefresh(r))}>Prepare refresh request</Button><Button size="sm" variant="danger-ghost" disabled={busy} onClick={() => void run(async () => { await api("DELETE", `/requests/${r.id}`); setHandoff(""); })}>Remove</Button></div>
    </div>)}</div>}
    {handoff && <Card className="personal-ai-handoff" title="Send this request to your AI" actions={<Button size="sm" onClick={() => void navigator.clipboard.writeText(handoff).catch(() => setError("Select and copy the request above."))}>Copy request</Button>}><p className="ui-field-hint">Paste this into your AI conversation. A connected AI can publish the brief directly; otherwise, paste its brief back below.</p><Field label="Request to run in your AI"><Textarea readOnly value={handoff} rows={5} /></Field></Card>}
    {selected && <Card className="personal-ai-brief" title={selected.scope.title} actions={<><Button size="sm" onClick={() => { viewRevision.current++; setSelected(null); setHandoff(""); }}>Close brief</Button><Button size="sm" variant="ghost" disabled={busy} onClick={() => void run(() => view(selected.id))}>Refresh brief</Button></>}>
      {selected.active_brief ? <>
        <p className="feature-footnote">Prepared {preparedDate(selected.active_brief.brief.prepared_at)} · {selected.active_brief.origin === "paste" ? "Pasted from your AI" : selected.active_brief.origin === "correction" ? "Your correction" : "Published through MCP"}</p>
        <div className="personal-ai-items">{selected.active_brief.brief.items.map(item => <BriefItem key={`${selected.active_version_id}:${item.id}`} item={item} busy={busy} onSave={text => void run(async () => { await api("PATCH", `/requests/${selected.id}/items/${item.id}`, { expected_version_id:selected.active_version_id, text }); await view(selected.id); })} />)}</div>
        {!!selected.active_brief.brief.sources.length && <details className="feature-disclosure"><summary>Sources ({selected.active_brief.brief.sources.length})</summary><ul className="personal-ai-sources">{selected.active_brief.brief.sources.map(s => <li key={s.id}>{s.url && /^https?:\/\//i.test(s.url) ? <a href={s.url} target="_blank" rel="noopener noreferrer">{s.title}</a> : s.title}<span>{s.attribution}{s.source_date ? ` · ${s.source_date}` : ""}</span></li>)}</ul></details>}
        {!!selected.active_brief.brief.coverage_gaps.length && <div className="personal-ai-gaps"><h3>What this brief does not cover</h3><ul>{selected.active_brief.brief.coverage_gaps.map((gap,i) => <li key={i}>{gap}</li>)}</ul></div>}
      </> : <p className="ui-text-2">This request is ready to share. Copy it to your AI, then import the brief it prepares.</p>}
      <details className="feature-disclosure personal-ai-import"><summary>Paste a brief from your AI</summary><Field label="Brief JSON"><Textarea value={paste} maxLength={32768} rows={6} onChange={e => setPaste(e.target.value)} placeholder="Paste the brief JSON returned by your AI" /></Field><Button variant="primary" loading={busy} disabled={!paste.trim()} onClick={() => void run(importBrief)}>Import pasted brief</Button><p className="ui-field-hint">Pasted briefs are checked before import. Review their sources and dates before using them.</p></details>
      <Button size="sm" onClick={() => setHandoff(requestText(selected))}>Show AI request</Button>
    </Card>}
  </section>;
}
type McpPage = { kind: "clients" | "brief" };
type McpWorkspaceProps = { context?: SessionMcpContext; onBackToWork?: () => void; onOpenWorkLaptop?: () => void };
const profileContext: SessionMcpContext = { kind: "profile", work: false };

const mcpProviders = [
  { id: "claude", name: "Claude", url: "https://claude.ai/customize/connectors",
    instructions: "Add CoRuby as a custom connector. Choose your own OAuth client and enter the client ID below." },
  { id: "chatgpt", name: "ChatGPT", url: "https://chatgpt.com/plugins",
    instructions: "In Plugins, add a custom MCP server. Enter the server URL and select OAuth with the client ID below." },
  { id: "gemini", name: "Gemini", url: "https://gemini.google.com/apps",
    instructions: "In Connected Apps, add a custom app. Paste the server URL and enter the client ID under Advanced features." },
] as const;

function clientName(id: string) {
  return mcpProviders.find(provider => provider.id === id)?.name ?? (id === "codex-desktop" ? "Codex" : id);
}

export function McpPlugIcon({ size = 22 }: { size?: number }) {
  return <Icon name="plug" size={size}/>;
}

function ClientMark({ id }: { id: string }) {
  const provider = mcpProviders.find(value => value.id === id);
  if (provider) return <span className={"mcp-mark mcp-mark-" + provider.id} aria-hidden="true" />;
  return <span className="mcp-mark mcp-mark-generic"><McpPlugIcon size={23}/></span>;
}

function McpClientDisclosure({ id, endpoint, registered, grants, state, expanded, revoking, onToggle, onRevoke }: {
  id: string; endpoint: string; registered: boolean; grants: Grant[]; state: ReturnType<typeof useAIConnections>["connectionsState"];
  expanded: boolean; revoking: string | null; onToggle: () => void; onRevoke: (grantId: string) => void;
}) {
  const panelId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const name = id ? clientName(id) : "Server details";
  const connected = grants.length > 0;
  const available = registered || connected;
  const status = state === "failed" ? "Status unavailable" : state === "loading" ? "Checking…" : connected ? "Connected" : registered ? "Not connected" : "Workspace setup required";
  const label = connected ? name + " connections" : id ? "Set up " + name : "View server details";
  const guide = registered ? <McpClientSetup clientId={id} endpoint={endpoint}/> : null;
  return <div className="mcp-client-item">
    <button type="button" ref={trigger} className="mcp-client-row" disabled={!available} aria-label={label}
      aria-description={id ? status : undefined} aria-expanded={expanded && available} aria-controls={available ? panelId : undefined} onClick={onToggle}>
      <ClientMark id={id}/><span className="mcp-row-text"><strong>{name}</strong></span>
      <span className={"mcp-client-status" + (connected && state === "ready" ? " mcp-connected" : "")}>{connected && state === "ready" && <Icon name="check" size={13}/>}
        {id && <span>{status}</span>}{available && <span className="mcp-disclosure-arrow"><Icon name="chevronRight" size={15}/></span>}
      </span>
    </button>
    {available && <div id={panelId} role="region" aria-label={connected ? name + " permissions" : id ? name + " setup" : name} className="mcp-inline-panel" data-open={expanded}
      aria-hidden={!expanded} inert={!expanded || undefined}>
      <div className="mcp-inline-clip"><div className="mcp-inline-content">
        {connected && <div className="mcp-inline-grants">
          <h3>Permissions</h3>
          {grants.map(grant => <div className="mcp-inline-grant" key={grant.id}>
            <div><p>{grant.scope.split(" ").filter(Boolean).map(scope => scopeLabels[scope] ?? scope).join(" · ")}</p>
              <small>Expires {preparedDate(new Date(grant.expires_at * 1000).toISOString())}</small></div>
            <Button size="sm" variant="danger-ghost" loading={revoking === grant.id} disabled={revoking !== null || state !== "ready"}
              aria-label={"Disconnect " + name} onClick={() => { trigger.current?.focus({ preventScroll: true }); onRevoke(grant.id); }}>Disconnect</Button>
          </div>)}
        </div>}
        {connected && guide ? <details className="mcp-connected-guide"><summary>Setup instructions</summary>{guide}</details> : guide}
      </div></div>
    </div>}
  </div>;
}

export function McpWorkspace({ context = profileContext, onBackToWork, onOpenWorkLaptop }: McpWorkspaceProps = {}) {
  const { setup, connections, connectionsState, loadConnections, disconnect } = useAIConnections(true);
  const [page, setPage] = useState<McpPage>({ kind: "clients" });
  const [openClient, setOpenClient] = useState<string | null>(null);
  const [briefEntry, setBriefEntry] = useState<"prepare" | "saved" | null>(null);
  const [grantError, setGrantError] = useState("");
  const [revoking, setRevoking] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const pending = useRef(false);
  const opener = useRef<HTMLButtonElement | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const refreshButton = useRef<HTMLButtonElement>(null);
  const navigated = useRef(false);
  const endpoint = setup?.available ? setup.endpoint : null;
  const ids = setup?.client_ids ?? [];
  const clientIds = [...new Set([...mcpProviders.map(provider => provider.id), ...ids, ...connections.map(grant => grant.client_id)])];
  const listAvailable = Boolean(endpoint && ids.length) || connections.length > 0;
  const clientRow = (id: string) => <McpClientDisclosure key={id} id={id} endpoint={endpoint ?? ""}
    registered={Boolean(endpoint) && (!id || ids.includes(id))} grants={connections.filter(grant => grant.client_id === id)}
    state={connectionsState} expanded={openClient === id} revoking={revoking} onRevoke={grantId => void revoke(grantId)}
    onToggle={() => setOpenClient(current => current === id ? null : id)}/>;
  const showPage = (next: McpPage, trigger?: HTMLButtonElement) => {
    if (trigger) opener.current = trigger;
    setOpenClient(null);
    navigated.current = true;
    setPage(next);
  };
  useEffect(() => {
    if (!navigated.current) return;
    const body = heading.current?.closest(".shell-content");
    if (body) body.scrollTop = 0;
    const target = page.kind === "clients" ? (opener.current?.isConnected ? opener.current : refreshButton.current) : heading.current;
    target?.focus({ preventScroll: true });
  }, [page]);
  const refresh = () => {
    if (refreshing || pending.current) return;
    setRefreshing(true);
    setGrantError("");
    void loadConnections().catch(() => {}).finally(() => setRefreshing(false));
  };
  const revoke = async (id: string) => {
    if (pending.current) return;
    pending.current = true;
    setRevoking(id);
    setGrantError("");
    try {
      await disconnect(id);
      if (document.activeElement === document.body) refreshButton.current?.focus({ preventScroll: true });
    }
    catch (error) { setGrantError(String(error)); }
    finally { pending.current = false; setRevoking(null); }
  };
  const openBrief = (entry: "prepare" | "saved", trigger: HTMLButtonElement) => {
    setBriefEntry(entry);
    showPage({ kind: "brief" }, trigger);
  };
  const title = page.kind === "brief" ? "Private briefs" : "AI clients";
  return <section className="mcp-workspace" aria-label="MCP" data-mcp-view={page.kind}>
    {(page.kind !== "clients" || onBackToWork) && <button type="button" className="mcp-page-back"
      onClick={() => page.kind === "clients" ? onBackToWork?.() : showPage({ kind: "clients" })}>
      <Icon name="chevronRight" size={15}/>{page.kind === "clients" ? "Back to Work" : "Back to AI clients"}
    </button>}
    <header className="mcp-section-head">
      <h1 tabIndex={-1} ref={heading}>{title}</h1>
      {page.kind === "clients" && <button type="button" ref={refreshButton} className="mcp-refresh-button" aria-label="Refresh connections" title="Refresh connections"
        aria-disabled={refreshing || revoking !== null} onClick={refresh}>
        <Icon name="refresh" size={16}/>
      </button>}
    </header>
      <div hidden={page.kind !== "clients"} className="mcp-chooser">
        {connectionsState === "loading" && !listAvailable && <p className="mcp-notice" role="status">Loading AI clients…</p>}
        {connectionsState === "failed" && <div className="mcp-notice"><p role="alert">Couldn’t load MCP connection details.</p><Button size="sm" onClick={refresh}>Retry setup</Button></div>}
        {listAvailable && <div className="mcp-client-list" aria-label="AI clients" aria-busy={connectionsState === "loading"}>{clientIds.map(clientRow)}</div>}
        {grantError && <p className="ui-field-error" role="alert">{grantError}</p>}
        {connectionsState === "ready" && (!endpoint || ids.length === 0) && <div className="mcp-notice" role="status">
              <strong>{endpoint ? "No AI clients registered" : "MCP setup unavailable"}</strong>
              <p>{setup ? "Your administrator can enable OAuth and register an AI client. You can still prepare a brief using copy and paste." : "Update your CoRuby server to connect an AI client. You can still prepare a brief using copy and paste."}</p>
              {endpoint && <div className="mcp-client-list">{clientRow("")}</div>}
            </div>}
        {onOpenWorkLaptop && <section className="mcp-private-briefs" aria-label="Project AI">
          <h2>Project AI</h2>
          <button type="button" className="mcp-brief-entry" onClick={onOpenWorkLaptop}>
            <span className="mcp-brief-icon"><Icon name="monitor" size={18}/></span>
            <span className="mcp-row-text"><strong>Connect a work laptop</strong></span><Icon name="chevronRight" size={15}/>
          </button>
        </section>}
        <section className="mcp-private-briefs" aria-label="Private briefs" data-tour="mcp-briefs">
          <h2>Private briefs</h2>
          <div className="mcp-brief-actions">
            <button type="button" className="mcp-brief-entry" onClick={e => openBrief("prepare", e.currentTarget)}>
              <span className="mcp-brief-icon"><Icon name="edit" size={18}/></span><span className="mcp-row-text"><strong>Prepare a brief</strong></span><Icon name="chevronRight" size={15}/>
            </button>
            <button type="button" className="mcp-brief-entry" onClick={e => openBrief("saved", e.currentTarget)}>
              <span className="mcp-brief-icon"><Icon name="notebook" size={18}/></span><span className="mcp-row-text"><strong>Saved briefs</strong></span><Icon name="chevronRight" size={15}/>
            </button>
          </div>
        </section>
      </div>
      {briefEntry && <div hidden={page.kind !== "brief"} className="session-mcp-brief"><BriefWorkspace key={[context.kind, context.id, context.work, briefEntry].join(":")} sessionContext={context} startWithList={briefEntry === "saved"}/></div>}
  </section>;
}

function McpClientSetup({ clientId, endpoint }: { clientId: string; endpoint: string }) {
  const provider = mcpProviders.find(value => value.id === clientId);
  return <div className="mcp-guide">
    <div className="mcp-guide-step"><span className="mcp-step-mark"><Icon name="plug" size={16}/></span><div>
      <h3>{provider ? "Add CoRuby to " + provider.name : "Add the CoRuby server"}</h3>
      <p>{provider?.instructions ?? (clientId === "codex-desktop" ? "Use codex mcp add with the server URL and --oauth-client-id." : "Add the server using Streamable HTTP and OAuth.")}</p>
      {provider && <a href={provider.url} target="_blank" rel="noopener noreferrer">Open {provider.name} <Icon name="externalLink" size={13}/></a>}
      <div className="mcp-values">
        <McpCopyField label="MCP server URL" copyLabel="Copy server URL" value={endpoint}/>
        {clientId && <McpCopyField label="Client ID" copyLabel="Copy client ID" value={clientId}/>}
      </div>
    </div></div>
    <div className="mcp-guide-step"><span className="mcp-step-mark"><Icon name="shield" size={16}/></span><div>
      <h3>Approve access</h3>
      <p>Sign in to CoRuby and review the requested permissions.</p>
    </div></div>
  </div>;
}

function McpCopyField({ label, copyLabel, value }: { label: string; copyLabel: string; value: string }) {
  const [status, setStatus] = useState<"idle" | "copied" | "manual">("idle");
  const input = useRef<HTMLInputElement>(null);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setStatus("copied");
    } catch {
      input.current?.focus();
      input.current?.select();
      setStatus("manual");
    }
  };
  return <div className="mcp-value">
    <label><span>{label}</span><input ref={input} readOnly value={value} onFocus={e => e.target.select()}/></label>
    <button type="button" className="mcp-copy" aria-label={copyLabel} title={status === "copied" ? "Copied" : copyLabel} onClick={() => void copy()}>
      <Icon name={status === "copied" ? "check" : "copy"} size={17}/>
    </button>
    <span className={status === "manual" ? "mcp-copy-help" : "ui-visually-hidden"} role="status">{status === "copied" ? label + " copied." : status === "manual" ? "Press Ctrl+C or ⌘C to copy the selected value." : ""}</span>
  </div>;
}

function BriefItem({item,busy,onSave}:{item:Item;busy:boolean;onSave:(text:string|null)=>void}) {
  const [text,setText]=useState(item.text);
  return <div className="personal-ai-item"><div className="personal-ai-item-meta"><span>{item.provenance.replace(/_/g, " ")}</span><span>{item.source_ids.length ? `${item.source_ids.length} linked source${item.source_ids.length === 1 ? "" : "s"}` : "No linked source"}</span></div><Textarea aria-label="Brief item" dir="auto" maxLength={1200} value={text} rows={3} onChange={e=>setText(e.target.value)} /><div className="ui-row-inline"><Button size="sm" disabled={busy || text===item.text || !text.trim()} onClick={()=>onSave(text)}>Save correction</Button><Button size="sm" variant="danger-ghost" disabled={busy} onClick={()=>onSave(null)}>Remove item</Button></div></div>;
}
