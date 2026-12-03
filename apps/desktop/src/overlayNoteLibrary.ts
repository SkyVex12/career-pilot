import { accessRejected, rest, type OverlayNote } from "./api";

export interface NoteDraft {
  saved: OverlayNote;
  title: string;
  body: string;
  timer?: ReturnType<typeof setTimeout>;
  saving?: Promise<void>;
  issue?: "failed" | "conflict";
  loadingSaved?: boolean;
  loadSavedFailed?: boolean;
  deleting?: boolean;
}

const draft = (saved: OverlayNote): NoteDraft => ({ saved, title: saved.title, body: saved.body });
const dirty = (note: NoteDraft) => note.title !== note.saved.title || note.body !== note.saved.body;
const conflict = (error: unknown) => /HTTP (404|409)\b/.test(String(error));

/** One instance belongs to one desktop sign-in. The server owner and revision accompany every edit. */
export class OverlayNoteLibrary {
  notes: NoteDraft[] = [];
  selected: NoteDraft | undefined;
  limit = 0;
  loaded = false;
  loading = false;
  creating = false;
  loadFailed = false;
  createFailed = false;
  atServerLimit = false;
  accessLost = false;
  private accountId?: string;
  private pendingCreate?: { id: string; title: string; body: string };
  private version = 0;
  private listeners = new Set<() => void>();

  constructor(private readonly scope: string) {}

  snapshot = () => this.version;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  private notify() {
    this.version++;
    this.listeners.forEach(listener => listener());
  }

  // A credential can be rejected while other requests for this library are still in flight.
  private rejectAccess(error: unknown) {
    if (this.accessLost) return true;
    if (!accessRejected(error) && !/sign-in changed|signed-in account changed/i.test(String(error))) return false;
    this.accessLost = true;
    this.notes.forEach(note => clearTimeout(note.timer));
    this.notes = [];
    this.selected = undefined;
    this.accountId = undefined;
    this.loaded = false;
    this.loadFailed = false;
    this.createFailed = false;
    this.atServerLimit = false;
    this.pendingCreate = undefined;
    this.notify();
    return true;
  }

  async load() {
    if (this.accessLost || this.loading || this.creating) return;
    this.loading = true;
    this.loadFailed = false;
    this.notify();
    const startingVersion = this.version;
    try {
      const list = await rest.overlayNotes(this.scope, this.accountId);
      // An edit, creation, or deletion during this read takes precedence over its snapshot.
      if (this.version !== startingVersion) return;
      const existing = new Map(this.notes.map(note => [note.saved.id, note]));
      const retained = this.notes.filter(n => dirty(n) || n.issue || n.saving || n.deleting || n.loadingSaved);
      this.accountId = list.account_id;
      this.limit = list.limit;
      this.loaded = true;
      this.atServerLimit = false;
      const selectedId = this.selected?.saved.id;
      const fresh = list.notes.filter(n => !retained.some(local => local.saved.id === n.id));
      this.notes = [...retained, ...fresh.map(saved => {
        const previous = existing.get(saved.id);
        return previous ? Object.assign(previous, draft(saved)) : draft(saved);
      })];
      if (this.pendingCreate && this.notes.some(n => n.saved.id === this.pendingCreate?.id)) {
        this.pendingCreate = undefined;
        this.createFailed = false;
      }
      this.selected = this.notes.find(n => n.saved.id === selectedId) ?? this.notes[0];
    } catch (error) {
      if (!this.rejectAccess(error)) this.loadFailed = true;
    } finally {
      this.loading = false;
      this.notify();
    }
  }

  select(note: NoteDraft) {
    if (this.selected === note) return;
    if (this.selected) void this.flush(this.selected);
    this.selected = note;
    this.notify();
  }

