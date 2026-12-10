import { useCallback, useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { getWorkConnectorStatuses, type LocalWorkConnector } from "./workConnector";

export type ComputerProject = LocalWorkConnector & { enabled: true; connectorId: string; projectPath: string };

export function savedProject(value: LocalWorkConnector): ComputerProject {
  if (value?.enabled !== true || !value.connectorId || !value.projectPath) {
    throw new Error("Couldn’t read project access on this computer.");
  }
  return value as ComputerProject;
}

export function folderName(path: string) {
  return path.split(/[\\/]+/).filter(Boolean).pop() ?? path;
}

export function useComputerProjects(accountScope: string | undefined, refreshKey = 0) {
  const [projects, setProjects] = useState<ComputerProject[] | null>(null);
  const [error, setError] = useState("");
  const serial = useRef(0);
  const read = useCallback(async (retry = false) => {
    if (!accountScope) return;
    const ticket = ++serial.current;
    try {
      const rows = await getWorkConnectorStatuses(accountScope, retry);
      if (!Array.isArray(rows)) throw new Error("Couldn’t read project access on this computer.");
      const next = rows.map(savedProject);
      if (ticket === serial.current) { setProjects(next); setError(""); }
    } catch (cause) {
      if (ticket === serial.current) setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [accountScope]);

  useEffect(() => {
    if (!accountScope) return;
    void read(refreshKey > 0);
    const listener = listen<{ accountScope: string }>("work-connector-paired", ({ payload }) => {
      if (payload?.accountScope === accountScope) void read();
    });
    return () => { serial.current++; void listener.then(off => off(), () => {}); };
  }, [accountScope, read, refreshKey]);

  useEffect(() => {
    if (!accountScope) return;
    const timer = window.setInterval(() => void read(), 15000);
    return () => window.clearInterval(timer);
  }, [accountScope, read]);

  const save = (value: LocalWorkConnector) => {
    const next = savedProject(value);
    serial.current++;
    setProjects(previous => {
      const list = previous ?? [];
      return list.some(item => item.connectorId === next.connectorId)
        ? list.map(item => item.connectorId === next.connectorId ? next : item) : [...list, next];
    });
    setError("");
    return next;
  };
  const forget = (id: string, result: LocalWorkConnector) => {
    if (!result || result.enabled !== false) throw new Error("CoRuby couldn’t confirm that the project was disconnected.");
    serial.current++;
    setProjects(previous => previous?.filter(item => item.connectorId !== id) ?? []);
    setError(result.lastError ?? "");
  };
  return { projects, error, read, save, forget };
}

export type ProjectInventory = ReturnType<typeof useComputerProjects>;
