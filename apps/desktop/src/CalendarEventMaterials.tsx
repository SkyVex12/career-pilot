import { useEffect, useRef, useState } from "react";
import { request } from "./api";
import type { CalendarEvent } from "./calendarEvents";
import { Button, IconButton } from "./ui";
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
  onRequestAccess?: (connectionId: string, permission: EventPermission) => void;
  onSavingChange: (saving: boolean) => void;
};

const fileStatusLabels: Record<FileStatus, string> = {
  imported: "Included", unavailable: "Couldn’t read file", unsupported: "Unsupported format",
};

function invitationStatus(materials: MaterialStatus) {
  if (materials.invitation_included) return "Invitation included in this session.";
  if (materials.auto_import_materials) return "The invitation will be imported when you start this session.";
  return materials.imported ? "Invitation text unavailable." : "Automatic import is off for this event.";
}

function MaterialControls({ event, access, onRequestAccess, authorizingDisabled, onSavingChange }: Props) {
  const query = new URLSearchParams({ connection_id: event.connection_id, calendar_id: event.calendar_id, instance_id: event.instance_id });
  const path = `/calendars/${event.provider}/materials?${query}`;
  const [manifest, setManifest] = useState<MaterialStatus | null>(null);
  const [saving, setSaving] = useState(false), [pendingRead, setPendingRead] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const writing = useRef(false), alive = useRef(true);
  const filesRevision = (access?.event_files?.revision ?? 0) + (event.provider === "outlook" ? access?.invitation?.revision ?? 0 : 0);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; if (writing.current) onSavingChange(false); };
  }, [onSavingChange]);
  useEffect(() => {
    let current = true;
    setPendingRead(true); setError(null);
    void request<MaterialStatus>("GET", path, undefined, { refresh: true }).then(value => {
      if (current) setManifest(value);
    }).catch(() => {
      if (current) setError("Couldn’t load session materials. Try again.");
    }).finally(() => {
      if (current) setPendingRead(false);
    });
    return () => { current = false; };
  }, [path, attempt, filesRevision]);

  const update = async (method: "POST" | "DELETE") => {
    if (writing.current || pendingRead) return;
    writing.current = true; setSaving(true); onSavingChange(true); setError(null);
    try {
      const updated = await request<MaterialStatus>(method, path, method === "POST" ? {} : undefined);
      if (alive.current) setManifest(updated);
    } catch {
      if (alive.current) setError("Couldn’t update session materials. Try again.");
    } finally {
      writing.current = false;
      if (alive.current) { setSaving(false); onSavingChange(false); }
    }
  };
  const consentWaiting = Object.values(access ?? {}).some(result => result?.status === "waiting");
  const disabled = pendingRead || saving || Boolean(authorizingDisabled) || consentWaiting;
  return <div className="event-materials-body">
    {pendingRead && <p role="status">Loading session materials…</p>}
    {error && <div className="event-materials-row"><p role="alert">{error}</p>
      {!saving && <IconButton size="sm" label="Reload session materials" icon={<Icon name="refresh" size={15} />} onClick={() => setAttempt(a => a + 1)} />}
    </div>}
    {manifest && <>
      <div className="event-materials-row">
        <h4>Invitation and files</h4>
        <div className="event-materials-actions">
          {manifest.imported ? <IconButton size="sm" label="Refresh session materials" disabled={disabled} icon={<Icon name="refresh" size={15} />} onClick={() => void update("POST")} />
            : <Button size="sm" disabled={disabled} icon={<Icon name="plus" size={15} />} onClick={() => void update("POST")}>Import</Button>}
          {manifest.imported && <IconButton size="sm" label="Remove session materials"
            disabled={disabled} icon={<Icon name="trash" size={15} />} onClick={() => void update("DELETE")} />}
        </div>
      </div>
      <div className="event-materials-row"><p>{invitationStatus(manifest)}</p>
        {manifest.auto_import_materials && <Button size="sm" variant="link" aria-label="Turn off automatic import for this event"
          disabled={disabled} onClick={() => void update("DELETE")}>Turn off</Button>}
      </div>
      {manifest.attachments.length > 0 && <ul className="event-materials-files" aria-label="Invitation attachments">{manifest.attachments.map((file, i) => <li key={`${i}-${file.name}`}>
        <Icon name="document" size={15} /><span title={file.name}>{file.name}</span><small>{file.reason || fileStatusLabels[file.status]}</small>
      </li>)}</ul>}
      {manifest.attachment_warning && <p role="status">{manifest.attachment_warning}</p>}
      {!manifest.event_files_granted && onRequestAccess && <div className="event-materials-file-access">
        <Button size="sm" disabled={disabled} icon={<Icon name="shield" size={15} />} onClick={() => onRequestAccess(event.connection_id, "event_files")}>
          {event.provider === "google" ? "Allow Drive files" : "Allow Outlook attachments"}
        </Button>
        {access?.event_files?.status === "waiting" && <p role="status">Waiting for file access…</p>}
        {access?.event_files?.status === "failed" && <p role="alert">{access.event_files.message}</p>}
      </div>}
      {access?.event_files?.status === "granted" && manifest.imported && !manifest.attachments.length && <p>Refresh session materials to check for invitation files.</p>}
      {saving && <p role="status">Updating session materials…</p>}
      <p className="event-materials-private"><Icon name="shield" size={14} />Sessions using imported materials are private to your CoRuby account.</p>
    </>}
  </div>;
}

export function CalendarEventMaterials(props: Props) {
  const [visited, setVisited] = useState(false);
  return <details className="event-materials" onToggle={e => { if (e.currentTarget.open) setVisited(true); }}>
    <summary><Icon name="document" size={16} /><span>Session materials</span><Icon name="chevronDown" size={15} /></summary>
    {visited && <MaterialControls {...props} />}
  </details>;
}