  async create() {
    if (!this.accountId || this.creating || this.atServerLimit || this.notes.length >= this.limit) return;
    if (this.selected) void this.flush(this.selected);
    this.creating = true;
    this.createFailed = false;
    if (!this.pendingCreate) {
      const names = new Set(this.notes.map(note => note.title.trim()));
      let title = "Untitled note";
      for (let i = 2; names.has(title); i++) title = `Untitled note ${i}`;
      this.pendingCreate = { id: crypto.randomUUID(), title, body: "" };
    }
    const previous = this.selected;
    this.notify();
    try {
      // Keeping the same ID makes retry safe if the server committed but the response was lost.
      const note = draft(await rest.createOverlayNote(this.scope, this.accountId, this.pendingCreate));
      if (this.accessLost) return;
      this.pendingCreate = undefined;
      this.notes = [note, ...this.notes.filter(n => n.saved.id !== note.saved.id)];
      if (this.selected === previous) this.selected = note;
      return note;
    } catch (error) {
      if (!this.rejectAccess(error)) {
        this.atServerLimit = /up to \d+ notes/i.test(String(error));
        this.createFailed = !this.atServerLimit;
      }
    } finally {
      this.creating = false;
      this.notify();
      if (this.atServerLimit) void this.load();
    }
  }

  edit(note: NoteDraft, field: "title" | "body", value: string) {
    note[field] = value;
    clearTimeout(note.timer);
    if (note.issue !== "conflict") {
      note.issue = undefined;
      note.timer = setTimeout(() => void this.flush(note), 400);
    }
    this.notify();
  }

  flush(note: NoteDraft): Promise<void> | undefined {
    clearTimeout(note.timer);
    if (note.saving || note.deleting || note.issue || !dirty(note) || !this.accountId) return note.saving;
    const accountId = this.accountId;
    const save = async () => {
      try {
        // Only one write per note can run. If typing continues, send the newest text with
        // the revision acknowledged by the previous write, including after the panel closes.
        while (!this.accessLost && dirty(note)) {
          const saved = await rest.updateOverlayNote(this.scope, accountId, note.saved.id, {
            title: note.title, body: note.body, revision: note.saved.revision,
          });
          if (this.accessLost) return;
          note.saved = saved;
        }
      } catch (error) {
        if (!this.rejectAccess(error)) note.issue = conflict(error) ? "conflict" : "failed";
      }
    };
    note.saving = save().finally(() => {
      note.saving = undefined;
      this.notify();
    });
    this.notify();
    return note.saving;
  }

  flushAll = () => {
    this.notes.forEach(note => { void this.flush(note); });
  };

  async retry(note: NoteDraft) {
    note.issue = undefined;
    await this.flush(note);
    this.notify();
  }

  async loadSaved(note: NoteDraft) {
    if (!this.accountId || note.loadingSaved) return;
    note.loadingSaved = true;
    note.loadSavedFailed = false;
    this.notify();
    try {
      // The user explicitly chose to replace this draft with the saved version.
      const remote = await rest.overlayNotes(this.scope, this.accountId);
      if (this.accessLost) return;
      const saved = remote.notes.find(n => n.id === note.saved.id);
      if (saved) Object.assign(note, draft(saved), { issue: undefined });
      else this.forget(note);
    } catch (error) {
      if (!this.rejectAccess(error)) note.loadSavedFailed = true;
    } finally {
      note.loadingSaved = false;
      this.notify();
    }
  }

  private forget(note: NoteDraft) {
    this.notes = this.notes.filter(n => n !== note);
    if (this.selected === note) this.selected = this.notes[0];
  }

  async remove(note: NoteDraft) {
    if (!this.accountId || note.deleting) return;
    clearTimeout(note.timer);
    note.deleting = true;
    this.notify();
    try {
      await note.saving;
      if (this.accessLost) return;
      await rest.deleteOverlayNote(this.scope, this.accountId, note.saved.id, note.saved.revision);
      if (this.accessLost) return;
      this.forget(note);
    } catch (error) {
      if (this.rejectAccess(error)) return;
      if (/HTTP 404\b/.test(String(error))) {
        this.forget(note);
        return;
      }
      if (conflict(error)) note.issue = "conflict";
      throw error;
    } finally {
      note.deleting = false;
      this.notify();
    }
  }
}

export function saveStatus(note?: NoteDraft) {
  if (!note) return "";
  if (note.issue) return "Unsaved";
  return note.saving || dirty(note) ? "Saving…" : "Saved";
}
