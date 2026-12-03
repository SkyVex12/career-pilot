import { useCallback, useEffect, useRef, useState } from "react";
import { api, POLL_READ, rest, type DocumentItem, type ReadPolicy } from "./api";
import { ACCEPT } from "./shared";
import { Button, Checkbox, ConfirmDialog, IconButton, middleTruncate } from "./ui";
import { Icon } from "./ui/Icon";
import { useDataActivity, usePolling } from "./usePolling";
import "./interviewDocuments.css";

const SELECTION_LIMIT = 20;
const INTERVIEW_DOCUMENT_ACCEPT = `${ACCEPT},.doc,.docx`;
const statusLabels: Record<DocumentItem["status"], string> = {
  uploaded: "Awaiting processing",
  ingesting: "Reading…",
  ingested: "Ready",
  failed: "Couldn’t read file",
};

interface Props {
  applicationId: string | null;
  selectedIds: string[];
  onSelectionChange: (ids: string[]) => void;
  onBusyChange: (busy: boolean) => void;
  disabled?: boolean;
  active?: boolean;
}

export function InterviewDocuments({ applicationId, selectedIds, onSelectionChange, onBusyChange, disabled, active = true }: Props) {
  const visible = useDataActivity(active);
  const [documents, setDocuments] = useState<DocumentItem[]>([]);
  const [uploading, setUploading] = useState("");
  const [uploadErrors, setUploadErrors] = useState<string[]>([]);
  const [loadError, setLoadError] = useState("");
  const [deleting, setDeleting] = useState<DocumentItem | null>(null);
  const [pollAttempt, setPollAttempt] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const mounted = useRef(false);
  const readVersion = useRef(0);
  const selection = useRef(selectedIds);
  selection.current = selectedIds;
  const publishSelection = useRef(onSelectionChange);
  publishSelection.current = onSelectionChange;
  const select = useCallback((ids: string[]) => {
    selection.current = ids;
    publishSelection.current(ids);
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; readVersion.current++; };
  }, []);

  const load = useCallback(async (policy?: ReadPolicy) => {
    const version = ++readVersion.current;
    try {
      const result = await rest.documents(policy);
      if (!mounted.current || version !== readVersion.current) return;
      const scoped = result.documents.filter(doc => doc.kind === "interview_document" && (doc.application_id ?? doc.job_id ?? null) === applicationId);
      setDocuments(scoped);
      setLoadError("");
      const present = selection.current.filter(id => scoped.some(doc => doc.id === id));
      if (present.length !== selection.current.length) select(present);
    } catch (error) {
      if (mounted.current && version === readVersion.current) setLoadError(String(error));
      return false;
    }
  }, [applicationId, select]);
  useEffect(() => { if (visible) void load(); }, [visible, load]);
  const processing = documents.some(doc => doc.status === "uploaded" || doc.status === "ingesting");
  usePolling(() => load(POLL_READ), 2500, visible && !uploading && processing, {
    key: String(pollAttempt),
    onTimeout: () => setLoadError("Reading is taking longer than expected."),
  });

  const waitingForSelection = selectedIds.some(id => documents.find(doc => doc.id === id)?.status !== "ingested");
  useEffect(() => { onBusyChange(Boolean(uploading) || waitingForSelection); }, [uploading, waitingForSelection, onBusyChange]);

  const upload = async (files: File[]) => {
    if (!files.length || uploading || disabled) return;
    if (selection.current.length + files.length > SELECTION_LIMIT) {
      setUploadErrors([`Select up to ${SELECTION_LIMIT} documents for this interview.`]);
      return;
    }
    setUploadErrors([]);
    for (const file of files) {
      if (!mounted.current) break;
      setUploading(file.name);
      try {
        const doc = await api.uploadDocument("interview_document", file, { application_id: applicationId, label: middleTruncate(file.name, 200) });
        if (!mounted.current) break;
        readVersion.current++;
        setDocuments(current => [{ ...doc, label: doc.label || file.name }, ...current.filter(item => item.id !== doc.id)]);
        select([...selection.current, doc.id]);
      } catch (error) {
        if (mounted.current) setUploadErrors(previous => [...previous, `${file.name} — ${error}`]);
      }
    }
    if (mounted.current) {
      setUploading("");
      void load(POLL_READ);
    }
  };

  const remove = async () => {
    if (!deleting) return;
    await rest.deleteInterviewDocument(deleting.id);
    if (!mounted.current) return;
    readVersion.current++;
    setDocuments(current => current.filter(doc => doc.id !== deleting.id));
    select(selection.current.filter(id => id !== deleting.id));
  };

  const locked = disabled || Boolean(uploading);
  return (
    <section className="interview-documents" aria-label="Interview documents">
      <div className="interview-documents-heading">
        <span className="call-row-label">Documents</span>
        <input ref={input} type="file" hidden multiple accept={INTERVIEW_DOCUMENT_ACCEPT} aria-label="Choose interview documents"
          disabled={locked} onChange={e => {
            const files = Array.from(e.target.files ?? []);
            e.target.value = "";
            void upload(files);
          }} />
        <Button size="sm" loading={Boolean(uploading)} disabled={disabled} onClick={() => input.current?.click()}>Upload documents</Button>
      </div>
      <p className="call-row-hint">Word (.doc or .docx), text-based PDF (up to 25 pages), Markdown or plain text.{documents.length > 0 && " Check the files to use in this interview."}</p>
      {uploading && <p className="call-row-hint" role="status">Uploading {uploading}…</p>}
      {documents.length > 0 && (
        <ul className="interview-document-list">
          {documents.map(doc => {
            const name = doc.label || "Untitled document";
            const selected = selectedIds.includes(doc.id);
            const unreadable = doc.status === "failed";
            return (
              <li key={doc.id}>
                <Checkbox label={name} checked={selected} disabled={locked || (!selected && (unreadable || selectedIds.length >= SELECTION_LIMIT))}
                  onChange={checked => select(checked ? [...selection.current, doc.id] : selection.current.filter(id => id !== doc.id))} />
                <span className={unreadable ? "interview-document-error" : "call-row-hint"}>{statusLabels[doc.status]}</span>
                <IconButton size="sm" icon={<Icon name="trash" size={15} />} label={`Delete ${name}`} disabled={locked} onClick={() => setDeleting(doc)} />
              </li>
            );
          })}
        </ul>
      )}
      {uploadErrors.map((error, i) => <p className="interview-document-error" role="alert" key={i}>{error}</p>)}
      {loadError && (
        <div className="interview-document-load-error">
          <span className="interview-document-error" role="alert">{loadError}</span>
          <Button size="sm" variant="link" onClick={() => { setPollAttempt(i => i + 1); void load(POLL_READ); }}>Refresh documents</Button>
          {selectedIds.length > 0 && !documents.length && <Button size="sm" variant="link" disabled={locked} onClick={() => select([])}>Clear selection</Button>}
        </div>
      )}
      <ConfirmDialog open={deleting !== null} onOpenChange={open => { if (!open) setDeleting(null); }}
        title={`Delete ${deleting?.label || "document"}?`} confirmLabel="Delete document" onConfirm={remove}>
        This removes the file from your saved interview documents.
      </ConfirmDialog>
    </section>
  );
}
