import { useMemo, useRef, useState, type RefObject } from "react";
import { AgentIcon } from "./AgentIcon";
import { agentMarkId, catalogProviders, type AgentProfile, type AgentProvider, type CatalogEntry } from "./agentProviders";
import { Button, Dialog } from "./ui";
import { Icon } from "./ui/Icon";
import "./agentCatalog.css";

interface Props {
  entries: CatalogEntry[] | null;
  profiles?: AgentProfile[];
  defaultId?: string;
  busy: boolean;
  returnFocus: RefObject<HTMLButtonElement | null>;
  error: string;
  search: string;
  setSearch: (value: string) => void;
  install: (entry: CatalogEntry, existing?: AgentProfile) => void;
  edit: (profile: AgentProfile) => void;
  remove: (profile: AgentProfile) => void;
  makeDefault: (profile: AgentProfile) => void;
  guide: (id: string) => void;
}

const installMethod = { binary: "Verified download", npm: "Node.js package", manual: "Provider setup" };

export function AgentCatalog({ entries, profiles, defaultId, busy, returnFocus, error, search, setSearch, install, edit, remove, makeDefault, guide }: Props) {
  const lastProvider = useRef<string | null>(null);
  const [opened, setOpened] = useState<string | null>(null);
  const providers = useMemo(() => catalogProviders(entries ?? [], profiles ?? []), [entries, profiles]);
  const query = search.trim().toLowerCase();
  const visible = providers.filter(item => [item.name, ...item.searchTerms].some(term => term.toLowerCase().includes(query)));
  const isInstalled = (item: AgentProvider) => item.profiles.some(profile => profile.available);
  const installed = visible.filter(isInstalled);
  const available = visible.filter(item => !isInstalled(item));
  const unavailableCustom = profiles?.filter(profile => profile.provider === "acp" && !profile.available
    && profile.name.toLowerCase().includes(query)) ?? [];
  const selected = providers.find(provider => provider.id === opened);
  const loaded = entries !== null && profiles !== undefined;

  function installEntry(provider: AgentProvider, entry: CatalogEntry) {
    const existing = provider.profiles.find(profile => !profile.available && profile.catalog_id
      && agentMarkId(profile.catalog_id) === agentMarkId(entry.id));
    setOpened(null);
    install(entry, existing);
  }
  function installButton(provider: AgentProvider, entry: CatalogEntry, label = "Install " + provider.name) {
    return <Button className="agent-catalog-install" variant="ghost" size="sm" disabled={busy} aria-label={label} icon={<Icon name="download" size={15} />}
      onClick={event => {
        // An alternate edition can be opened within the provider detail dialog.
        // Its stable Open button remains the return point when that dialog closes.
        if (!opened) {
          lastProvider.current = provider.id;
          returnFocus.current = event.currentTarget;
        }
        installEntry(provider, entry);
      }}>Install</Button>;
  }
  function editions(provider: AgentProvider) {
    return provider.entries.filter(entry => !provider.profiles.some(profile => profile.available && profile.catalog_id
      && agentMarkId(profile.catalog_id) === agentMarkId(entry.id)));
  }
  function editionRow(provider: AgentProvider, entry: CatalogEntry) {
    return <div className="agent-edition" key={entry.id}>
      <span>{entry.name} <small>{entry.version}</small></span>
      {installButton(provider, entry, "Install " + entry.name)}
    </div>;
  }

  function section(label: string, items: AgentProvider[], ready: boolean) {
    if (!items.length) return null;
    return <section className="agent-catalog-section" aria-label={label}>
      <h2>{label}<span aria-hidden="true">{items.length}</span></h2>
      <ul className="agent-catalog-list">
        {items.map(provider => {
          const entry = provider.entries[0];
          const active = provider.profiles.filter(profile => profile.available);
          const isDefault = active.some(profile => profile.id === defaultId);
          const detail = ready ? isDefault ? "Default agent" : active.length > 1 ? active.length + " local profiles" : "On this computer"
            : entry.version + " · " + installMethod[entry.method];
          return <li key={provider.id} data-provider={provider.id}>
            <div className={"agent-catalog-card" + (isDefault ? " is-default" : "")}>
              <span className="agent-mark"><AgentIcon id={provider.mark} size={22} /></span>
              <div className="agent-catalog-identity"><strong>{provider.name}</strong><small>{detail}</small></div>
              {ready ? <Button className="agent-catalog-open" variant="ghost" size="sm" aria-label={"Open " + provider.name}
                ref={node => { if (node && lastProvider.current === provider.id) returnFocus.current = node; }}
                onClick={event => {
                  lastProvider.current = provider.id;
                  returnFocus.current = event.currentTarget;
                  setOpened(provider.id);
                }}>Open</Button> :
                installButton(provider, entry)}
            </div>
            {!ready && provider.entries.length > 1 && <details className="agent-catalog-editions">
              <summary>Other editions</summary>
              {provider.entries.slice(1).map(item => editionRow(provider, item))}
            </details>}
          </li>;
        })}
      </ul>
    </section>;
  }

  return <div className="agent-catalog">
    <label className="agent-search"><Icon name="search" size={16} /><input type="search" aria-label="Find an agent"
      placeholder="Find an agent" value={search} onChange={event => setSearch(event.target.value)} /></label>
    {!loaded && !error && <p role="status">Loading agents…</p>}
    {loaded && !visible.length && !unavailableCustom.length && <p role="status">{query ? "No agents match your search." : "No agents available."}</p>}
    {loaded && <>
      {section("Installed", installed, true)}
      {section("Available to install", available, false)}
      {unavailableCustom.length > 0 && <details className="work-connector-disclosure">
        <summary>Unavailable custom profiles</summary>
        {unavailableCustom.map(profile => <div className="agent-edition" key={profile.id}>
          <span>{profile.name}<small>Executable not found</small></span>
          <div className="agents-actions">
            <Button variant="ghost" size="sm" disabled={busy} aria-label={"Edit " + profile.name}
              onClick={event => { returnFocus.current = event.currentTarget; edit(profile); }}>Edit</Button>
            <Button variant="ghost" size="sm" disabled={busy} aria-label={"Remove " + profile.name}
              onClick={() => remove(profile)}>Remove</Button>
          </div>
        </div>)}
      </details>}
    </>}
    {selected && <Dialog open size="sm" returnFocusRef={returnFocus} title={selected.name} description="Local agent profiles on this computer."
      onOpenChange={open => { if (!open) setOpened(null); }}>
      <div className="agent-catalog-detail">
        {selected.profiles.map(profile => <div className="agent-profile-detail" key={profile.id}>
          <strong>{profile.name}</strong>
          <small>{!profile.available ? "Executable not found" : profile.id === defaultId ? "Default agent" : "Installed"}</small>
          {profile.program && <code>{profile.program}</code>}
          <div className="agents-actions">
            {profile.available && profile.id !== defaultId && <Button size="sm" disabled={busy}
              aria-label={"Set " + profile.name + " as default"} onClick={() => makeDefault(profile)}>Make default</Button>}
            {profile.provider === "acp" && <Button size="sm" disabled={busy} onClick={() => { setOpened(null); edit(profile); }}
              aria-label={"Edit " + profile.name}>Edit profile</Button>}
          </div>
        </div>)}
        {selected.entries.length > 1 && editions(selected).map(entry => editionRow(selected, entry))}
        {(selected.entries.length > 0 || selected.profiles.some(profile => profile.provider !== "acp")) &&
          <Button size="sm" variant="ghost" disabled={busy} icon={<Icon name="externalLink" size={14} />}
            onClick={() => guide(selected.profiles.find(profile => profile.provider !== "acp")?.provider ?? selected.entries[0].id)}>
            Provider guide
          </Button>}
        {error && <p role="alert" className="agents-error">{error}</p>}
      </div>
    </Dialog>}
  </div>;
}
