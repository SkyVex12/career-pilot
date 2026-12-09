import { emit } from "@tauri-apps/api/event";
import type { LocalWorkConnector, ProjectAIOptions, WorkAgent, WorkConnector } from "../../../apps/desktop/src/workConnector";
import { fixtureAgent, fixtureChatAgents } from "./agentCatalog";
import { folderName, folders } from "./previewProjectFiles";

type Project = LocalWorkConnector & { enabled: true; connectorId: string; label: string; provider: WorkAgent; projectPath: string };
const disconnected: LocalWorkConnector = {
  enabled: false, localOnly: false, connectorId: null, label: null, provider: null,
  agentLabel: null, agentProfileId: null, projectPath: null, lastError: null, model: null, effort: null,
};
const query = new URLSearchParams(location.search);
const empty = query.get("projects") === "empty" || query.get("data") === "empty";
const legacy = query.get("projects") === "legacy";
const seeded = !empty && (query.get("preview") === "agents" || query.get("projects") === "demo");
const scopePicks = new Map<string, string>();
const replies = new Map<string, { id: string; status: "completed"; answer: string; error: null }>();
const fixtureId = (index: number) => "6c3173d2-0bfc-4415-b586-" + String(index).padStart(12, "0");

function computerProject(id: string, path: string, localOnly: boolean, label: string): Project {
  const { agents, default_agent_id } = fixtureChatAgents();
  const fallback = agents.find(agent => agent.id === default_agent_id);
  return { computerOwned: true, enabled: true, connectorId: id, label, localOnly, provider: fallback?.provider ?? "codex",
    agentProfileId: fallback?.id ?? null, agentLabel: fallback?.name ?? null, projectPath: path, lastError: null, model: null, effort: null };
}

function seedProjects(): Project[] {
  if (legacy) return [{
    ...computerProject(fixtureId(9), "C:/Demo/Northwind routing", true, "This computer"),
    computerOwned: false, provider: "codex", agentLabel: "Codex", agentProfileId: "codex",
  }];
  const rows = [
    ["Inventory service", true], ["Billing portal", false], ["Release dashboard", true],
    ["Mobile storefront", true], ["Support handbook", false],
  ] as const;
  return rows.map(([name, localOnly], index) =>
    computerProject(fixtureId(index + 1), "C:/Demo/" + name, localOnly, localOnly ? "This computer" : "Design laptop"));
}

function key(account: string, collection = "computerProjects") {
  return ["harness", collection, empty ? "empty" : legacy ? "legacy" : "default", account].join(".");
}

function projectsFor(account: string): Project[] {
  const stored = sessionStorage.getItem(key(account));
  if (stored) return JSON.parse(stored);
  const priorInventory = sessionStorage.getItem(key(account, "projects"));
  if (priorInventory) {
    const knownSeeds = new Set(seedProjects().map(item => item.connectorId));
    const migrated = (JSON.parse(priorInventory) as Project[]).map(item => knownSeeds.has(item.connectorId)
      ? computerProject(item.connectorId, item.projectPath, item.localOnly === true, item.label) : item);
    sessionStorage.setItem(key(account), JSON.stringify(migrated));
    return migrated;
  }
  const examples = seeded && account === "alex" ? seedProjects() : [];
  const previous = !empty && !legacy && sessionStorage.getItem("harness.workConnector." + account);
  if (previous) {
    const old = JSON.parse(previous) as LocalWorkConnector;
    if (old.enabled && old.connectorId && old.provider && old.projectPath && old.label &&
      !examples.some(item => item.connectorId === old.connectorId)) {
      examples.unshift(old as Project);
    }
  }
  if (seeded || previous) sessionStorage.setItem(key(account), JSON.stringify(examples));
  return examples;
}

function descriptor(status: Project, local: boolean): WorkConnector {
  return { id: status.connectorId, label: status.label, project_label: folderName(status.projectPath), agent: status.provider,
    agent_label: status.agentLabel, model: status.model, effort: status.effort, online: true,
    supports_streaming: true, supports_model_settings: status.provider !== "acp", local,
    ...(status.computerOwned ? fixtureChatAgents() : {}) };
}

function remoteProjects(account: string): WorkConnector[] {
  const storage = key(account, "studioProjects");
  const saved = sessionStorage.getItem(storage);
  if (saved) return JSON.parse(saved);
  if (!seeded || account !== "alex") return [];
  const examples: WorkConnector[] = ["Onboarding guide", "Dispatch planner"].map((name, index) => ({
    id: fixtureId(index + 101), label: "Studio laptop", project_label: name, agent: "codex",
    agent_label: "Codex", model: null, effort: "low", online: true, supports_streaming: true, supports_model_settings: true,
    agents: [{ id: "codex", name: "Codex", provider: "codex" }, { id: "claude", name: "Claude Code", provider: "claude" }], default_agent_id: "codex",
  }));
  sessionStorage.setItem(storage, JSON.stringify(examples));
  return examples;
}

function write(account: string, values: Project[], scope: string, id: string | null) {
  sessionStorage.setItem(key(account), JSON.stringify(values));
  void emit("work-connector-paired", { accountScope: scope, connectorId: id });
}
function resolveProject(values: Project[], id: unknown) {
  const result = id == null && values.length === 1 ? values[0] : values.find(item => item.connectorId === id);
  if (!result) throw new Error("The project connection changed. Reopen its agent to manage it.");
  return result;
}

