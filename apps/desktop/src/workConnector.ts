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

export interface WorkAgentHub {
  profiles: WorkAgentProfile[];
  default_id: string | null;
}

export function getWorkAgentHub() {
  return invoke<WorkAgentHub>("agent_hub_state");
}

export type WorkEffort = "low" | "medium" | "high";

export interface ProjectAIOptions {
  model: string | null;
  effort: WorkEffort | null;
}

export interface WorkQuestionOptions extends Partial<ProjectAIOptions> {
  parent_id?: string;
  history?: { question: string; answer: string }[];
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
  rate_limits?: WorkRateLimit[] | null;
  rate_limits_observed_at?: string | null;
  id: string;
  label: string;
  project_label: string;
  agent: WorkAgent;
  agent_label?: string | null;
  online: boolean;
  supports_model_settings?: boolean;
  supports_streaming?: boolean;
}

export function projectAIAgentLabel(connector: Pick<WorkConnector, "agent" | "agent_label">): string {
  if (connector.agent === "acp") return connector.agent_label?.trim() || "ACP agent";
  return connector.agent === "claude" ? "Claude Code" : "Codex";
}

export function supportsProjectAIOptions(connection: WorkConnector): connection is WorkConnector & { agent: "codex" | "claude" } {
  return connection.agent !== "acp" && connection.supports_model_settings === true;
}

export function supportsProjectAIFollowups(connection: WorkConnector) {
  return supportsProjectAIOptions(connection) || (connection.agent === "acp" && connection.supports_streaming === true);
}

export interface WorkQuestion extends Partial<ProjectAIOptions> {
  revision?: string;
  usage?: WorkUsage | null;
  id: string;
  status: "queued" | "running" | "completed" | "failed" | "expired";
  answer: string | null;
  partial_answer?: string | null;
  error: string | null;
}

export interface LocalWorkConnector extends Partial<ProjectAIOptions> {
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
  return request<WorkQuestion>("POST", `/work-connectors/${encodeURIComponent(connectorId)}/questions`, { id, question, ...options, delivery: "memory" }, { accountScope });
}

export function getWorkQuestion(connectorId: string, questionId: string, accountScope?: string, watch?: { after?: string }) {
  const path = `/work-connectors/${encodeURIComponent(connectorId)}/questions/${encodeURIComponent(questionId)}`;
  const query = watch ? "?watch=true" + (watch.after ? "&after=" + encodeURIComponent(watch.after) : "") : "";
  return request<WorkQuestion>("GET", path + query, undefined, {
    ...POLL_READ, accountScope,
  });
}

export function getWorkConnectorStatus() {
  return invoke<LocalWorkConnector>("work_connector_status");
}

export function chooseWorkProject() {
  return invoke<string | null>("work_connector_choose_project");
}

export function enableWorkConnector(options: { projectPath: string; provider: WorkAgent; label: string; agentProfileId?: string } & Partial<ProjectAIOptions>) {
  return invoke<LocalWorkConnector>("work_connector_enable", options);
}

export function updateWorkConnectorSettings(options: ProjectAIOptions) {
  return invoke<LocalWorkConnector>("work_connector_update_settings", { ...options });
}

export function disableWorkConnector() {
  return invoke<LocalWorkConnector>("work_connector_disable");
}
