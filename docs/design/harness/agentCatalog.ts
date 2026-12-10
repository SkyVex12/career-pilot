// In-memory Windows preview. No executable is opened and no provider request is made.
import registry from "../../../apps/desktop/src-tauri/src/agent_hub/catalog.json";
import { agentMarkId, type AgentProfile, type CatalogEntry } from "../../../apps/desktop/src/agentProviders";

const catalog: CatalogEntry[] = registry.map(item => ({
  id: item.id, name: item.name, version: item.version, source: item.website,
  method: item.binary && "windows-x86_64" in item.binary ? "binary" : item.npm ? "npm" : "manual",
}));
let profiles: AgentProfile[] = [
  { id: "codex", provider: "codex", name: "Codex", program: "C:/Demo/codex.exe", available: true, args: [], catalog_id: null },
  { id: "claude", provider: "claude", name: "Claude Code", program: null, available: false, args: [], catalog_id: null },
  { id: "demo-opencode", provider: "acp", name: "OpenCode", program: "C:/Demo/opencode.exe", available: true, args: ["acp"], catalog_id: "opencode-v2" },
];
const previewOptions = new URLSearchParams(location.search);
if (previewOptions.get("preview") === "agents") {
  profiles.push({ id: "demo-gemini", provider: "acp", name: "Gemini CLI", program: "C:/Demo/gemini.exe", available: true,
    args: ["--acp"], catalog_id: "gemini" });
}
if (previewOptions.get("agents") === "none") profiles = profiles.map(profile => ({ ...profile, available: false }));
let defaultId = "codex";
let behavior = "";
const state = () => ({ profiles: [...profiles], default_id: defaultId, behavior });

export function fixtureAgent(id: string) {
  return profiles.find(profile => profile.id === id);
}

export function fixtureChatAgents() {
  const agents = profiles.filter(profile => profile.available).map(({ id, name, provider }) => ({ id, name, provider }));
  return { agents, default_agent_id: agents.find(agent => agent.id === defaultId)?.id ?? agents[0]?.id ?? null };
}

export function agentCatalogCommand(command: string, args: Record<string, unknown>) {
  const id = String(args.id ?? "");
  switch (command) {
    case "agent_hub_state": return state();
    case "agent_hub_catalog": return catalog;
    case "agent_hub_choose": return "C:/Demo/selected-agent.exe";
    case "agent_hub_default": defaultId = id; return state();
    case "agent_hub_behavior": behavior = String(args.instructions ?? ""); return state();
    case "agent_hub_remove":
      profiles = profiles.filter(profile => profile.id !== id);
      if (defaultId === id) defaultId = "codex";
      return state();
    case "agent_hub_install": {
      const item = catalog.find(item => item.id === id);
      if (!item || item.method === "manual") throw new Error("Use the provider setup guide.");
      if (!profiles.some(profile => profile.catalog_id && agentMarkId(profile.catalog_id) === agentMarkId(id))) {
        profiles.push({ id: "demo-" + id, catalog_id: id, name: item.name, provider: "acp",
          program: "C:/Demo/" + id + ".exe", args: [], available: true });
      }
      return state();
    }
    case "agent_hub_save": {
      const prior = profiles.find(profile => profile.id === id);
      const profile: AgentProfile = { id: id || crypto.randomUUID(), name: String(args.name), provider: "acp",
        catalog_id: typeof args.catalogId === "string" ? args.catalogId : prior?.catalog_id ?? null,
        program: String(args.program), args: Array.isArray(args.args) ? args.args.map(String) : [], available: true };
      profiles = [...profiles.filter(item => item.id !== profile.id), profile];
      return state();
    }
    case "agent_hub_open_guide": {
      const item = catalog.find(item => item.id === agentMarkId(id));
      const container = document.querySelector(".ui-dialog") ?? document.querySelector(".agents-workspace");
      if (container && item) {
        container.querySelector("[data-agent-guide-preview]")?.remove();
        const note = document.createElement("p");
        note.className = "ui-field-hint";
        note.dataset.agentGuidePreview = "true";
        note.setAttribute("role", "status");
        note.textContent = "Preview: the desktop app opens the " + item.name + " provider guide in your browser.";
        container.appendChild(note);
      }
      return null;
    }
    default: return undefined;
  }
}