function answer(account: string, target: WorkConnector, questionId: string, path: string, agentId?: string) {
  const selected = target.agents?.find(agent => agent.id === (agentId || target.default_agent_id));
  if (target.agents && !selected) throw new Error("Choose an available agent on the project computer.");
  if (!target.agents && agentId) throw new Error("This connection uses its saved agent.");
  const agent = selected?.name || target.agent_label || target.agent;
  const file = folders.get(path)?.[0];
  const reply = { id: questionId, status: "completed" as const, answer: agent + (file
    ? " found " + file.name + " in the " + folderName(path) + " project."
    : " received the question about " + folderName(path) + "."), error: null };
  replies.set([account, target.id, questionId].join("/"), reply);
  return reply;
}

function savedReply(account: string, connectorId: string, id: string) {
  const reply = replies.get([account, connectorId, id].join("/"));
  if (!reply) throw new Error("This project question is unavailable.");
  return reply;
}

export function previewProjectsRequest(method: string, path: string, body: unknown, account: string | null) {
  if (path !== "/work-connectors" && !path.startsWith("/work-connectors/")) return undefined;
  if (!account) throw new Error("Sign in to use a project.");
  const remote = remoteProjects(account);
  const shared = projectsFor(account).filter(item => !item.localOnly).map(item => descriptor(item, false));
  const all = [...shared, ...remote];
  if (path === "/work-connectors" && method === "GET") return { connectors: all };
  const [, , id, action, questionId] = path.split("/");
  const target = all.find(item => item.id === id);
  if (!target) throw new Error("This shared project is unavailable.");
  if (method === "DELETE" && !action && remote.some(item => item.id === id)) {
    sessionStorage.setItem(key(account, "studioProjects"), JSON.stringify(remote.filter(item => item.id !== id)));
    return {};
  }
  if (action === "questions" && (method === "POST" || method === "GET")) {
    const question = body as { id: string; agent_id?: string };
    return method === "POST" ? answer(account, target, question.id, "C:/Demo/" + target.project_label, question.agent_id)
      : savedReply(account, id, questionId);
  }
  throw new Error("Unknown preview project request.");
}

export async function projectAccessCommand(command: string, args: Record<string, unknown>, account: string | null, scope: string) {
  if (!account || (args.accountScope !== undefined && args.accountScope !== scope)) throw new Error("Your sign-in changed.");
  const values = projectsFor(account);
  const pickerKey = account + "/" + scope;
  const options: ProjectAIOptions = {
    model: typeof args.model === "string" ? args.model : null,
    effort: args.effort === "low" || args.effort === "medium" || args.effort === "high" ? args.effort : null,
  };
  switch (command) {
    case "work_connector_statuses": return values;
    case "work_connector_status": return values[0] ?? disconnected;
    case "work_connector_locals": return values.map(item => descriptor(item, true));
    case "work_connector_local": return values.length ? descriptor(values[0], true) : null;
    case "work_connector_choose_project": {
      const { choosePreviewFolder } = await import("./previewProjectFolders");
      const selected = await choosePreviewFolder(new Set(values.map(item => item.projectPath)));
      if (selected) scopePicks.set(pickerKey, selected);
      return selected;
    }
    case "work_connector_open_project_folder": {
      if (args.accountScope !== scope || !args.connectorId) throw new Error("Select a connected project.");
      const target = resolveProject(values, args.connectorId);
      const { openPreviewFolder } = await import("./previewProjectFolders");
      await openPreviewFolder(target.projectPath);
      return null;
    }
    case "work_connector_enable": {
      const selected = scopePicks.get(pickerKey);
      if (!selected || selected !== args.projectPath) throw new Error("Choose the folder before connecting it.");
      if (values.some(item => item.projectPath.toLowerCase() === selected.toLowerCase())) {
        throw new Error("This folder is already connected on this computer.");
      }
      const next = computerProject(crypto.randomUUID(), selected, args.localOnly === true, String(args.label));
      if (args.agentProfileId != null || args.provider != null) {
        const profile = fixtureAgent(String(args.agentProfileId ?? args.provider));
        if (!profile?.available || profile.provider !== args.provider) throw new Error("Choose an available agent.");
        Object.assign(next, { computerOwned: false, agentProfileId: profile.id, provider: profile.provider, agentLabel: profile.name, ...options });
      }
      write(account, [...values, next], scope, next.connectorId);
      scopePicks.delete(pickerKey);
      return next;
    }
    case "work_connector_update_settings": {
      const target = resolveProject(values, args.connectorId);
      const next = { ...target, ...options };
      sessionStorage.setItem(key(account), JSON.stringify(values.map(item => item === target ? next : item)));
      return next;
    }
    case "work_connector_allow_agent_switching": {
      if (args.accountScope !== scope || !args.connectorId) throw new Error("Select a connected project.");
      const target = resolveProject(values, args.connectorId);
      const next = { ...target, computerOwned: true };
      write(account, values.map(item => item === target ? next : item), scope, target.connectorId);
      return next;
    }
    case "work_connector_disable": {
      if (!values.length && args.connectorId == null) return disconnected;
      const target = resolveProject(values, args.connectorId);
      write(account, values.filter(item => item !== target), scope, null);
      return disconnected;
    }
    case "work_connector_local_ask": {
      if (!args.connectorId) throw new Error("Select a connected project.");
      const current = resolveProject(values, args.connectorId);
      return answer(account, descriptor(current, true), String(args.questionId), current.projectPath,
        (args.options as { agent_id?: string } | undefined)?.agent_id);
    }
    case "work_connector_local_get": {
      const current = resolveProject(values, args.connectorId);
      return savedReply(account, current.connectorId, String(args.questionId));
    }
    default: throw new Error("Unknown preview project command.");
  }
}
