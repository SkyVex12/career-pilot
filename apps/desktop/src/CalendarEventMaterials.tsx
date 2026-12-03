import { useEffect, useRef, useState } from "react";
import { request } from "./api";
import type { CalendarEvent } from "./calendarEvents";
import { CalendarEmailPicker } from "./CalendarEmailPicker";
import { Button, IconButton } from "./ui";
import { Icon } from "./ui/Icon";
import "./calendarEventMaterials.css";

export type EventPermission = "invitation" | "event_files" | "mail_threads";
export type AccessResult = { status: "waiting" | "granted" | "failed"; revision: number; message?: string };
export type EventAccess = Partial<Record<EventPermission, AccessResult>>;

type FileStatus = "imported" | "unavailable" | "unsupported";
type MaterialStatus = {
  imported: boolean; auto_import_materials: boolean; invitation_included: boolean;
  attachments: { name: string; status: FileStatus; reason?: string | null }[]; attachment_warning?: string | null;
  thread: { id: string; subject: string } | null; thread_warning?: string | null;
  event_files_granted: boolean; mail_threads_granted: boolean;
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
  if (materials.invitation_included) return "Invitation included in this call.";
  if (materials.auto_import_materials) return "The invitation will be imported when you start this call.";
  return materials.imported ? "Invitation text unavailable." : "Automatic import is off for this event.";
}

function MaterialControls({ event, access, onRequestAccess, authorizingDisabled, onSavingChange }: Props) {
  const query = new URLSearchParams({ connection_id: event.connection_id, calendar_id: event.calendar_id, instance_id: event.instance_id });
  const base = `/calendars/${event.provider}`;
  const path = `${base}/materials?${query}`;
  const [manifest, setManifest] = useState<MaterialStatus | null>(null);
  const [saving, setSaving] = useState(false), [pendingRead, setPendingRead] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [picker, setPicker] = useState(false);
  const writing = useRef(false), alive = useRef(true);
  const pickerButton = useRef<HTMLButtonElement>(null), restorePickerFocus = useRef(false);
  const filesRevision = (access?.event_files?.revision ?? 0) + (event.provider === "outlook" ? access?.invitation?.revision ?? 0 : 0);
  useEffect(() => {
    if (!saving && restorePickerFocus.current) {
      restorePickerFocus.current = false;
      pickerButton.current?.focus({ preventScroll: true });
    }
  }, [saving, picker]);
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
      if (current) setError("Couldn’t load call materials. Try again.");
    }).finally(() => {
      if (current) setPendingRead(false);
    });
    return () => { current = false; };
  }, [path, attempt, filesRevision, access?.mail_threads?.revision]);

  const update = async (method: "POST" | "DELETE", body?: { thread_id?: string | null }) => {
    if (writing.current || pendingRead) return;
    writing.current = true; setSaving(true); onSavingChange(true); setError(null);
    try {
      const updated = await request<MaterialStatus>(method, path, body);
      if (alive.current) {
        restorePickerFocus.current = body?.thread_id !== undefined;
        setManifest(updated); setPicker(false);
      }
    } catch {
      if (alive.current) setError("Couldn’t update call materials. Try again.");
    } finally {
      writing.current = false;
      if (alive.current) { setSaving(false); onSavingChange(false); }
    }
  };
  const consentWaiting = Object.values(access ?? {}).some(result => result?.status === "waiting");
  const disabled = pendingRead || saving || Boolean(authorizingDisabled) || consentWaiting;
  return <div className="event-materials-body">
    {pendingRead && <p role="status">Loading call materials…</p>}
    {error && <div className="event-materials-row"><p role="alert">{error}</p>
      {!saving && <IconButton size="sm" label="Reload call materials" icon={<Icon name="refresh" size={15} />} onClick={() => setAttempt(a => a + 1)} />}
    </div>}
    {manifest && <>
      <div className="event-materials-row">
        <h4>Invitation and files</h4>
        <div className="event-materials-actions">
          {manifest.imported ? <IconButton size="sm" label="Refresh call materials" disabled={disabled} icon={<Icon name="refresh" size={15} />} onClick={() => void update("POST", {})} />
            : <Button size="sm" disabled={disabled} icon={<Icon name="plus" size={15} />} onClick={() => void update("POST", {})}>Import</Button>}
          {manifest.imported && <IconButton size="sm" label="Remove call materials"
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
      {access?.event_files?.status === "granted" && manifest.imported && !manifest.attachments.length && <p>Refresh call materials to check for invitation files.</p>}
      <div className="event-materials-row event-materials-thread-heading"><h4>Related email</h4>
        <IconButton ref={pickerButton} size="sm" label={picker ? "Close email picker" : manifest.thread ? "Change email thread" : "Choose email thread"} aria-expanded={picker}
          disabled={saving || pendingRead} icon={<Icon name={picker ? "close" : manifest.thread ? "edit" : "plus"} size={15} />} onClick={() => setPicker(open => !open)} />
      </div>
      {manifest.thread && <div className="event-materials-row event-materials-thread"><span>{manifest.thread.subject || "(No subject)"}</span>
        <IconButton size="sm" disabled={disabled} label="Remove email thread" icon={<Icon name="unlink" size={15} />} onClick={() => void update("POST", { thread_id: null })} />
      </div>}
      {manifest.thread_warning && <p role="status">{manifest.thread_warning}</p>}
      {picker && <CalendarEmailPicker key={access?.mail_threads?.revision ?? 0} event={event} searchPath={`${base}/mail-threads/search?${query}`}
        granted={manifest.mail_threads_granted} access={access?.mail_threads}
        onAllow={onRequestAccess && (() => onRequestAccess(event.connection_id, "mail_threads"))} disabled={disabled}
        onSelect={id => void update("POST", { thread_id: id })} />}
      {saving && <p role="status">Updating call materials…</p>}
      <p className="event-materials-private"><Icon name="shield" size={14} />Calls using imported materials are private to your CoRuby account.</p>
    </>}
  </div>;
}

export function CalendarEventMaterials(props: Props) {
  const [visited, setVisited] = useState(false);
  return <details className="event-materials" onToggle={e => { if (e.currentTarget.open) setVisited(true); }}>
    <summary><Icon name="document" size={16} /><span>Call materials</span><Icon name="chevronDown" size={15} /></summary>
    {visited && <MaterialControls {...props} />}
  </details>;
}
