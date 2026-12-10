import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { OverlayNoteLibrary, saveStatus, type NoteDraft } from "./overlayNoteLibrary";
import { Button, ConfirmDialog, IconButton } from "./ui";
import { Icon } from "./ui/Icon";
import { PaneDivider } from "./PaneDivider";
import "./overlayNotes.css";

interface Props {
  open: boolean;
  accountScope: string;
  onClose: () => void;
}

export function OverlayNotes(props: Props) {
  return <AccountNotes key={props.accountScope} {...props} />;
}

function AccountNotes({ open, accountScope, onClose }: Props) {
  const [library] = useState(() => new OverlayNoteLibrary(accountScope));
  useSyncExternalStore(library.subscribe, library.snapshot);
  const [showList, setShowList] = useState(true);
  const [deleting, setDeleting] = useState<NoteDraft | null>(null);
  const title = useRef<HTMLInputElement>(null);
  const selected = library.selected;
  const atLimit = library.atServerLimit || (library.loaded && library.notes.length >= library.limit);

  useEffect(() => {
    if (!open) return;
    void library.load();
    window.addEventListener("pagehide", library.flushAll);
    return () => {
      window.removeEventListener("pagehide", library.flushAll);
      library.flushAll();
    };
  }, [library, open]);

  useEffect(() => {
    setDeleting(null);
  }, [selected?.saved.id, open]);

  if (!open) return null;

  const create = async () => {
    const created = await library.create();
    if (created && library.selected === created) {
      title.current?.focus();
      title.current?.select();
    }
  };

  return <><section id="overlay-notes" aria-label="Notes" className="ov-notes" onKeyDown={event => {
    if (event.key === "Escape" && !event.nativeEvent.isComposing && !deleting) {
      event.stopPropagation();
      onClose();
    }
  }}>
    <div className="ov-notes-heading">
      <h2>Notes</h2>
      {library.loaded && <span className="ov-notes-count" aria-label={`${library.notes.length} of ${library.limit} notes`}>{library.notes.length} / {library.limit}</span>}
      <span className="ov-notes-status" role="status">{library.creating ? "Creating…" : saveStatus(selected)}</span>
      {!library.accessLost && <><IconButton label={showList ? "Hide note list" : "Show note list"} aria-expanded={showList} aria-controls="overlay-notes-list" size="sm" icon={<Icon name="split" size={15} />} onClick={() => setShowList(!showList)} />
      <IconButton label="Delete note" size="sm" icon={<Icon name="trash" size={15} />} disabled={!selected || selected.deleting || selected.loadingSaved} onClick={() => setDeleting(selected ?? null)} /></>}
      <IconButton label="Close notes" size="sm" icon={<Icon name="close" size={15} />} onClick={onClose} />
    </div>
    {library.accessLost ? <p className="ov-notes-message" role="alert">Sign in again to access your notes.</p> : <>
    {(library.loadFailed || library.createFailed) && <div className="ov-notes-message" role="alert">
      <span>{library.loadFailed ? "Couldn’t load your notes." : "Couldn’t create the note."}</span>
      <Button size="sm" variant="ghost" onClick={() => void (library.loadFailed ? library.load() : create())}>Retry</Button>
    </div>}
    {library.atServerLimit && !library.loadFailed && <div className="ov-notes-message" role="status">
      <span>Your account has reached its note limit.</span>
      <Button size="sm" variant="ghost" disabled={library.loading} onClick={() => void library.load()}>Refresh notes</Button>
    </div>}
    <div className="ov-notes-content">
      <div className="ov-notes-sidebar" id="overlay-notes-list" hidden={!showList}>
        <Button className="ov-notes-new" size="sm" disabled={!library.loaded || library.creating || atLimit}
          title={atLimit ? `All ${library.limit} notes are in use` : undefined} onClick={() => void create()}>
          <span aria-hidden="true">+ </span>New note
        </Button>
        <ul aria-label="Saved notes">
          {library.notes.map(note => {
            const name = note.title.trim() || "Untitled note";
            return <li key={note.saved.id}><button type="button" title={name} aria-current={selected === note ? "true" : undefined} onClick={() => library.select(note)}>
              <span>{name}</span>{note.issue && <span className="ov-notes-unsaved" aria-label="Unsaved">•</span>}
            </button></li>;
          })}
        </ul>
      </div>
      {showList && <PaneDivider pane="note-list" label="Resize saved notes list" />}
      {selected ? <div className="ov-notes-editor">
        <input ref={title} aria-label="Note title" placeholder="Untitled note" maxLength={160} disabled={selected.deleting || selected.loadingSaved} value={selected.title}
          onChange={e => library.edit(selected, "title", e.target.value)} onBlur={() => void library.flush(selected)} />
        <textarea aria-label="Note text" placeholder="Write a note…" maxLength={50_000} disabled={selected.deleting || selected.loadingSaved} value={selected.body}
          onChange={e => library.edit(selected, "body", e.target.value)} onBlur={() => void library.flush(selected)} />
        {selected.issue && <div className="ov-notes-message" role="alert">
          <span>{selected.issue === "conflict" ? (selected.loadSavedFailed ? "Couldn’t load the saved version." : "The saved version changed.") : "Couldn’t save these edits."}</span>
          {selected.issue === "conflict"
            ? <Button size="sm" variant="ghost" loading={selected.loadingSaved} onClick={() => void library.loadSaved(selected)}>Load saved version</Button>
            : <Button size="sm" variant="ghost" onClick={() => void library.retry(selected)}>Retry save</Button>}
        </div>}
      </div> : <div className="ov-notes-empty">
        <span>{library.loaded ? "No saved notes yet." : library.loading ? "Loading notes…" : ""}</span>
        {!showList && library.loaded && <Button size="sm" onClick={() => void create()} disabled={library.creating}>New note</Button>}
      </div>}
    </div>
    <ConfirmDialog open={!!deleting} onOpenChange={value => { if (!value) setDeleting(null); }} title="Delete this note?" confirmLabel="Delete note"
      onConfirm={() => deleting && library.remove(deleting)}>
      “{deleting?.title.trim() || "Untitled note"}” will be permanently deleted from your account.
    </ConfirmDialog>
    </>}
  </section><PaneDivider pane="notes" label="Resize notes" /></>;
}
