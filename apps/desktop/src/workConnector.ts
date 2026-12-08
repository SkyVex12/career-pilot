import { invoke } from "@tauri-apps/api/core";
import { POLL_READ, request } from "./api";
import modelCatalog from "../../../packages/core/src/copilot_core/work_connector_models.json";

export type WorkAgent = "codex" | "claude";

export type WorkEffort = "low" | "medium" | "high";

export interface ProjectAIOptions {
  model: string | null;
  effort: WorkEffort | null;
}

export interface WorkQuestionOptions extends Partial<ProjectAIOptions> {
  parent_id?: string;
}

export const projectAIModelCatalog = modelCatalog;

export function recommendedProjectAIOptions(provider: WorkAgent): ProjectAIOptions {
  return { model: modelCatalog.models[provider][0].id, effort: "low" };
}

export function projectAIOptions(connection: Partial<ProjectAIOptions>): ProjectAIOptions {
  return { model: connection.model ?? null, effort: connection.effort ?? null };
}

export interface WorkConnector extends Partial<ProjectAIOptions> {
  id: string;
  label: string;
  project_label: string;
  agent: WorkAgent;
  online: boolean;
  supports_model_settings?: boolean;
  supports_streaming?: boolean;
}

export function supportsProjectAIOptions(connection: WorkConnector) {
  return connection.supports_model_settings === true;
}

export interface WorkQuestion extends Partial<ProjectAIOptions> {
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
  projectPath: string | null;
  lastError: string | null;
}

export async function listWorkConnectors(accountScope?: string, passive = false): Promise<WorkConnector[]> {
  const result = await request<{ connectors: WorkConnector[] }>("GET", "/work-connectors", undefined, {
    ...(passive ? POLL_READ : { refresh: true }), accountScope,
  });
  return result.connectors;
}

export function removeWorkConnector(connectorId: string, accountScope?: string) {
  return request("DELETE", `/work-connectors/${encodeURIComponent(connectorId)}`, undefined, { accountScope });
}

export function createWorkQuestion(connectorId: string, id: string, question: string, accountScope?: string, options?: WorkQuestionOptions) {
  return request<WorkQuestion>("POST", `/work-connectors/${encodeURIComponent(connectorId)}/questions`, { id, question, ...options }, { accountScope });
}

export function getWorkQuestion(connectorId: string, questionId: string, accountScope?: string) {
  return request<WorkQuestion>("GET", `/work-connectors/${encodeURIComponent(connectorId)}/questions/${encodeURIComponent(questionId)}`, undefined, {
    ...POLL_READ, accountScope,
  });
}

export function getWorkConnectorStatus() {
  return invoke<LocalWorkConnector>("work_connector_status");
}

export function chooseWorkProject() {
  return invoke<string | null>("work_connector_choose_project");
}

export function enableWorkConnector(options: { projectPath: string; provider: WorkAgent; label: string } & Partial<ProjectAIOptions>) {
  return invoke<LocalWorkConnector>("work_connector_enable", options);
}

export function updateWorkConnectorSettings(options: ProjectAIOptions) {
  return invoke<LocalWorkConnector>("work_connector_update_settings", { ...options });
}

export function disableWorkConnector() {
  return invoke<LocalWorkConnector>("work_connector_disable");
}
