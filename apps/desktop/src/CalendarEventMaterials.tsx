import { useEffect, useState } from "react";
import { request, type WorkspaceRequestScope } from "./api";
import { calendarPreferencesChangedEvent, type CalendarEvent } from "./calendarEvents";
import { Button, IconButton } from "./ui";
import { Icon } from "./ui/Icon";
import "./calendarEventMaterials.css";

export type EventPermission = "invitation" | "event_files";
export type AccessResult = { status: "waiting" | "granted" | "failed"; revision: number; message?: string };
export type EventAccess = Partial<Record<EventPermission, AccessResult>>;

type FileStatus = "imported" | "unavailable" | "unsupported";
type MaterialStatus = {
  imported: boolean; auto_import_materials: boolean; sync_invitation_materials?: boolean;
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
  return materials.sync_invitation_materials !== false && (materials.imported || materials.auto_import_materials);
}

export function CalendarEventMaterials({ event, access, workspaceScope, onRequestAccess, authorizingDisabled, onSavingChange }: Props) {
  const query = new URLSearchParams({ connection_id: event.connection_id, calendar_id: event.calendar_id, instance_id: event.instance_id });
  const path = `/calendars/${event.provider}/materials?${query}`;
  const [manifest, setManifest] = useState<MaterialStatus | null>(null);
  const [busy, setBusy] = useState(true), [attempt, setAttempt] = useState(0);
  const [error, setError] = useState(false);
  const filesRevision = (access?.event_files?.revision ?? 0) + (event.provider === "outlook" ? access?.invitation?.revision ?? 0 : 0);

  useEffect(() => {
    let current = true;
    setBusy(true); onSavingChange(true); setError(false);
    const sync = async () => {
      try {
        const saved = await request<MaterialStatus>("GET", path, undefined, { refresh: true, workspaceScope });
        if (!current) return;
        setManifest(saved);
        if (!automaticEnabled(saved)) return;
        const latest = await request<MaterialStatus>("POST", path, { automatic: true }, { workspaceScope });
        if (current) setManifest(latest);
      } catch {
        if (current) setError(true);
      } finally {
        if (current) { setBusy(false); onSavingChange(false); }
      }
    };
    const preferencesChanged = (change: Event) => {
      if ((change as CustomEvent<{ accountScope: string }>).detail?.accountScope !== workspaceScope?.accountScope) return;
      current = false;
      setManifest(null);
      setAttempt(value => value + 1);
    };
    window.addEventListener(calendarPreferencesChangedEvent, preferencesChanged);
    void sync();
    return () => {
      current = false;
      window.removeEventListener(calendarPreferencesChangedEvent, preferencesChanged);
      onSavingChange(false);
    };
  }, [path, filesRevision, attempt, onSavingChange, workspaceScope]);

  const enabled = manifest && automaticEnabled(manifest);
  const files = enabled ? manifest.attachments : [];
  const warning = enabled && manifest.attachment_warning;
  const needsAccess = enabled && !manifest.event_files_granted && event.has_attachments !== false && onRequestAccess;
  if (!files.length && !warning && !error && !needsAccess) return null;
  const consentWaiting = Object.values(access ?? {}).some(result => result?.status === "waiting");
  return <div className="event-attachments">
    <h4>Attachments</h4>
    <div className="event-attachments-body">
      {files.length > 0 && <ul aria-label="Invitation attachments">{files.map((file, index) =>
        <li key={`${index}-${file.name}`}>
          <Icon name="document" size={15} />
          <span className="event-attachment-name" title={file.name}>{file.name}</span>
          {file.status === "imported" && !file.reason
            ? <span className="event-attachment-included" title="Included in this session"><Icon name="check" size={14} /><span className="ui-visually-hidden">Included</span></span>
            : <small>{file.reason || fileStatusLabels[file.status]}</small>}
        </li>)}</ul>}
      {error && <div className="event-detail-retry"><span role="alert">Couldn’t sync session materials.</span>
        <IconButton size="sm" label="Retry material sync" disabled={busy} icon={<Icon name="refresh" size={15} />} onClick={() => setAttempt(a => a + 1)} />
      </div>}
      {warning && <p role="status">{warning}</p>}
      {needsAccess && <>
        <Button size="sm" variant="link" disabled={busy || authorizingDisabled || consentWaiting}
          onClick={() => needsAccess(event.connection_id, "event_files")}>
          {event.provider === "google" ? "Allow Drive files" : "Allow Outlook attachments"}
        </Button>
        {access?.event_files?.status === "waiting" && <p role="status">Waiting for file access…</p>}
        {access?.event_files?.status === "failed" && <p role="alert">{access.event_files.message}</p>}
      </>}
    </div>
  </div>;
}
