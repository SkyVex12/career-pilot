import { useEffect, useRef, useState } from "react";
import { request, type WorkspaceRequestScope } from "./api";
import type { CalendarEvent } from "./calendarEvents";
import { Button, IconButton, Switch } from "./ui";
import { Icon } from "./ui/Icon";
import "./calendarEventMaterials.css";

export type EventPermission = "invitation" | "event_files";
export type AccessResult = { status: "waiting" | "granted" | "failed"; revision: number; message?: string };
export type EventAccess = Partial<Record<EventPermission, AccessResult>>;

type FileStatus = "imported" | "unavailable" | "unsupported";
type MaterialStatus = {
  imported: boolean; auto_import_materials: boolean; invitation_included: boolean;
  attachments: { name: string; status: FileStatus; reason?: string | null }[]; attachment_warning?: string | null;
  event_files_granted: boolean;
};
type Props = {
  event: CalendarEvent; access?: EventAccess; authorizingDisabled?: boolean;
  workspaceScope?: WorkspaceRequestScope;
  onRequestAccess?: (connectionId: string, permission: EventPermission) => void;
  onSavingChange: (saving: boolean) => void;
};

const fileStatusLabels: Record<FileStatus, string> = {
  imported: "Included", unavailable: "Couldn’t read file", unsupported: "Unsupported format",
};

function automaticEnabled(materials: MaterialStatus) {
  return materials.imported || materials.auto_import_materials;
}

export function CalendarEventMaterials({ event, access, workspaceScope, onRequestAccess, authorizingDisabled, onSavingChange }: Props) {
  const query = new URLSearchParams({ connection_id: event.connection_id, calendar_id: event.calendar_id, instance_id: event.instance_id });
  const path = `/calendars/${event.provider}/materials?${query}`;
  const [manifest, setManifest] = useState<MaterialStatus | null>(null);
  const [busy, setBusy] = useState(true), [attempt, setAttempt] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const generation = useRef(0);
  const preferenceWrite = useRef<Promise<MaterialStatus> | null>(null);
  const filesRevision = (access?.event_files?.revision ?? 0) + (event.provider === "outlook" ? access?.invitation?.revision ?? 0 : 0);

  useEffect(() => {
    const ticket = ++generation.current;
    const current = () => generation.current === ticket;
    setBusy(true); onSavingChange(true); setError(null);
    const sync = async () => {
      try {
        // Consent may complete while an opt-out is being saved. Read the committed preference.
        if (preferenceWrite.current) await preferenceWrite.current.catch(() => {});
        if (!current()) return;
        const saved = await request<MaterialStatus>("GET", path, undefined, { refresh: true, workspaceScope });
        if (!current()) return;
        setManifest(saved);
        if (!automaticEnabled(saved)) return;
        const latest = await request<MaterialStatus>("POST", path, { automatic: true }, { workspaceScope });
        if (current()) setManifest(latest);
      } catch {
        if (current()) setError("Couldn’t sync session materials.");
      } finally {
        if (current()) { setBusy(false); onSavingChange(false); }
      }
    };
    void sync();
    return () => { generation.current++; onSavingChange(false); };
  }, [path, filesRevision, attempt, onSavingChange, workspaceScope]);

  const changePreference = async (enable: boolean) => {
    if (busy || preferenceWrite.current) return;
    const ticket = generation.current;
    setBusy(true); onSavingChange(true); setError(null);
    const pending = request<MaterialStatus>(enable ? "POST" : "DELETE", path, enable ? {} : undefined, { workspaceScope });
    preferenceWrite.current = pending;
    try {
      const saved = await pending;
      if (generation.current === ticket) setManifest(saved);
    } catch {
      if (generation.current === ticket) setError("Couldn’t change automatic sync. Try the switch again.");
    } finally {
      preferenceWrite.current = null;
      if (generation.current === ticket) { setBusy(false); onSavingChange(false); }
    }
  };

  const consentWaiting = Object.values(access ?? {}).some(result => result?.status === "waiting");
  const disabled = busy || Boolean(authorizingDisabled) || consentWaiting;
  const enabled = manifest && automaticEnabled(manifest);
  return <details className="event-materials">
    <summary><Icon name="document" size={16} /><span>Session materials</span><Icon name="chevronDown" size={15} /></summary>
    <div className="event-materials-body">
      {manifest && <Switch label="Sync invitation and files automatically" checked={Boolean(enabled)} disabled={disabled}
        onChange={on => void changePreference(on)} />}
      {busy && <p role="status">Syncing session materials…</p>}
      {error && <div className="event-materials-row"><p role="alert">{error}</p>
        {!busy && <IconButton size="sm" label="Retry material sync" icon={<Icon name="refresh" size={15} />} onClick={() => setAttempt(a => a + 1)} />}
      </div>}
      {manifest && <>
        {manifest.invitation_included && <p>Invitation included in this session.</p>}
        {enabled && manifest.imported && !manifest.invitation_included && <p>Invitation text unavailable.</p>}
        {manifest.attachments.length > 0 && <ul className="event-materials-files" aria-label="Invitation attachments">{manifest.attachments.map((file, i) => <li key={`${i}-${file.name}`}>
          <Icon name="document" size={15} /><span title={file.name}>{file.name}</span><small>{file.reason || fileStatusLabels[file.status]}</small>
        </li>)}</ul>}
        {manifest.attachment_warning && <p role="status">{manifest.attachment_warning}</p>}
        {enabled && !manifest.event_files_granted && onRequestAccess && <div className="event-materials-file-access">
          <Button size="sm" disabled={disabled} icon={<Icon name="shield" size={15} />} onClick={() => onRequestAccess(event.connection_id, "event_files")}>
            {event.provider === "google" ? "Allow Drive files" : "Allow Outlook attachments"}
          </Button>
          {access?.event_files?.status === "waiting" && <p role="status">Waiting for file access…</p>}
          {access?.event_files?.status === "failed" && <p role="alert">{access.event_files.message}</p>}
        </div>}
        {enabled && <p className="event-materials-private"><Icon name="shield" size={14} />Sessions using imported materials are private to your CoRuby account.</p>}
      </>}
    </div>
  </details>;
}
