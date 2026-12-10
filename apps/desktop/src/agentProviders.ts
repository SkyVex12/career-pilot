export interface AgentProfile {
  id: string;
  name: string;
  provider: "codex" | "claude" | "acp";
  available: boolean;
  program: string | null;
  args: string[];
  catalog_id: string | null;
}

export interface CatalogEntry {
  id: string;
  name: string;
  version: string;
  source: string;
  method: "binary" | "npm" | "manual";
}

const aliases = new Map([
  ["codex", "codex-acp"],
  ["claude", "claude-acp"],
  ["opencode-v2", "opencode"],
]);

export function agentMarkId(id: string) {
  return aliases.get(id) ?? id;
}

function providerId(id: string) {
  // Kimi's legacy CLI and its successor have separate installers.
  return id === "kimi" ? "kimi-code" : agentMarkId(id);
}

function launchKey(profile: AgentProfile) {
  if (!profile.program) return null;
  const path = /^(?:[A-Za-z]:[\\/]|\\\\)/.test(profile.program)
    ? profile.program.replace(/\\/g, "/").toLowerCase()
    : profile.program;
  return JSON.stringify([path, ...profile.args]);
}

export interface AgentProvider {
  id: string;
  name: string;
  mark: string | null;
  entries: CatalogEntry[];
  profiles: AgentProfile[];
  searchTerms: string[];
}

export function catalogProviders(entries: CatalogEntry[], profiles: AgentProfile[]): AgentProvider[] {
  const providers = new Map<string, AgentProvider>();
  function get(id: string, name: string, mark: string | null) {
    const provider = providers.get(id);
    if (provider) return provider;
    const created: AgentProvider = { id, name, mark, entries: [], profiles: [], searchTerms: [] };
    providers.set(id, created);
    return created;
  }
  for (const entry of entries) {
    const id = providerId(entry.id);
    const provider = get(id, entry.name, agentMarkId(entry.id));
    provider.searchTerms.push(entry.id, entry.name);
    const index = provider.entries.findIndex(item => agentMarkId(item.id) === agentMarkId(entry.id));
    if (index < 0) provider.entries.push(entry);
    else if (entry.id === agentMarkId(entry.id)) provider.entries[index] = entry;
    if (entry.id === id) {
      provider.name = entry.name;
      provider.mark = id;
    }
  }
  // Profiles are freely renamed. Only match an unlinked profile when its
  // executable and arguments agree with a known profile on this computer.
  const knownLaunches = new Map<string, string | null>();
  for (const profile of profiles) {
    const identity = profile.catalog_id ?? (profile.provider === "acp" ? null : profile.provider);
    const key = launchKey(profile);
    if (identity && key) {
      const id = providerId(identity);
      knownLaunches.set(key, knownLaunches.has(key) && knownLaunches.get(key) !== id ? null : id);
    }
  }
  for (const profile of profiles) {
    const identity = profile.catalog_id ?? (profile.provider === "acp" ? null : profile.provider);
    const key = launchKey(profile);
    const id = (identity ? providerId(identity) : key && knownLaunches.get(key)) ?? "profile:" + profile.id;
    const provider = get(id, profile.name, identity ? agentMarkId(identity) : null);
    provider.profiles.push(profile);
    provider.searchTerms.push(profile.name, profile.id);
    if (profile.provider !== "acp") provider.name = profile.name;
  }
  for (const provider of providers.values()) {
    provider.entries.sort((a, b) => Number(a.id !== provider.id) - Number(b.id !== provider.id));
  }
  return [...providers.values()].filter(provider => provider.entries.length || provider.profiles.some(profile => profile.available))
    .sort((a, b) => a.name.localeCompare(b.name));
}
