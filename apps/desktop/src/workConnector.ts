import { invoke } from "@tauri-apps/api/core";
import { POLL_READ, request } from "./api";

export type WorkAgent = "codex" | "claude";

export interface WorkConnector {
  id: string;
  label: string;
  project_label: string;
  agent: WorkAgent;
  online: boolean;
}

export interface WorkQuestion {
  id: string;
  status: "queued" | "running" | "completed" | "failed" | "expired";
  answer: string | null;
  error: string | null;
}

export interface LocalWorkConnector {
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

export function createWorkQuestion(connectorId: string, id: string, question: string, accountScope?: string) {
  return request<WorkQuestion>("POST", `/work-connectors/${encodeURIComponent(connectorId)}/questions`, { id, question }, { accountScope });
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

export function enableWorkConnector(options: { projectPath: string; provider: WorkAgent; label: string }) {
  return invoke<LocalWorkConnector>("work_connector_enable", options);
}

export function disableWorkConnector() {
  return invoke<LocalWorkConnector>("work_connector_disable");
}
