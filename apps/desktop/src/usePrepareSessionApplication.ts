import { useCallback, useEffect, useRef } from "react";
import { rest, type WorkspaceRequestScope } from "./api";

/** Warm the selection the user settles on, or start immediately when they launch the session. */
export function usePrepareSessionApplication(id: string | null | undefined, scope?: WorkspaceRequestScope,
  context: "real" | "mock" = "real", acknowledged?: { id: string }) {
  const lastRequested = useRef<string | null>(null);
  const accountScope = scope?.accountScope;
  const profile = scope?.profile ?? null;
  useEffect(() => {
    if (acknowledged) lastRequested.current = JSON.stringify([accountScope, profile, context, acknowledged.id]);
  }, [accountScope, profile, context, acknowledged]);
  const prepare = useCallback((applicationId?: string | null) => {
    if (!applicationId) return;
    const key = JSON.stringify([accountScope, profile, context, applicationId]);
    if (key === lastRequested.current) return;
    lastRequested.current = key;
    const workspace = accountScope === undefined ? undefined : { accountScope, profile };
    void rest.prepareSessionApplication(applicationId, workspace, context).catch(() => {
      if (lastRequested.current === key) lastRequested.current = null;
    });
  }, [accountScope, profile, context]);
  useEffect(() => {
    if (!id) return;
    const timer = window.setTimeout(() => prepare(id), 250);
    return () => window.clearTimeout(timer);
  }, [id, prepare]);
  return prepare;
}
