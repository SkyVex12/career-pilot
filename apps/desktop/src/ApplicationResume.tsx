import { useCallback, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import { api, rest, type ApplicationDetail, type WorkspaceRequestScope } from "./api";
import { useOverlayPopover } from "./overlayPopover";
import { pairingValue } from "./pairing";
import { displayApplicationResume } from "./resumeLabels";
import { RenameResume } from "./Resumes";
import { ACCEPT } from "./shared";
import { Banner, Button, ConfirmDialog, Dialog, Field, Input, Textarea, useToast } from "./ui";
import { Icon } from "./ui/Icon";
import "./applicationResume.css";

type Version = ApplicationDetail["versions"][number];
type Props = { app: ApplicationDetail; scope?: WorkspaceRequestScope; onSaved: (app: ApplicationDetail) => void };

export function ApplicationResume({ app, scope, onSaved }: Props) {
  const attached = displayApplicationResume(app);
  const source = attached && attached === app.source_resume ? app.source_resume : null;
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const [rename, setRename] = useState<Version | null>(null);
  const [remove, setRemove] = useState<Version | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const id = useId();
  const toast = useToast();
  const close = useCallback(() => setOpen(false), []);
  const restore = () => button.current?.focus({ preventScroll: true });
  function action(start: () => void) { close(); restore(); start(); }
  const alive = useRef(true);
  useLayoutEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  async function refreshAfterWrite(message?: string) {
    if (!alive.current) return;
    if (message) toast({ tone: "success", text: message });
    try {
      const updated = await rest.application(app.id, { workspaceScope: scope });
      if (alive.current) onSaved(updated);
    } catch (reason) {
      if (alive.current) setError(`Could not refresh the saved resume. ${reason}`);
    }
  }
  async function choose(value: string) {
    close(); restore();
    if (saving || value === pairingValue(app)) return;
    setSaving(true); setError("");
    try {
      const updated = await rest.updateApplication(app.id, { resume_version_id: value }, scope);
      if (alive.current) onSaved(updated);
    }
    catch (reason) { setError(String(reason)); }
    finally { setSaving(false); }
  }
  return <section className="prep-section application-resume" aria-labelledby={id + "-title"}>
    <h3 id={id + "-title"}>Resume</h3>
    <button ref={button} className="application-resume-trigger" type="button" aria-label="Change resume"
      aria-describedby={id + "-attachment"} aria-haspopup="menu" aria-expanded={open} aria-controls={open ? id : undefined}
      aria-busy={saving || undefined} onClick={() => { if (!saving) setOpen(!open); }}
      onKeyDown={event => { if ((event.key === "ArrowDown" || event.key === "ArrowUp") && !saving) { event.preventDefault(); setOpen(true); } }}>
      <span className="application-resume-file"><Icon name="document" size={17} /></span>
      <span className="application-resume-identity" id={id + "-attachment"}>
        <strong title={attached?.label}>{attached?.label || "No resume attached"}</strong>
        {attached && <small>{attached.kind === "tailored" ? "Tailored for this application" : "Default resume"}{source && " · HubRuby"}</small>}
        {source?.filename && source.filename !== attached?.label && <small title={source.filename}>{source.filename}</small>}
      </span>
      <span className="application-resume-change">Change <Icon name="chevronDown" size={13} /></span>
    </button>
    {error && <Banner tone="danger">{error}</Banner>}
    {open && <ResumePicker id={id} button={button} versions={app.versions} value={pairingValue(app)} close={close}
      choose={choose} add={() => action(() => setAdding(true))}
      rename={v => action(() => setRename(v))} remove={v => action(() => setRemove(v))} />}
    {adding && <AddTailoredResume app={app} scope={scope} opener={button} onClose={() => setAdding(false)}
      onAdded={() => refreshAfterWrite("Tailored resume added.")} />}
    <RenameResume version={rename} workspaceScope={scope} returnFocusRef={button} onClose={() => setRename(null)}
      onDone={() => { void refreshAfterWrite(); }} />
    <ConfirmDialog open={!!remove} onOpenChange={value => { if (!value) setRemove(null); }} returnFocusRef={button}
      title={`Delete "${remove?.label ?? ""}"?`} confirmLabel="Delete resume" onConfirm={async () => {
        if (!remove) return;
        await rest.deleteResume(remove.id, scope); await refreshAfterWrite("Resume deleted.");
      }}>This application will use its next available resume.</ConfirmDialog>
  </section>;
}

function ResumePicker({ id, button, versions, value, close, choose, add, rename, remove }: {
  id: string; button: RefObject<HTMLButtonElement | null>; versions: Version[]; value: string; close: () => void;
  choose: (id: string) => void; add: () => void; rename: (v: Version) => void; remove: (v: Version) => void;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const [managed, setManaged] = useState<Version | null>(null);
  const previousVersion = useRef<string | null>(null);
  const position = useOverlayPopover(true, close, button, panel, "end", false, 215);
  useLayoutEffect(() => {
    if (position.visibility !== "visible") return;
    const root = panel.current;
    if (!root) return;
    const returning = !managed && previousVersion.current
      ? [...root.querySelectorAll<HTMLButtonElement>("[data-version-actions]")].find(el => el.dataset.versionActions === previousVersion.current)
      : undefined;
    const selected = root.querySelector<HTMLElement>(managed ? "[data-back]" : '[aria-checked="true"]');
    const target = returning ?? selected ?? root.querySelector("button");
    if (!target) return;
    // Replacing a focused menu item sends focus to the body. Give the new menu its
    // focus before the next key can reach the surrounding drawer.
    target.focus({ preventScroll: true });
    if (root.ownerDocument.activeElement === target) return;
    // A newly positioned panel can still be hidden until the browser paints it.
    const frame = requestAnimationFrame(() => target.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(frame);
  }, [position.visibility, managed]);
  function onKey(event: KeyboardEvent<HTMLDivElement>) {
    const all = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button")];
    const active = all.indexOf(document.activeElement as HTMLButtonElement);
    const key = event.key;
    if (key === "Escape" || key === "Tab") {
      if (key === "Escape") { event.preventDefault(); event.stopPropagation(); }
      if (key === "Escape" && managed) setManaged(null);
      else { close(); button.current?.focus({ preventScroll: true }); }
      return;
    }
    if (key === "ArrowLeft" && managed) {
      event.preventDefault(); setManaged(null); return;
    }
    if (key === "ArrowRight" && all[active]?.hasAttribute("data-version-actions")) {
      event.preventDefault(); all[active].click(); return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(key)) return;
    event.preventDefault();
    const next = key === "Home" ? 0 : key === "End" ? all.length - 1 : (active + (key === "ArrowDown" ? 1 : -1) + all.length) % all.length;
    all[next]?.focus();
  }
  const choice = (key: string, label: string, detail?: string) => <button type="button" role="menuitemradio"
    aria-checked={value === key} className="resume-picker-choice" tabIndex={-1} onClick={() => choose(key)} title={key === "auto" ? "Use a tailored resume when available, otherwise use the default." : label}>
    <span className="resume-picker-check">{value === key && <Icon name="check" size={15} />}</span>
    <span className="resume-picker-label">{label}</span>{detail && <small>{detail}</small>}
  </button>;
  return createPortal(<div ref={panel} id={id} role="menu" aria-label={managed ? "Resume actions" : "Choose resume"}
    onKeyDown={onKey} className="resume-picker" style={{ ...position, maxHeight: typeof position.maxHeight === "number" ? Math.min(position.maxHeight, 304) : 304 }}>
    {managed ? <>
      <button type="button" role="menuitem" data-back tabIndex={-1} className="resume-picker-back" onClick={() => setManaged(null)}>
        <Icon name="chevronRight" size={14} /><span>{managed.label}</span>
      </button>
      <div role="separator" />
      <button type="button" role="menuitem" tabIndex={-1} onClick={() => rename(managed)}><Icon name="edit" size={15} />Rename…</button>
      <button type="button" role="menuitem" tabIndex={-1} className="resume-picker-danger" onClick={() => remove(managed)}><Icon name="trash" size={15} />Delete…</button>
    </> : <>
      {choice("auto", "Automatic")}
      {versions.length > 0 && <div role="separator" />}
      {versions.map(version => <div className="resume-picker-version" key={version.id}>
        {choice(version.id, version.label, version.kind === "base" ? "Default" : "Tailored")}
        {version.kind === "tailored" && <button type="button" role="menuitem" data-version-actions={version.id}
          className="resume-picker-more" aria-haspopup="menu" aria-label={`Actions for ${version.label}`} title={`Actions for ${version.label}`} tabIndex={-1}
          onClick={() => { previousVersion.current = version.id; setManaged(version); }}><Icon name="menu" size={16} /></button>}
      </div>)}
      <div role="separator" />
      <button type="button" role="menuitem" tabIndex={-1} onClick={add}><Icon name="plus" size={15} />Add tailored resume…</button>
    </>}
  </div>, button.current?.closest(".ui-dialog") ?? document.body);
}

function AddTailoredResume({ app, scope, opener, onClose, onAdded }: {
  app: ApplicationDetail; scope?: WorkspaceRequestScope; opener: RefObject<HTMLButtonElement | null>; onClose: () => void; onAdded: () => Promise<void>;
}) {
  const [method, setMethod] = useState<"file" | "text">("file");
  const [file, setFile] = useState<File | null>(null);
  const [label, setLabel] = useState("");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const ready = method === "file" ? !!file : !!text.trim();
  const picker = useRef<HTMLInputElement>(null);
  const form = useId();
  async function save() {
    if (busy || !ready) return;
    setBusy(true); setError("");
    try {
      if (method === "file" && file) await api.uploadDocument("resume", file, { application_id: app.id, label: label.trim() || file.name });
      else await rest.createResume({ kind: "tailored", application_id: app.id, label: label.trim() || null, text: text.trim() }, scope);
    } catch (reason) { setError(String(reason)); setBusy(false); return; }
    onClose();
    await onAdded();
  }
  return <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }} returnFocusRef={opener}
    title="Add tailored resume" size="sm" footer={<>
      <Button variant="ghost" disabled={busy} onClick={onClose}>Cancel</Button>
      <Button type="submit" form={form} variant="primary" loading={busy} disabled={!ready}>Add resume</Button>
    </>}>
    <form id={form} className="resume-add-form" onSubmit={event => { event.preventDefault(); void save(); }}>
      <fieldset className="resume-add-method"><legend className="ui-visually-hidden">Resume source</legend>
        {(["file", "text"] as const).map(source => <label key={source}><input type="radio" name={form + "-method"} checked={method === source}
          onChange={() => setMethod(source)} /><span>{source === "file" ? "Upload file" : "Paste text"}</span></label>)}
      </fieldset>
      {method === "file" ? <div className="resume-add-file">
        <input ref={picker} type="file" accept={ACCEPT} aria-label="Resume file" hidden onChange={event => setFile(event.target.files?.[0] ?? null)} />
        <Button icon={<Icon name="upload" size={15} />} disabled={busy} onClick={() => picker.current?.click()}>{file ? "Change file…" : "Choose file…"}</Button>
        {file && <span title={file.name}>{file.name}</span>}
      </div> : <Field label="Resume text"><Textarea rows={4} value={text} onChange={event => setText(event.target.value)} /></Field>}
      <Field label="Resume name" optional><Input value={label} onChange={event => setLabel(event.target.value)} placeholder={file?.name ?? `${app.company} resume`} /></Field>
      {error && <Banner tone="danger">{error}</Banner>}
    </form>
  </Dialog>;
}
