import { useMotionPresence } from "./ui/MotionDisclosure";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useOverlayPopover } from "./overlayPopover";
import { api, POLL_READ, rest, type DocumentItem, type ReadPolicy } from "./api";
import { ACCEPT, useReplacementPicker } from "./shared";
import { Button, Checkbox, ConfirmDialog, IconButton, Input, middleTruncate } from "./ui";
import { Icon } from "./ui/Icon";
import { useDataActivity, usePolling } from "./usePolling";
import "./interviewDocuments.css";

const SELECTION_LIMIT = 20;
const INTERVIEW_DOCUMENT_ACCEPT = `${ACCEPT},.doc,.docx`;
const documentApplication = (doc: DocumentItem) => doc.application_id ?? doc.job_id ?? null;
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
  const [loaded, setLoaded] = useState(false);
  const [uploading, setUploading] = useState<{ name: string; replaces?: string } | null>(null);
  const [uploadErrors, setUploadErrors] = useState<string[]>([]);
  const [loadError, setLoadError] = useState("");
  const [deleting, setDeleting] = useState<DocumentItem | null>(null);
  const [pollAttempt, setPollAttempt] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const pickerId = useId();
  const [open, setOpen] = useState(false), [search, setSearch] = useState("");
  const present = useMotionPresence(open);
  const close = useCallback(() => { setOpen(false); setSearch(""); }, []);
  const position = useOverlayPopover(open, close, trigger, panel, "start", true);
  useEffect(() => { if (open) searchInput.current?.focus(); }, [open]);
  useEffect(() => { if (disabled || !visible) close(); }, [disabled, visible, close]);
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
      const scoped = result.documents.filter(doc => {
        const role = documentApplication(doc);
        return doc.kind === "interview_document" && (role === null || role === applicationId);
      });
      setDocuments(scoped);
      setLoaded(true);
      setLoadError("");
      const present = selection.current.filter(id => scoped.some(doc => doc.id === id));
      if (present.length !== selection.current.length) select(present);
    } catch (error) {
      if (mounted.current && version === readVersion.current) setLoadError(String(error));
      return false;
    }
  }, [applicationId, select]);
  useEffect(() => { if (visible) void load(); }, [visible, load]);
  const processing = documents.some(doc => doc.status === "uploaded" || doc.status === "ingesting" || doc.replacement_status === "ingesting");
  usePolling(() => load(POLL_READ), 2500, visible && !uploading && processing, {
    key: String(pollAttempt),
    onTimeout: () => setLoadError("Reading is taking longer than expected."),
  });

  const waitingForSelection = selectedIds.some(id => documents.find(doc => doc.id === id)?.status !== "ingested");
  const adding = Boolean(uploading && !uploading.replaces);
  useEffect(() => { onBusyChange(adding || waitingForSelection); }, [adding, waitingForSelection, onBusyChange]);

  const upload = async (files: File[], original?: DocumentItem) => {
    if (!files.length || uploading || disabled) return;
    const replaces = original?.id;
    if (!replaces && selection.current.length + files.length > SELECTION_LIMIT) {
      setUploadErrors([`Select up to ${SELECTION_LIMIT} documents for this interview.`]);
      return;
    }
    setUploadErrors([]);
    for (const file of files) {
      if (!mounted.current) break;
      setUploading({ name: file.name, replaces });
      try {
        const label = middleTruncate(file.name, 200);
        const doc = await api.uploadDocument("interview_document", file, {
          application_id: original ? documentApplication(original) : applicationId,
          label, ...(replaces && { replace_document_id: replaces }),
        });
        if (!mounted.current) break;
        readVersion.current++;
        if (replaces) {
          setDocuments(current => current.map(item => item.id === replaces
            ? { ...item, replacement_status: "ingesting", replacement_label: label } : item));
        } else {
          setDocuments(current => [{ ...doc, label: doc.label || file.name }, ...current.filter(item => item.id !== doc.id)]);
          select([...selection.current, doc.id]);
        }
      } catch (error) {
        if (mounted.current) setUploadErrors(previous => [...previous, `${file.name} — ${error}`]);
      }
    }
    if (mounted.current) {
      setUploading(null);
      void load(POLL_READ);
    }
  };
  const replacement = useReplacementPicker(INTERVIEW_DOCUMENT_ACCEPT, (id, file) => {
    const original = documents.find(doc => doc.id === id);
    if (original) void upload([file], original);
  });

  const remove = async () => {
    if (!deleting) return;
    await rest.deleteInterviewDocument(deleting.id);
    if (!mounted.current) return;
    readVersion.current++;
    setDocuments(current => current.filter(doc => doc.id !== deleting.id));
    select(selection.current.filter(id => id !== deleting.id));
  };

  const locked = disabled || Boolean(uploading);
  const chosen = documents.filter(doc => selectedIds.includes(doc.id));
  const summary = chosen.length === 1 ? chosen[0].label || "Untitled document" : chosen.length ? `${chosen.length} materials selected` : "Select saved materials";
  const matching = documents.filter(doc => (doc.label || "Untitled document").toLowerCase().includes(search.trim().toLowerCase()));
  const loadProblem = loadError && (
    <div className="interview-document-load-error">
      <span className="interview-document-error" role="alert">{loadError}</span>
      <Button size="sm" variant="link" onClick={() => { setPollAttempt(i => i + 1); void load(POLL_READ); }}>Refresh documents</Button>
      {selectedIds.length > 0 && !documents.length && <Button size="sm" variant="link" disabled={locked} onClick={() => select([])}>Clear selection</Button>}
    </div>
  );
  return (
    <section className="interview-documents" aria-label="Interview documents">
      <div className="call-row call-application-row">
        <label className="call-row-label" htmlFor={pickerId}>Documents</label>
        <div className="call-application-field">
          <span className="ui-select-wrap">
            <button ref={trigger} id={pickerId} type="button" className="ui-input ui-select" disabled={locked}
              aria-describedby={pickerId + "-summary"} aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? pickerId + "-materials" : undefined}
              onKeyDown={event => { if (event.key === "ArrowDown") { event.preventDefault(); setOpen(true); } }}
              onClick={() => { if (open) close(); else setOpen(true); }}><span id={pickerId + "-summary"}>{summary}</span></button>
          </span>
        </div>
        <input ref={input} type="file" hidden multiple accept={INTERVIEW_DOCUMENT_ACCEPT} aria-label="Choose interview documents"
          disabled={locked} onChange={e => {
            const files = Array.from(e.target.files ?? []);
            e.target.value = "";
            void upload(files);
          }} />
        {replacement.input}
        <Button ref={addButton} className="call-row-action" size="sm" aria-label="Add documents" loading={adding} disabled={locked}
          onClick={() => { close(); input.current?.click(); }}>Add</Button>
      </div>
      <p className="call-row-hint">Word (.doc or .docx), text-based PDF (up to 25 pages), Markdown or plain text.</p>
      {uploading && <p className="call-row-hint" role="status">Uploading {uploading.name}…</p>}
      {chosen.some(doc => doc.status !== "ingested") && <p className="call-row-hint" role="status">{chosen.filter(doc => doc.status !== "ingested").map(doc => `${doc.label || "Untitled document"} · ${statusLabels[doc.status]}`).join(", ")}</p>}
      {present && createPortal(<div ref={panel} data-rd-open={open} inert={!open || undefined} aria-hidden={!open || undefined} role="dialog" aria-label="Saved materials" id={pickerId + "-materials"}
        className="call-popover interview-materials-picker" style={position} onKeyDown={event => {
          if (event.key !== "Tab") return;
          const controls = event.currentTarget.querySelectorAll<HTMLElement>("input:enabled, button:enabled");
          if (event.target !== controls[event.shiftKey ? 0 : controls.length - 1]) return;
          event.preventDefault();
          close();
          (event.shiftKey ? trigger : addButton).current?.focus();
        }}>
        <Input ref={searchInput} aria-label="Search saved materials" placeholder="Search materials" value={search} onChange={event => setSearch(event.target.value)} />
        {loadProblem}
        {!loaded && !loadError && <p className="call-row-hint" role="status">Loading saved materials…</p>}
        {matching.length ? (
        <ul className="interview-document-list">
          {matching.map(doc => {
            const name = doc.label || "Untitled document";
            const selected = selectedIds.includes(doc.id);
            const unreadable = doc.status === "failed";
            return (
              <li key={doc.id}>
                <Checkbox label={name} checked={selected} disabled={locked || (!selected && (unreadable || selectedIds.length >= SELECTION_LIMIT))}
                  hint={applicationId ? (documentApplication(doc) ? "This application" : "General") : undefined}
                  onChange={checked => select(checked ? [...selection.current, doc.id] : selection.current.filter(id => id !== doc.id))} />
                <span className={unreadable ? "interview-document-error" : "call-row-hint"}>{statusLabels[doc.status]}</span>
                <div className="interview-document-actions">
                  <Button size="sm" variant="ghost" aria-label={`Replace file for ${name}`}
                    loading={uploading?.replaces === doc.id} disabled={locked}
                    onClick={() => replacement.open(doc.id)}>Replace file…</Button>
                  <IconButton size="sm" icon={<Icon name="trash" size={15} />} label={`Delete ${name}`} disabled={locked} onClick={() => { close(); setDeleting(doc); }} />
                </div>
                {doc.replacement_status === "ingesting" && <span className="interview-document-replacement call-row-hint" role="status">
                  Reading replacement {doc.replacement_label || "file"}…
                </span>}
                {doc.replacement_status === "failed" && <span className="interview-document-replacement interview-document-error" role="alert">
                  Couldn’t read {doc.replacement_label || "the replacement"}. Choose Replace file to try again.
                </span>}
              </li>
            );
          })}
        </ul>
        ) : loaded && !loadError && <p className="call-row-hint">{search.trim() ? "No matching materials." : "No saved materials yet. Use Add to upload a document."}</p>}
      </div>, document.body)}
      {uploadErrors.map((error, i) => <p className="interview-document-error" role="alert" key={i}>{error}</p>)}
      {!open && loadProblem}
      <ConfirmDialog open={deleting !== null} onOpenChange={open => { if (!open) setDeleting(null); }}
        title={`Delete ${deleting?.label || "document"}?`} confirmLabel="Delete document" onConfirm={remove}>
        This removes the file from your saved interview documents.
      </ConfirmDialog>
    </section>
  );
}
