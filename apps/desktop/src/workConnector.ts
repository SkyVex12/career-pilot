import { invoke } from "@tauri-apps/api/core";
import { POLL_READ, request } from "./api";
import modelCatalog from "../../../packages/core/src/copilot_core/work_connector_models.json";

export type WorkAgent = "codex" | "claude" | "acp";

export interface WorkAgentProfile {
  id: string;
  name: string;
  provider: WorkAgent;
  available: boolean;
}

export type WorkEffort = "low" | "medium" | "high";

export interface ProjectAIOptions {
  model: string | null;
  effort: WorkEffort | null;
}

export interface WorkQuestionOptions extends Partial<ProjectAIOptions> {
  answer_mode?: "meeting" | "meeting_typed" | "standalone";
  agent_id?: string;
  parent_id?: string;
  history?: { question: string; answer: string }[];
  context_summary?: string;
  meeting_context?: string;
}

export const projectAIModelCatalog = modelCatalog;

export function recommendedProjectAIOptions(provider: WorkAgent): ProjectAIOptions {
  if (provider === "acp") return { model: null, effort: null };
  return { model: modelCatalog.models[provider][0].id, effort: "low" };
}

export function projectAIOptions(connection: Partial<ProjectAIOptions>): ProjectAIOptions {
  return { model: connection.model ?? null, effort: connection.effort ?? null };
}

export interface WorkRateLimit {
  window_minutes?: number;
  used_percent?: number;
  resets_at?: number;
  status?: "allowed" | "warning" | "limited";
}

export interface WorkUsage {
  input_tokens?: number;
  cached_input_tokens?: number;
  output_tokens?: number;
  reasoning_output_tokens?: number;
  context_tokens?: number;
  context_window?: number;
  rate_limits?: WorkRateLimit[];
}

export interface WorkConnector extends Partial<ProjectAIOptions> {
  /** Only the native, account-scoped local descriptor can select on-device delivery. */
  local?: boolean;
  rate_limits?: WorkRateLimit[] | null;
  rate_limits_observed_at?: string | null;
  id: string;
  label: string;
  project_label: string;
  agent: WorkAgent;
  agent_label?: string | null;
  /** Present on computer-owned projects. The host advertises only IDs, providers and display names. */
  agents?: Pick<WorkAgentProfile, "id" | "provider" | "name">[];
  default_agent_id?: string | null;
  online: boolean;
  last_seen_at?: string | null;
  supports_model_settings?: boolean;
  supports_streaming?: boolean;
}

export function projectAIAgentLabel(connector: Pick<WorkConnector, "agent" | "agent_label">): string {
  if (connector.agent === "acp") return connector.agent_label?.trim() || "ACP agent";
  return connector.agent === "claude" ? "Claude Code" : "Codex";
}

export function lastConnectorCheckIn(connector: WorkConnector): string | null {
  if (connector.last_seen_at === null) return "Awaiting the first check-in.";
  if (!connector.last_seen_at) return null;
  const last = new Date(connector.last_seen_at);
  if (!Number.isFinite(last.getTime())) return null;
  return "Last check-in " + last.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) + ".";
}

export function supportsProjectAIOptions(connection: WorkConnector): connection is WorkConnector & { agent: "codex" | "claude" } {
  return connection.agent !== "acp" && connection.supports_model_settings === true;
}

export function supportsProjectAIFollowups(connection: WorkConnector) {
  return supportsProjectAIOptions(connection) || (connection.agent === "acp" && connection.supports_streaming === true);
}

export interface WorkApproval {
  grant_scope?: string;
  approval_id: string;
  server: string;
  tool: string;
}

export interface WorkQuestion extends Partial<ProjectAIOptions> {
  pending_approval?: WorkApproval | null;
  agent_id?: string;
  revision?: string;
  usage?: WorkUsage | null;
  id: string;
  status: "queued" | "running" | "completed" | "failed" | "expired";
  answer: string | null;
  partial_answer?: string | null;
  error: string | null;
}

export interface LocalWorkConnector extends Partial<ProjectAIOptions> {
  computerOwned?: boolean;
  localOnly?: boolean;
  defaultAutoApprove?: boolean;
  autoApprove?: boolean;
  agentAccess?: Record<string, { autoApprove?: boolean }>;
  enabled: boolean;
  connectorId: string | null;
  label: string | null;
  provider: WorkAgent | null;
  agentLabel?: string | null;
  agentProfileId?: string | null;
  projectPath: string | null;
  lastError: string | null;
}

export async function listWorkConnectors(accountScope?: string, passive = false): Promise<WorkConnector[]> {
  const result = await request<{ connectors: WorkConnector[] }>("GET", "/work-connectors?include_acp=true", undefined, {
    ...(passive ? POLL_READ : { refresh: true }), accountScope,
  });
  return result.connectors;
}

export function removeWorkConnector(connectorId: string, accountScope?: string) {
  return request("DELETE", `/work-connectors/${encodeURIComponent(connectorId)}`, undefined, { accountScope });
}

