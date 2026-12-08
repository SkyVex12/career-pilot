import { useEffect, useRef, useState } from "react";
import { listMcpProfiles, mcpConfiguration, saveMcpProfiles, type McpClient, type McpProfile } from "./agentMcpProfiles";
import { copyText } from "./follow";
import { Button, ConfirmDialog, Field, Input, Select, Textarea } from "./ui";
import { Icon } from "./ui/Icon";
import "./agentMcpServers.css";

const empty = { original: "", name: "", transport: "http" as McpProfile["transport"], url: "", tokenEnv: "", command: "", args: "" };
function edit(profile: McpProfile) {
  return profile.transport === "http" ? { ...empty, original: profile.name, name: profile.name, url: profile.url, tokenEnv: profile.token_env ?? "" }
    : { ...empty, original: profile.name, name: profile.name, transport: profile.transport, command: profile.command, args: JSON.stringify(profile.args, null, 2) };
}
function fromForm(form: typeof empty): McpProfile {
  const name = form.name.trim();
  if (!/^[\w-]{1,128}$/.test(name)) throw new Error("Use letters, numbers, underscores or hyphens for the server name.");
  if (form.transport === "stdio") {
    if (!form.command.trim()) throw new Error("Enter an executable name or path.");
    let args: unknown;
    try { args = JSON.parse(form.args.trim() || "[]"); } catch { throw new Error("Enter arguments as a JSON array of strings."); }
    if (!Array.isArray(args) || !args.every(arg => typeof arg === "string")) throw new Error("Enter arguments as a JSON array of strings.");
    return { name, transport: "stdio", command: form.command.trim(), args };
  }
  if (form.tokenEnv.trim() && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(form.tokenEnv.trim())) throw new Error("Enter an environment variable name such as DOCS_TOKEN.");
  return { name, transport: "http", url: form.url.trim(), token_env: form.tokenEnv.trim() || null };
}