export function createWorkQuestion(connectorId: string, id: string, question: string, accountScope?: string, options?: WorkQuestionOptions) {
  // Older relays ignore presentation options in the query and still honor private delivery.
  const { answer_mode, ...body } = options ?? {};
  const query = new URLSearchParams({ interactive_approvals: "true", watch: "true" });
  if (answer_mode) query.set("answer_mode", answer_mode);
  return request<WorkQuestion>("POST", `/work-connectors/${encodeURIComponent(connectorId)}/questions?${query}`, { id, question, ...body, delivery: "memory" }, { accountScope }).catch((error: unknown) => {
    if (body.meeting_context && /\bHTTP 422\b/i.test(String(error))) {
      throw new Error("The project relay could not accept the meeting discussion. Check that both computers and the CoRuby server are up to date, then retry.");
    }
    throw error;
  });
}

export function createLocalWorkQuestion(connectorId: string, questionId: string, question: string, accountScope?: string, options?: WorkQuestionOptions) {
  if (!accountScope) return Promise.reject(new Error("Sign in to use an agent on this computer."));
  return invoke<WorkQuestion>("work_connector_local_ask", { accountScope, connectorId, questionId, question, options });
}

export function getLocalWorkQuestion(connectorId: string, questionId: string, accountScope?: string, watch?: { after?: string }) {
  if (!accountScope) return Promise.reject(new Error("Sign in to use an agent on this computer."));
  return invoke<WorkQuestion>("work_connector_local_get", { accountScope, connectorId, questionId, after: watch?.after });
}

export async function decideWorkApproval(connector: WorkConnector, questionId: string, approvalId: string, decision: "allow" | "deny", accountScope: string) {
  if (connector.local) {
    await invoke("work_connector_local_decide", { accountScope, connectorId: connector.id, questionId, approvalId, decision });
  } else {
    const path = `/work-connectors/${encodeURIComponent(connector.id)}/questions/${encodeURIComponent(questionId)}/approval/decision`;
    const result = await request<{ approval_id: string; decision: string }>("POST", path, { approval_id: approvalId, decision }, { accountScope });
    if (result.approval_id !== approvalId || result.decision !== decision) throw new Error("The access request changed. Review the current request.");
  }
}

export function getWorkQuestion(connectorId: string, questionId: string, accountScope?: string, watch?: { after?: string }) {
  const path = `/work-connectors/${encodeURIComponent(connectorId)}/questions/${encodeURIComponent(questionId)}`;
  const query = watch ? "?watch=true" + (watch.after ? "&after=" + encodeURIComponent(watch.after) : "") : "";
  return request<WorkQuestion>("GET", path + query, undefined, {
    ...POLL_READ, accountScope,
  });
}

export function getLocalWorkProject(accountScope: string) {
  return invoke<WorkConnector | null>("work_connector_local", { accountScope });
}

export function getWorkConnectorStatus(accountScope?: string, retry = false) {
  return invoke<LocalWorkConnector>("work_connector_status", { accountScope, ...(retry && { retry }) });
}

async function readProjectList<T>(command: string, args: Record<string, unknown>, legacy: () => Promise<T[]>) {
  try {
    const rows = await invoke<T[]>(command, args);
    if (!Array.isArray(rows)) throw new Error("Couldn’t read the connected projects on this computer.");
    return rows;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message !== `Command ${command} not found`) throw error;
    return legacy();
  }
}

export async function getLocalWorkProjects(accountScope: string): Promise<WorkConnector[]> {
  const projects = await readProjectList("work_connector_locals", { accountScope }, async () => {
    const project = await getLocalWorkProject(accountScope);
    return project ? [project] : [];
  });
  if (projects.some(project => project?.local !== true || typeof project.id !== "string" || !project.id)) {
    throw new Error("Couldn’t verify this computer’s project access.");
  }
  return projects;
}

export function getWorkConnectorStatuses(accountScope?: string, retry = false): Promise<LocalWorkConnector[]> {
  return readProjectList("work_connector_statuses", { accountScope, ...(retry && { retry }) }, async () => {
    const current = await getWorkConnectorStatus(accountScope, retry);
    if (typeof current?.enabled !== "boolean") throw new Error("Couldn’t read project access on this computer.");
    return current.enabled ? [current] : [];
  });
}

export function chooseWorkProject(accountScope?: string) {
  return invoke<string | null>("work_connector_choose_project", { accountScope });
}

export function openWorkProjectFolder(accountScope: string, connectorId: string) {
  return invoke<void>("work_connector_open_project_folder", { accountScope, connectorId });
}

export function allowWorkProjectAgentSwitching(accountScope: string, connectorId: string) {
  return invoke<LocalWorkConnector>("work_connector_allow_agent_switching", { accountScope, connectorId });
}

export function enableWorkConnector(options: { projectPath: string; provider?: WorkAgent; label: string; agentProfileId?: string; accountScope?: string; localOnly?: boolean; autoApprove?: boolean } & Partial<ProjectAIOptions>) {
  return invoke<LocalWorkConnector>("work_connector_enable", options);
}

export function updateWorkConnectorSettings(options: ProjectAIOptions & { accountScope?: string; connectorId: string }) {
  return invoke<LocalWorkConnector>("work_connector_update_settings", { ...options });
}

export function setWorkConnectorAutoApproval(accountScope: string, connectorId: string, agentId: string, enabled: boolean) {
  return invoke<LocalWorkConnector>("work_connector_set_access", { accountScope, connectorId, agentId, source: "autoApprove", enabled });
}

export function disableWorkConnector(accountScope?: string, connectorId?: string) {
  return invoke<LocalWorkConnector>("work_connector_disable", { accountScope, connectorId });
}