export function AgentMcpServers() {
  const [profiles, setProfiles] = useState<McpProfile[]>([]);
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [selected, setSelected] = useState("");
  const [form, setForm] = useState<typeof empty | null>(null);
  const [client, setClient] = useState<McpClient>("claude");
  const [removing, setRemoving] = useState<McpProfile | null>(null);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  useEffect(() => {
    let current = true;
    setLoading(true); setError("");
    listMcpProfiles().then(list => {
      if (!current) return;
      setProfiles(list); setLoaded(true);
      setSelected(name => list.some(item => item.name === name) ? name : list[0]?.name ?? "");
    }).catch(cause => { if (current) { setLoaded(false); setError(String(cause)); } })
      .finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [refresh]);
  const profile = profiles.find(item => item.name === selected);
  function begin(next: typeof empty) { setForm(next); setMessage(""); setError(""); }
  async function persist(next: McpProfile[], name: string) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true); setError(""); setMessage("");
    try {
      await saveMcpProfiles(profiles, next);
      setProfiles(next); setSelected(name); setForm(null); setRemoving(null); setMessage("Saved on this computer.");
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); setRemoving(null); }
    finally { inFlight.current = false; setBusy(false); }
  }
  function submit() {
    if (!form) return;
    try {
      const next = fromForm(form);
      if (profiles.some(item => item.name !== form.original && item.name.toLowerCase() === next.name.toLowerCase())) throw new Error("Choose a unique server name.");
      const list = profiles.filter(item => item.name !== form.original);
      void persist([...list, next].sort((a, b) => a.name.localeCompare(b.name)), next.name);
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  }
  function remove(profile: McpProfile) {
    const next = profiles.filter(item => item.name !== profile.name);
    return persist(next, next[0]?.name ?? "");
  }
  const config = profile ? mcpConfiguration(profile, client) : "";
  return <section className="agent-mcp-servers" aria-labelledby="agent-mcp-title">
    <header className="agent-mcp-heading"><div><h2 id="agent-mcp-title">Custom MCP servers</h2>
      <p>Save a server on this computer and copy its connection settings into your agent.</p></div>
      {loaded && !form && <Button size="sm" icon={<Icon name="plus" size={15} />} onClick={() => begin({ ...empty })}>Add server</Button>}
    </header>
    {loading && <p role="status">Loading servers…</p>}
    {error && <div role="alert" className="agent-mcp-error">{error}
      <Button size="sm" variant="ghost" disabled={busy || loading} onClick={() => setRefresh(n => n + 1)}>Reload servers</Button></div>}
    {message && <p role="status" className="agent-mcp-message">{message}</p>}
    {loaded && !loading && !form && (profiles.length === 0 ? <p className="agent-mcp-empty">No custom servers yet.</p> :
      <div className="agent-mcp-editor">
        <div className="agent-mcp-selection"><Field label="Saved server"><Select value={selected} onChange={event => { setSelected(event.target.value); setMessage(""); }}>
          {profiles.map(item => <option key={item.name} value={item.name}>{item.name}</option>)}
        </Select></Field>
        {profile && <div className="agent-mcp-actions"><Button size="sm" variant="secondary" onClick={() => begin(edit(profile))}>Edit server</Button>
          <Button size="sm" variant="danger-ghost" onClick={() => setRemoving(profile)}>Remove…</Button></div>}</div>
        {profile && <div className="agent-mcp-export"><div className="agent-mcp-selection">
          <Field label="Configuration for"><Select value={client} onChange={event => { setClient(event.target.value as McpClient); setMessage(""); }}>
            <option value="claude">Claude Code</option><option value="codex">Codex</option>
          </Select></Field>
          <Button size="sm" variant="secondary" icon={<Icon name="copy" size={14} />} onClick={async () =>
            setMessage(await copyText(config) ? "Copied configuration." : "Select the configuration below to copy it.")}>Copy configuration</Button>
        </div>
        <p>Merge this server entry into <code>{client === "claude" ? ".mcp.json" : "~/.codex/config.toml"}</code>{client === "claude" ? " in your project." : "."}
          {profile.transport === "http" && !profile.token_env ? " Sign in through your client if the server requires it." : ""}</p>
        <pre tabIndex={0} aria-label="Client configuration"><code>{config}</code></pre></div>}
      </div>)}
    {form && <form className="agent-mcp-form" onSubmit={event => { event.preventDefault(); submit(); }}>
      <fieldset disabled={busy || !loaded || loading}><legend>{form.original ? "Edit MCP server" : "Add MCP server"}</legend>
        <div className="agent-mcp-fields"><Field label="Server name"><Input autoFocus required maxLength={128} value={form.name} placeholder="project-docs"
          onChange={e => setForm({ ...form, name: e.target.value })} /></Field>
        <Field label="Transport"><Select value={form.transport} onChange={e => setForm({ ...form, transport: e.target.value as McpProfile["transport"] })}>
          <option value="http">Remote HTTP</option><option value="stdio">Local stdio</option></Select></Field></div>
        {form.transport === "http" ? <>
          <Field label="Server URL" hint="Use HTTPS or a loopback HTTP address. Authenticate through your agent."><Input type="url" required maxLength={2048}
            value={form.url} placeholder="https://docs.example.com/mcp" onChange={e => setForm({ ...form, url: e.target.value })} /></Field>
          <Field label="Bearer token environment variable" optional hint="Enter the variable name and set its value in your agent’s environment.">
            <Input autoComplete="off" value={form.tokenEnv} placeholder="DOCS_TOKEN" onChange={e => setForm({ ...form, tokenEnv: e.target.value })} /></Field>
        </> : <>
          <Field label="Executable"><Input required value={form.command} placeholder="docs-server" onChange={e => setForm({ ...form, command: e.target.value })} /></Field>
          <Field label="Arguments" optional hint="Use a JSON array of strings. Set credentials in the agent’s environment.">
            <Textarea rows={3} value={form.args} placeholder={'["--stdio"]'} onChange={e => setForm({ ...form, args: e.target.value })} /></Field>
        </>}
        <div className="agent-mcp-actions"><Button type="submit" variant="primary" size="sm">{busy ? "Saving…" : "Save server"}</Button>
          <Button size="sm" variant="ghost" onClick={() => { setForm(null); setError(""); }}>Cancel</Button></div>
      </fieldset></form>}
    {removing && <ConfirmDialog open title={"Remove " + removing.name + "?"} confirmLabel="Remove server"
      onOpenChange={value => { if (!value && !busy) setRemoving(null); }} onConfirm={() => remove(removing)}>
      This removes the saved profile from CoRuby on this computer.
    </ConfirmDialog>}
  </section>;
}