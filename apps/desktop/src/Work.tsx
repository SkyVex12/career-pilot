import "./feature-pages.css";
import * as RadixTabs from "@radix-ui/react-tabs";
import { PersonalAI, type SessionMcpContext } from "./PersonalAI";
import { Ask, ChatMark, openAsk, type AskEntry } from "./Ask";
// Work: the companies the user works at (apart from the jobs they apply to), and per company a
// daily work log, its engineering context (documents kept as searchable sections and facts,
// with a box to test a question against them) and its facts.
// Standup and meeting calls answer from these (the Call screen picks the company).
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { api, rest, POLL_READ, type AskResult, type CompanyDocument, type DocumentDetail, type Employer, type MemoryItem, type Proposal, type WorkLog } from "./api";
import { ACCEPT, TEXT_ACCEPT, plural, useOnShow, useReplacementPicker, when } from "./shared";
import { DataActivity, usePolling } from "./usePolling";
import { Icon, type IconName } from "./ui/Icon";
import { MotionDisclosure } from "./ui/MotionDisclosure";
import { KIND_LABELS, QUESTION_TYPE_LABELS, byKind, itemDetails, itemLine, localDay } from "./workday";
import {
  Badge,
  Banner,
  Button,
  Card,
  ConfirmDialog,
  Dialog,
  EmptyState,
  Field,
  IconButton,
  Input,
  List,
  ListRow,
  ListState,
  Menu,
  Select,
  SkeletonList,
  Spinner,
  Textarea,
  required,
  useToast,
} from "./ui";

const workTabs = [
  ["log", "Work log", "notebook"],
  ["material", "Documents", "document"],
  ["facts", "Saved facts", "layers"],
  ["personal", "AI context", "plug"],
] as const;

function workActionLabel(icon: IconName, label: string) {
  return <span className="rd-work-menu-label"><Icon name={icon} size={16} />{label}</span>;
}

function CompanyIllustration() {
  return <svg className="rd-work-building" viewBox="0 0 120 64" width="120" height="64" fill="none"
    strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
    <path className="rd-building-ground" d="M12 57h74l18-11M22 61h37" />
    <g className="rd-building-wing">
      <path d="m58 34 10-7h27l-10 7z" />
      <path d="M58 34h27v21H58zm27 0 10-7v21l-10 7z" />
      <path className="rd-building-glass" d="M67 40h4v4h-4zm9 0h4v4h-4z" />
    </g>
    <g className="rd-building-tower">
      <path className="rd-building-roof" d="m31 18 11-8h29l-11 8z" />
      <path className="rd-building-side" d="m60 18 11-8v39l-11 8z" />
      <path className="rd-building-face" d="M31 18h29v39H31z" />
      <path className="rd-building-glass" d="M37 25h5v5h-5zm10 0h5v5h-5zM37 35h5v5h-5zm10 0h5v5h-5z" />
      <path d="M42 57V46h8v11m14-33 3-2m-3 11 3-2m-3 11 3-2" />
    </g>
  </svg>;
}

export function Work({ active = true, askEntry, onOpenMcp, onOpenWorkLaptop }: {
  active?: boolean; askEntry?: AskEntry | null;
  onOpenWorkLaptop?: () => void;
  onOpenMcp?: (context: SessionMcpContext, trigger: HTMLButtonElement) => void;
}) {
  const [asking, setAsking] = useState(false);
  const [askOpened, setAskOpened] = useState(false);
  const [chatEntry, setChatEntry] = useState<AskEntry | null>(null);
  const lastChatCompany = useRef<string | null | undefined>(undefined);
  const entryNumber = useRef(0);
  useEffect(() => {
    if (!askEntry) return;
    setChatEntry({ scope: askEntry.scope, n: ++entryNumber.current });
    setAsking(true);
    setAskOpened(true);
  }, [askEntry?.n]);
  const [employers, setEmployers] = useState<Employer[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState<"add" | "edit" | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [tab, setTab] = useState("log");
  const toast = useToast();

  const load = useCallback(async () => {
    try {
      const list = (await rest.employers()).employers;
      setEmployers(list);
      setSelected((cur) => (cur && list.some((e) => e.id === cur) ? cur : (list.find((e) => e.current && e.status === "active") ?? list[0])?.id ?? null));
      setError(null);
    } catch (e) {
      setError(String(e));
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);
  useOnShow(active, load);

  const employer = employers?.find((e) => e.id === selected) ?? null;
  const roleId = useId();
  const headingId = useId();
  const role = [employer?.title, employer?.team].filter(Boolean).join(" · ");
  const toggleChat = () => {
    const companyId = employer?.id ?? null;
    if (asking) {
      lastChatCompany.current = companyId;
    } else if (!askOpened || lastChatCompany.current !== companyId) {
      setChatEntry({ scope: companyId ? { kind: "company", id: companyId } : { kind: "auto" }, n: ++entryNumber.current });
    }
    setAskOpened(true);
    setAsking(!asking);
  };
  const archive = async (e: Employer) => {
    const to = e.status === "archived" ? "active" : "archived";
    try {
      await rest.updateEmployer(e.id, { status: to });
      await load();
      toast({
        tone: "success",
        text: to === "archived" ? `Archived ${e.name}.` : `${e.name} is active again.`,
        action: {
          label: "Undo",
          onClick: () => {
            rest.updateEmployer(e.id, { status: e.status }).then(load, (err) => toast({ tone: "error", text: String(err) }));
          },
        },
      });
    } catch (err) {
      toast({ tone: "error", text: String(err) });
    }
  };

  return (
    <section className="work-workspace feature-page" aria-labelledby={headingId}>
      <h1 id={headingId} className="ui-visually-hidden">Work context</h1>
      {!asking && <header className="rd-work-head">
        {employer && <div className="rd-work-company">
          <span className="rd-work-company-mark"><Icon name="work" size={23} /></span>
          <div className="rd-work-company-details">
            <Select aria-label="Company" aria-describedby={role ? roleId : undefined} value={selected ?? ""} popupMinWidth={260} onChange={(e) => setSelected(e.target.value)}>
              {employers?.map((e) => <option key={e.id} value={e.id}>
                {e.name}{e.status === "archived" ? " (archived)" : e.current ? "" : " (past)"}
              </option>)}
            </Select>
            {role && <span id={roleId} className="rd-work-role" title={role}><bdi>{role}</bdi></span>}
          </div>
        </div>}
        <div className="rd-work-company-actions" data-tour={!employers ? "work-context" : undefined}>
          <Button variant="secondary" aria-label="Ask a question" icon={<ChatMark size={17} />} onClick={toggleChat}>Ask</Button>
          {employer && <Menu
            label="Company actions"
            trigger={<Icon name="menu" size={18} />}
            items={[
              { label: workActionLabel("plus", "Add company"), onSelect: () => setForm("add") },
              { label: workActionLabel("edit", "Edit company…"), onSelect: () => setForm("edit") },
              { label: employer.status === "archived" ? workActionLabel("restore", "Unarchive") : workActionLabel("archive", "Archive"), hint: "Archived companies are not offered for sessions", onSelect: () => archive(employer) },
              "separator",
              { label: workActionLabel("trash", "Delete all its data…"), danger: true, onSelect: () => setDeleting(true) },
            ]}
          />}
        </div>
      </header>}
      {askOpened && <div hidden={!asking}><Ask active={active && asking} entry={chatEntry} onBack={toggleChat} /></div>}
      <div hidden={asking}>
      {!employers && !error && <SkeletonList rows={3} label="Loading companies" />}
      {error && <Banner tone="danger" title={employers ? "Could not refresh your companies" : "Could not load your companies"} action={<Button size="sm" onClick={load}>Retry</Button>}>{error}</Banner>}
      {!employers ? null : employers.length === 0 ? (
        <EmptyState
          icon={<CompanyIllustration />}
          title="Add your first company"
          action={
            <Button variant="primary" data-tour="work-context" icon={<Icon name="plus" size={15} />} onClick={() => setForm("add")}>
              Add company
            </Button>
          }
        />
      ) : (
        employer && (
          <RadixTabs.Root value={tab} onValueChange={setTab} className="ui-tabs rd-work-tabs">
            <RadixTabs.List aria-label="Company" className="ui-tablist rd-work-tablist" data-tour="work-context">
              {workTabs.map(([value, label, icon]) => (
                <RadixTabs.Trigger key={value} value={value} className="ui-tab">
                  <Icon name={icon} size={17} /><span>{label}</span>
                  {value === "material" && !!employer.pending_proposals && <span className="ui-tab-count">{employer.pending_proposals}</span>}
                </RadixTabs.Trigger>
              ))}
            </RadixTabs.List>
            <RadixTabs.Content value="log" className="ui-tabpanel">
              <DataActivity.Provider value={active && !asking && tab === "log"}><LogTab key={employer.id} employer={employer} /></DataActivity.Provider>
            </RadixTabs.Content>
            <RadixTabs.Content value="material" className="ui-tabpanel">
              <DataActivity.Provider value={active && !asking && tab === "material"}><MaterialTab key={employer.id} employer={employer} onDecided={load} /></DataActivity.Provider>
            </RadixTabs.Content>
            <RadixTabs.Content value="facts" className="ui-tabpanel">
              <DataActivity.Provider value={active && !asking && tab === "facts"}><FactsTab key={employer.id} employer={employer} onDecided={load} /></DataActivity.Provider>
            </RadixTabs.Content>
            <RadixTabs.Content forceMount value="personal" className="ui-tabpanel" hidden={tab !== "personal"}>
              <PersonalAI companyName={employer.name} companyId={employer.id} onOpenMcp={onOpenMcp} onOpenWorkLaptop={onOpenWorkLaptop} />
            </RadixTabs.Content>
          </RadixTabs.Root>
        )
      )}
      {employers && !employer && <details className="work-personal-context feature-disclosure">
        <summary><Icon name="plug" size={17} />Context from my AI<Icon name="chevronDown" size={15} /></summary><PersonalAI onOpenMcp={onOpenMcp} onOpenWorkLaptop={onOpenWorkLaptop} />
      </details>}
      </div>
      <EmployerForm
        open={form !== null}
        employer={form === "edit" ? employer : null}
        onOpenChange={(o) => !o && setForm(null)}
        onSaved={async (e) => {
          await load();
          setSelected(e.id);
        }}
      />
      {employer && (
        <ConfirmDialog
          open={deleting}
          onOpenChange={setDeleting}
          title={`Delete everything for ${employer.name}?`}
          typed={employer.name}
          confirmLabel="Delete all data"
          onConfirm={async () => {
            await rest.deleteEmployer(employer.id, employer.name);
            toast({ tone: "success", text: `Deleted ${employer.name} and its data.` });
            setSelected(null);
            await load();
          }}
        >
          Its work logs and attachments, documents, facts, and its standup and meeting sessions with their transcripts. This cannot be undone.
        </ConfirmDialog>
      )}
    </section>
  );
}

/** Field checks for a company: a name, and an end that is not before the start. */
export function checkEmployer(f: { name: string; started: string; ended: string }): { name?: string; ended?: string } {
  const out: { name?: string; ended?: string } = {};
  const n = required(f.name, "the company's name");
  if (n) out.name = n;
  if (f.started && f.ended && f.ended < f.started) out.ended = "The end can't be before the start.";
  return out;
}

function EmployerForm({ open, employer, onOpenChange, onSaved }: { open: boolean; employer: Employer | null; onOpenChange: (o: boolean) => void; onSaved: (e: Employer) => void }) {
  const [name, setName] = useState("");
  const [title, setTitle] = useState("");
  const [team, setTeam] = useState("");
  const [started, setStarted] = useState("");
  const [ended, setEnded] = useState("");
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    setName(employer?.name ?? "");
    setTitle(employer?.title ?? "");
    setTeam(employer?.team ?? "");
    setStarted(employer?.started_on ?? "");
    setEnded(employer?.ended_on ?? "");
    setTouched(false);
    setError(null);
  }, [open, employer]);
  const checks = checkEmployer({ name, started, ended });
  const save = async () => {
    setTouched(true);
    if (Object.keys(checks).length) return;
    setBusy(true);
    setError(null);
    const fields = { name: name.trim(), title: title.trim(), team: team.trim(), started_on: started || null, ended_on: ended || null };
    try {
      const out = employer ? await rest.updateEmployer(employer.id, fields) : await rest.createEmployer(fields);
      onOpenChange(false);
      onSaved(out);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={employer ? `Edit ${employer.name}` : "Add a company"}
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button variant="primary" loading={busy} onClick={save}>
            {employer ? "Save" : "Add company"}
          </Button>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <Field label="Company" error={touched ? (checks.name ?? null) : null}>
          <Input value={name} onChange={(e) => setName(e.target.value)} onBlur={() => setTouched(true)} />
        </Field>
        <div className="form-2">
          <Field label="Your role" optional>
            <Input value={title} onChange={(e) => setTitle(e.target.value)} />
          </Field>
          <Field label="Team" optional>
            <Input value={team} onChange={(e) => setTeam(e.target.value)} />
          </Field>
        </div>
        <div className="form-2">
          <Field label="Started" optional>
            <Input type="date" value={started} onChange={(e) => setStarted(e.target.value)} />
          </Field>
          <Field label="Ended" optional hint="Empty while you work there." error={touched ? (checks.ended ?? null) : null}>
            <Input type="date" value={ended} onChange={(e) => setEnded(e.target.value)} />
          </Field>
        </div>
        {error && <Banner tone="danger">{error}</Banner>}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}

// --- Log ---------------------------------------------------------------------------------------

function shiftDay(day: string, by: number): string {
  const d = new Date(`${day}T12:00:00`);
  d.setDate(d.getDate() + by);
  return localDay(d);
}

const journalDayFormat = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" });

function LogTab({ employer }: { employer: Employer }) {
  const [day, setDay] = useState(localDay());
  const [entries, setEntries] = useState<WorkLog[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [dirty, setDirty] = useState(false);
  const [editing, setEditing] = useState(false);
  const drafts = useRef(new Map<string, { text: string; revision?: number; conflict: boolean; latest: string | null }>());
  const editor = useRef<HTMLTextAreaElement>(null);
  const editAction = useRef<HTMLButtonElement>(null);
  const moveFocus = useRef(false);
  const [draftRevision, setDraftRevision] = useState<number | undefined>(undefined);
  const [conflict, setConflict] = useState(false);
  const [latestLog, setLatestLog] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [panel, setPanel] = useState<"history" | "facts" | null>(null);
  const dateInput = useRef<HTMLInputElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const toast = useToast();

  const load = useCallback(async () => {
    try {
      setEntries((await rest.logs(employer.id)).logs);
      setError(null);
    } catch (e) {
      setError(String(e));
    }
  }, [employer.id]);
  useEffect(() => {
    load();
  }, [load]);
  useOnShow(true, load);
  const entry = entries?.find((e) => e.day === day) ?? null;
  const writing = entries !== null && (editing || !entry);
  useEffect(() => {
    if (!moveFocus.current) return;
    (writing ? editor.current : editAction.current)?.focus({ preventScroll: true });
    moveFocus.current = false;
  }, [writing]);
  useEffect(() => {
    if (!dirty) { setText(entry?.text ?? ""); setDraftRevision(entry ? entry.revision : -1); }
  }, [entry?.text, entry?.revision, day]); // eslint-disable-line react-hooks/exhaustive-deps
  usePolling(async () => {
    try {
      const status = await rest.workStatus(employer.id);
      if (entries?.some(entry => status.work_logs.find(item => item.id === entry.id)?.status !== entry.status)) {
        setEntries((await rest.logs(employer.id, undefined, POLL_READ)).logs);
      }
      setError(null);
    } catch (e) { setError(String(e)); return false; }
  }, 3000, entries?.some((e) => e.status === "extracting") ?? false, { key: employer.id });

  const go = (d: string) => {
    if (busy) return;
    setPanel(null);
    if (d === day) return;
    if (dirty) drafts.current.set(day, { text, revision: draftRevision, conflict, latest: latestLog });
    const stored = drafts.current.get(d);
    const saved = entries?.find(log => log.day === d);
    setDay(d);
    setText(stored ? stored.text : saved?.text ?? "");
    setDirty(Boolean(stored));
    setEditing(Boolean(stored));
    setConflict(stored?.conflict ?? false);
    setLatestLog(stored?.latest ?? null);
    setDraftRevision(stored ? stored.revision : saved ? saved.revision : -1);
  };
  const cancel = () => {
    drafts.current.delete(day);
    setText(entry?.text ?? "");
    setDraftRevision(entry ? entry.revision : -1);
    setDirty(false); setConflict(false); setLatestLog(null);
    moveFocus.current = Boolean(entry);
    setEditing(false);
    if (!entry) editor.current?.focus();
  };
  const rememberSaved = (saved: WorkLog) => {
    setEntries(current => [saved, ...(current ?? []).filter(item => item.id !== saved.id)]);
    setDraftRevision(saved.revision); setConflict(false); setLatestLog(null); setDirty(false);
    drafts.current.delete(day);
  };
  const save = async () => {
    if (!text.trim()) return;
    setBusy(true);
    try {
      const saved = await rest.putLog(employer.id, day, text, draftRevision);
      rememberSaved(saved);
      moveFocus.current = true;
      setEditing(false);
      await load();
      toast({ tone: "success", text: "Saved. Its facts are being read." });
    } catch (e) {
      if (String(e).includes("HTTP 409")) setConflict(true);
      toast({ tone: "error", text: String(e) });
    } finally {
      setBusy(false);
    }
  };
  const attach = async (f: File) => {
    setBusy(true);
    try {
      if (dirty || !entry) {
        const saved = await rest.putLog(employer.id, day, text, draftRevision);
        rememberSaved(saved);
      }
      setEditing(true);
      await api.uploadCompanyFile(`/employers/${employer.id}/logs/${day}/attachments`, f);
      await load();
    } catch (e) {
      if (String(e).includes("HTTP 409")) setConflict(true);
      toast({ tone: "error", text: `${f.name}: ${e}` });
    } finally {
      setBusy(false);
    }
  };

  const reloadConflict = async () => {
    setBusy(true);
    try {
      const latest = await rest.log(employer.id, day, { refresh: true });
      setEntries(current => [latest, ...(current ?? []).filter(item => item.id !== latest.id)]);
      setDraftRevision(latest.revision); setLatestLog(latest.text); setConflict(false);
    } catch (e) { toast({ tone: "error", text: String(e) }); }
    finally { setBusy(false); }
  };

  return (
    <div className="rd-journal">
      <header className="rd-journal-head">
        <div className="rd-journal-datebar">
        <IconButton label="Previous day" icon={<Icon name="chevronRight" size={18} />} className="rd-work-previous" variant="subtle" disabled={busy} onClick={() => go(shiftDay(day, -1))} />
        <label className="rd-journal-date">
          <Icon name="calendar" size={19} />
          <span aria-hidden="true">{new Date(day + "T12:00:00").toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" })}</span>
          <Icon name="chevronDown" size={14} />
          <Input ref={dateInput} type="date" aria-label="Day" value={day} disabled={busy} onChange={(e) => go(e.target.value || localDay())} />
        </label>
        <IconButton label="Next day" icon={<Icon name="chevronRight" size={18} />} variant="subtle" disabled={busy} onClick={() => go(shiftDay(day, 1))} />
        {day !== localDay() && <Button size="sm" variant="ghost" disabled={busy} onClick={() => go(localDay())}>Today</Button>}
        </div>
        <div className="rd-journal-head-actions">
          <Button size="sm" variant="ghost" icon={<Icon name="history" size={16} />} className="rd-journal-history-trigger"
            aria-controls="work-journal-history" aria-expanded={panel === "history"}
            onClick={() => setPanel(panel === "history" ? null : "history")}>Past entries</Button>
          {entry && !writing && <Button ref={editAction} size="sm" variant="secondary" className="rd-journal-edit" icon={<Icon name="edit" size={16} />}
            onClick={() => { moveFocus.current = true; setEditing(true); }}>Edit entry</Button>}
        </div>
      </header>
      <MotionDisclosure open={panel === "history"} id="work-journal-history">
        <section className="rd-journal-panel" aria-label="Past entries">
          <ListState items={entries} error={error} onRetry={load} loadingLabel="the work log" empty={<p className="ui-field-hint">No entries saved yet.</p>}>
            {logs => <ul className="rd-journal-history">
              {logs.map(log => {
                const selected = log.day === day;
                const preview = log.text.trimStart();
                return <li key={log.id}>
                  <button type="button" className="rd-journal-history-row" disabled={busy}
                    aria-current={selected || undefined} onClick={() => {
                      go(log.day);
                      dateInput.current?.focus({ preventScroll: true });
                    }}>
                    <time dateTime={log.day}>{journalDayFormat.format(new Date(log.day + "T12:00:00"))}</time>
                    <span className="rd-journal-preview">{preview.length > 200 ? preview.slice(0, 200).trimEnd() + "…" : preview}</span>
                    <span className="rd-journal-status"><LogStatus log={log} short /></span>
                    <Icon name={selected ? "check" : "chevronRight"} size={15} />
                  </button>
                </li>;
              })}
            </ul>}
          </ListState>
        </section>
      </MotionDisclosure>
      {error && <Banner tone="danger" title="Work log unavailable" action={<Button size="sm" onClick={load}>Retry</Button>}>{error}</Banner>}
      {entries === null && !error && <SkeletonList rows={2} label="Loading the work log" />}
      <div className="rd-journal-entry">
        {entry && !writing && <article className="rd-journal-reading" aria-label="Journal entry"><p>{entry.text}</p>
          {(entry.status === "failed" || entry.status === "extracting") && <LogStatus log={entry} />}
        </article>}
        {writing && <div className="rd-journal-compose">
          <Textarea ref={editor} aria-label="Work log entry" disabled={busy} rows={4} placeholder="Write an entry for this day…" value={text}
            onChange={e => { setText(e.target.value); setDirty(true); }} />
          <div className="rd-journal-toolbar">
            <input
              ref={file}
              type="file"
              accept={ACCEPT}
              hidden
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = "";
                if (f) attach(f);
              }}
            />
            <Button variant="ghost" icon={<Icon name="paperclip" size={16} />} disabled={busy || entries === null || !text.trim()} onClick={() => file.current?.click()} title={!text.trim() ? "Write the day's log first" : undefined}>
              Attach file
            </Button>
            {entry && (
              <IconButton label="Delete this day…" icon={<Icon name="trash" size={16} />} variant="subtle" disabled={busy} onClick={() => setDeleting(true)} />
            )}
            <span className="ui-spacer" />
            {(entry || dirty) && <Button size="sm" variant="ghost" disabled={busy} onClick={cancel}>Cancel</Button>}
            <Button variant="primary" icon={<Icon name="check" size={16} />} disabled={entries === null || conflict || !text.trim() || (!dirty && entry?.status !== "failed")} loading={busy} onClick={save}>
              Save
            </Button>
          </div>
        </div>}
        {conflict && <Banner tone="warning" title="This work log changed" action={<Button size="sm" loading={busy} onClick={reloadConflict}>Load latest log</Button>}>Your draft is preserved. Load the saved version before saving again.</Banner>}
        {latestLog !== null && <Card title="Latest saved log"><p>Your draft is preserved above. Review the saved version before saving again.</p><div className="feature-prose">{latestLog || "No saved text."}</div></Card>}
        {entry && entry.attachments.length > 0 && (
          <ul className="work-files" aria-label="Attachments">
            {entry.attachments.map((a) => (
              <li key={a.id}>
                <Icon name="paperclip" size={15} /> <span className="ui-truncate" title={a.name}>{a.name}</span> <span className="ui-muted">{Math.ceil(a.size_bytes / 1024)} KB</span>
                {writing && <RemoveAttachment name={a.name} onRemove={() => rest.deleteCompanyDocument(employer.id, a.id).then(load)} />}
              </li>
            ))}
          </ul>
        )}
      </div>
      <button type="button" className="rd-journal-facts-trigger" aria-controls="work-journal-facts"
        aria-expanded={panel === "facts"} onClick={() => setPanel(panel === "facts" ? null : "facts")}>
        <Icon name="layers" size={16} /><span>Extracted facts</span>
        {Boolean(entry?.items?.length) && <span className="rd-journal-count">{entry?.items?.length}</span>}
        <Icon name="chevronDown" size={14} />
      </button>
      <MotionDisclosure open={panel === "facts"} id="work-journal-facts">
        <section className="rd-journal-panel" aria-label="Extracted facts">
        {entry?.items?.length
          ? <Facts items={entry.items} onChanged={load} />
          : <p className="ui-field-hint">No facts for this date.</p>}
        </section>
      </MotionDisclosure>
      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title={`Delete the log for ${day}?`}
        confirmLabel="Delete log"
        onConfirm={async () => {
          await rest.deleteLog(employer.id, day);
          drafts.current.delete(day);
          setEntries(current => (current ?? []).filter(log => log.day !== day));
          setText(""); setDirty(false); setEditing(false);
          setConflict(false); setLatestLog(null); setDraftRevision(-1);
          await load();
        }}
      >
        The facts that came from it are deleted too.
      </ConfirmDialog>
    </div>
  );
}

function RemoveAttachment({ name, onRemove }: { name: string; onRemove: () => Promise<unknown> }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <IconButton label={`Remove ${name}`} icon="✕" size="sm" onClick={() => setOpen(true)} />
      <ConfirmDialog open={open} onOpenChange={setOpen} title="Remove attachment?" confirmLabel="Remove" onConfirm={onRemove}>
        <strong className="rd-work-confirm-target">{name}</strong>
        <p>The file and its extracted facts will be deleted.</p>
      </ConfirmDialog>
    </>
  );
}

function LogStatus({ log, short }: { log: WorkLog; short?: boolean }) {
  switch (log.status) {
    case "extracting":
      return <Badge tone="warning">Reading</Badge>;
    case "extracted":
      return <Badge tone="success">{plural(log.items?.length ?? 0, "fact")}</Badge>;
    case "failed":
      return <Badge tone="danger">{short ? "Not read" : "Could not read it; save again"}</Badge>;
    default:
      return <Badge tone="neutral">Saved</Badge>;
  }
}

// --- Material ------------------------------------------------------------------------------------

const readingDocument = (doc: CompanyDocument) => doc.status === "uploaded" || doc.status === "ingesting";

function MaterialTab({ employer, onDecided }: { employer: Employer; onDecided: () => void }) {
  const [docs, setDocs] = useState<CompanyDocument[] | null>(null);
  const [proposals, setProposals] = useState<Proposal[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [writing, setWriting] = useState(false);
  const [editing, setEditing] = useState<CompanyDocument | null>(null);
  const [confirm, setConfirm] = useState<{ title: string; body: string; label: string; run: () => Promise<unknown> } | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [guidelines, setGuidelines] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  const toast = useToast();

  const load = useCallback(async () => {
    try {
      const [d, p] = await Promise.all([rest.companyDocuments(employer.id), rest.proposals(employer.id)]);
      setDocs(d.documents);
      setProposals(p.proposals);
      setError(null);
    } catch (e) {
      setError(String(e));
    }
  }, [employer.id]);
  useEffect(() => {
    load();
  }, [load]);
  useOnShow(true, load);
  usePolling(async () => {
    try {
      const status = await rest.workStatus(employer.id);
      if (docs?.some(doc => status.documents.find(item => item.id === doc.id)?.status !== doc.status)) {
        const [d, p] = await Promise.all([rest.companyDocuments(employer.id, POLL_READ), rest.proposals(employer.id, POLL_READ)]);
        setDocs(d.documents); setProposals(p.proposals);
      }
      setError(null);
    } catch (e) { setError(String(e)); return false; }
  }, 3000, docs?.some(readingDocument) ?? false, { key: employer.id });

  const upload = async (f: File, replaceId?: string): Promise<boolean> => {
    setBusy(true);
    try {
      const path = `/employers/${employer.id}/documents`;
      await api.uploadCompanyFile(replaceId ? `${path}/${encodeURIComponent(replaceId)}/replace` : path, f);
      await load();
      const message = replaceId
        ? `Reading ${f.name} as the replacement.`
        : `Uploaded ${f.name}. It is being read; answers can use it in a minute.`;
      toast({ tone: "success", text: message });
      return true;
    } catch (e) {
      toast({ tone: "error", text: `${f.name}: ${e}` });
      if (replaceId) await load();
      return false;
    } finally {
      setBusy(false);
    }
  };
  const replacement = useReplacementPicker(TEXT_ACCEPT, (id, selected) => { void upload(selected, id); });
  const pendingReplacements = new Set(
    (docs ?? []).flatMap(doc => doc.replaces && readingDocument(doc) ? [doc.id, doc.replaces] : []),
  );
  const decide = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      await load();
      onDecided();
    } catch (e) {
      toast({ tone: "error", text: String(e) });
    }
  };
  const selectedDocument = (docs ?? []).find(doc => doc.id === selectedId) ?? null;
  const pending = proposals.filter(proposal => proposal.company_document_id === selectedId);

  return (
    <div className="rd-work-files">
      <header className="rd-file-toolbar">
        <span className="rd-file-count">{docs ? plural(docs.length, "file") : ""}</span>
        <div className="rd-file-add">
          <input
            ref={file}
            type="file"
            accept={TEXT_ACCEPT}
            multiple
            hidden
            onChange={async event => {
              const files = Array.from(event.target.files ?? []);
              event.target.value = "";
              for (const item of files) await upload(item);
            }}
          />
          <Menu label="Add document" trigger={<><Icon name="plus" size={16} /><span>Add document</span></>}
            items={[
              { label: workActionLabel("upload", "Upload files…"), disabled: busy, onSelect: () => file.current?.click() },
              { label: workActionLabel("edit", "Write or paste text…"), onSelect: () => setWriting(true) },
              "separator",
              { label: workActionLabel("document", "Upload guidelines"), onSelect: () => setGuidelines(true) },
            ]}
          />
        </div>
      </header>
      <ListState items={docs} error={error} onRetry={load} loadingLabel="documents"
        empty={<EmptyState icon={<Icon name="document" size={26} />} title="No documents yet">Add a Markdown or text file, or write a note.</EmptyState>}>
        {list => (
          <ul className="rd-file-list" aria-label="Documents">
            {list.map(doc => {
              const pendingCount = proposals.filter(proposal => proposal.company_document_id === doc.id).length;
              let status = "Ready";
              if (doc.status === "failed") status = "Could not read";
              else if (doc.status === "ingesting") status = "Reading";
              else if ((doc.sections ?? 0) === 0) status = "Waiting to be read";
              return <li key={doc.id} className="rd-file-row">
                <button type="button" className="rd-file-open" onClick={() => setSelectedId(doc.id)}>
                  <span className="rd-file-icon"><Icon name="document" size={19} /></span>
                  <span className="rd-file-name" title={doc.name}>{doc.name}</span>
                  <span className="rd-file-state" data-status={doc.status}>
                    {pendingCount > 0 && <span className="rd-file-pending"><Icon name="layers" size={13} />{pendingCount} to review</span>}
                    {(pendingCount === 0 || doc.status === "failed" || doc.status === "ingesting") && <span>{status}</span>}
                  </span>
                  <Icon name="chevronRight" size={15} />
                </button>
              </li>;
            })}
          </ul>
        )}
      </ListState>
      <details className="rd-file-question">
        <summary><ChatMark size={16} />Test a question<Icon name="chevronDown" size={14} /></summary>
        <TestQuestion employer={employer} ready={(docs ?? []).some(doc => (doc.sections ?? 0) > 0)} />
      </details>
      <WriteText open={writing} onOpenChange={setWriting} upload={upload} />
      <Dialog open={guidelines} onOpenChange={setGuidelines} title="Upload guidelines"
        footer={<Button onClick={() => setGuidelines(false)}>Done</Button>}>
        <p>Choose one or more Markdown or plain text files. Uploading a file with the same name replaces the previous version once the new file has been read.</p>
      </Dialog>
      {editing && <EditDocumentText key={editing.id} employerId={employer.id} document={editing} onClose={() => setEditing(null)}
        onSaved={() => { setEditing(null); void load(); }} />}
      {selectedDocument && !editing && <WorkDocumentReview key={selectedDocument.id} employer={employer} document={selectedDocument} pending={pending} decide={decide}
        onEdit={() => setEditing(selectedDocument)}
        replacement={replacement}
        replaceDisabled={busy || pendingReplacements.has(selectedDocument.id)}
        editDisabled={busy || pendingReplacements.has(selectedDocument.id) || (docs ?? []).some(candidate => candidate.replaces === selectedDocument.id)}
        onClose={() => setSelectedId(null)}
        onDelete={() => setConfirm({
          title: `Delete ${selectedDocument.name}?`,
          body: "Deletes the document, its sections and the facts extracted from it. Facts you edited stay.",
          label: "Delete document",
          run: () => decide(() => rest.deleteCompanyDocument(employer.id, selectedDocument.id)),
        })}
        onRejectAll={() => setConfirm({
          title: `Reject all ${plural(pending.length, "fact")} from ${selectedDocument.name}?`,
          body: "Rejects these suggestions and keeps the document.",
          label: "Reject all",
          run: () => decide(() => rest.decideDocument(selectedDocument.id, "reject")),
        })}
      />}
      <ConfirmDialog open={confirm !== null} onOpenChange={open => !open && setConfirm(null)}
        title={confirm?.title ?? ""} confirmLabel={confirm?.label ?? "OK"} onConfirm={() => confirm?.run()}>
        {confirm?.body}
      </ConfirmDialog>
    </div>
  );
}

/// A file's second line: when it came, what it replaces, and why it could not be read.
function documentMeta(d: CompanyDocument): string | undefined {
  const parts = [d.created_at ? when(d.created_at) : "", d.replaces ? "replaces the earlier upload once read" : "", d.status === "failed" || d.error ? (d.error ?? "") : ""];
  return parts.filter(Boolean).join(" · ") || undefined;
}

/** Review pending facts and inspect the sections and approved facts from a single file. */
function WorkDocumentReview({ employer, document, pending, decide, onClose, onEdit, replacement, editDisabled, replaceDisabled, onDelete, onRejectAll }: {
  employer: Employer;
  document: CompanyDocument;
  pending: Proposal[];
  decide: (fn: () => Promise<unknown>) => Promise<void>;
  onClose: () => void;
  onEdit: () => void;
  replacement: ReturnType<typeof useReplacementPicker>;
  editDisabled: boolean;
  replaceDisabled: boolean;
  onDelete: () => void;
  onRejectAll: () => void;
}) {
  const [detail, setDetail] = useState<DocumentDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const id = document.id;
  useEffect(() => {
    let current = true;
    setError(null);
    rest.companyDocument(employer.id, id)
      .then(data => { if (current) setDetail(data); })
      .catch(cause => { if (current) setError(String(cause)); });
    return () => { current = false; };
  }, [employer.id, id, pending.length, document.status, retry]);
  const metadata = documentMeta(document);
  return (
    <Dialog open onOpenChange={open => !open && onClose()} size="lg"
      title={<span className="rd-file-heading"><Icon name="document" size={20} />{document.name}</span>}
      footer={<div className="rd-file-footer">
        {replacement.input}
        <div className="rd-file-actions">
          <Button size="sm" variant="ghost" disabled={editDisabled} onClick={onEdit}>Edit text…</Button>
          <Button size="sm" variant="ghost" disabled={replaceDisabled} onClick={() => replacement.open(document.id)}>Replace file…</Button>
          <Button size="sm" variant="danger-ghost" onClick={onDelete} icon={<Icon name="trash" size={15} />}>Delete document</Button>
        </div>
        <Button variant="primary" onClick={onClose}>Done</Button></div>}>
      <div className="rd-file-review">
        {metadata && <p className="rd-file-meta">{metadata}</p>}
        {pending.length > 0 && <section aria-label="Suggested facts">
          <div className="rd-review-bar"><h3>{pending.length} to review</h3><div>
            <Button size="sm" variant="ghost" onClick={onRejectAll}>Reject all</Button>
            <Button size="sm" onClick={() => void decide(() => rest.decideDocument(id, "approve"))}>Approve all {pending.length}</Button>
          </div></div>
          <ul className="proposals">{pending.map(proposal => <ProposalRow key={proposal.id} proposal={proposal} decide={decide} />)}</ul>
        </section>}
        {error && <Banner tone="danger" action={<Button size="sm" onClick={() => setRetry(n => n + 1)}>Retry</Button>}>{error}</Banner>}
        {!detail && !error && <Spinner label="Loading document contents" />}
        {detail && <div className="rd-file-contents">
          {detail.error && detail.error !== document.error && <Banner tone="warning">{detail.error}</Banner>}
          <details className="rd-file-sections">
            <summary><Icon name="layers" size={16} />{plural(detail.sections, "searchable section")}<Icon name="chevronDown" size={14} /></summary>
            {detail.headings.length ? <ul className="doc-headings">{detail.headings.map(h => <li key={h}>{h}</li>)}</ul>
              : <p className="ui-text-2">{detail.sections ? "This file is split by paragraph." : "No sections yet."}</p>}
          </details>
          <details className="rd-file-sections">
            <summary><Icon name="notebook" size={16} />{plural(detail.facts.length, "extracted fact")}<Icon name="chevronDown" size={14} /></summary>
            {detail.facts.length === 0 ? <p className="ui-text-2">No facts yet.</p> : <>
              {byKind(detail.facts).map(([kind, list]) => <section key={kind} aria-label={KIND_LABELS[kind]}>
                <h4>{KIND_LABELS[kind]} ({list.length})</h4><ul className="doc-facts">{list.map(item => <li key={item.id}>
                  <span>{itemLine(item)}</span>{itemDetails(item).map(line => <span key={line} className="ui-text-2">{line}</span>)}
                </li>)}</ul>
              </section>)}
              <p className="ui-field-hint">Edit or remove a fact under Facts.</p>
            </>}
          </details>
        </div>}
      </div>
    </Dialog>
  );
}

const ASK_POLL_MS = 1000;
const ASK_TIMEOUT_MS = 90_000;

/// "Test a question": ask what a teammate might, and see the answer a standup would show,
/// the type it gets and where each fact came from. A worker answers; the box polls for it.
function TestQuestion({ employer, ready }: { employer: Employer; ready: boolean }) {
  const [question, setQuestion] = useState("");
  const [asking, setAsking] = useState(false);
  const [result, setResult] = useState<AskResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pendingAsk, setPendingAsk] = useState<string | null>(null);
  const run = useRef(0);
  useEffect(() => () => void (run.current += 1), []);
  usePolling(async () => {
    if (!pendingAsk) return;
    const mine = run.current;
    try {
      const got = await rest.askedKnowledge(employer.id, pendingAsk);
      if (mine !== run.current) return;
      setError(null);
      if (got.status !== "pending") { setResult(got); setPendingAsk(null); setAsking(false); }
    } catch (e) { if (mine === run.current) setError(String(e)); return false; }
  }, ASK_POLL_MS, !!pendingAsk, { key: pendingAsk ?? "", timeoutMs: ASK_TIMEOUT_MS, onTimeout: () => {
    setPendingAsk(null); setAsking(false); setError("No answer yet. Automatic checks paused; try again when the server is available.");
  } });

  const ask = async () => {
    const text = question.trim();
    if (text.length < 3 || asking) return;
    const mine = (run.current += 1);
    setAsking(true);
    setResult(null);
    setError(null);
    try {
      const started = await rest.askKnowledge(employer.id, text);
      if (run.current !== mine) return;
      if (started.status === "pending") setPendingAsk(started.ask_id);
      else { setResult(started); setAsking(false); }
    } catch (e) {
      if (run.current === mine) { setError(String(e)); setAsking(false); }
    }
  };

  return (
    <section className="ui-section work-company-question" aria-labelledby="ask-title">
      <div className="work-company-question-header">
        <h2 className="ui-section-title" id="ask-title">
          Ask about this company
        </h2>
        <Button size="sm" variant="secondary" onClick={() => openAsk({ kind: "company", id: employer.id })}>Open Ask</Button>
      </div>
      <form
        className="ask-form"
        onSubmit={(e) => {
          e.preventDefault();
          ask();
        }}
      >
        <Input aria-label="A question a teammate might ask" value={question} onChange={(e) => setQuestion(e.target.value)} placeholder="e.g. Why did we choose the queue over a state machine?" maxLength={500} />
        <Button type="submit" variant="primary" loading={asking} disabled={question.trim().length < 3}>
          Ask
        </Button>
      </form>
      {!ready && !result && !asking && <p className="ui-field-hint">Upload a document first; the answer comes from what it holds and from your work log.</p>}
      {asking && <Spinner size="sm" label="Answering as a standup would" />}
      {error && <Banner tone="danger">{error}</Banner>}
      {result?.status === "failed" && <Banner tone="danger">{result.error ?? "The question could not be answered."}</Banner>}
      {result?.status === "done" && (
        <div className="ask-result" aria-label="Answer">
          <Badge tone="neutral" icon={false}>
            {QUESTION_TYPE_LABELS[result.type ?? ""] ?? result.type}
          </Badge>
          <p className="ask-answer">{result.answer}</p>
          <h3 className="ui-section-title">Sources</h3>
          {(result.sources ?? []).length === 0 ? (
            <p className="ui-text-2">None cited: the answer is general knowledge, or says what it will confirm.</p>
          ) : (
            <ul className="doc-headings">
              {(result.sources ?? []).map((s) => (
                <li key={`${s.kind}:${s.label}`}>
                  {s.kind === "section" ? "Document: " : "Fact: "}
                  {s.label}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}

function EditDocumentText({ employerId, document, onClose, onSaved }: {
  employerId: string; document: CompanyDocument; onClose: () => void; onSaved: () => void;
}) {
  const [original, setOriginal] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    let current = true;
    rest.companyDocumentSource(employerId, document.id).then(source => {
      if (current) { setOriginal(source.text); setText(source.text); }
    }).catch(reason => { if (current) setError(String(reason)); });
    return () => { current = false; };
  }, [employerId, document.id]);
  const save = async () => {
    if (saving || original === null || text === original || !text.trim()) return;
    setSaving(true);
    setError("");
    try {
      // The endpoint preserves the source name and format, including files synced from other apps.
      await api.uploadCompanyFile(`/employers/${employerId}/documents/${document.id}/source`, new File([text], "source.txt", { type: "text/plain" }));
      onSaved();
    } catch (reason) {
      setError(String(reason));
      setSaving(false);
    }
  };
  return <Dialog open size="lg" title={`Edit ${document.name}`} onOpenChange={open => { if (!open && !saving) onClose(); }}
    footer={<><Button variant="ghost" disabled={saving} onClick={onClose}>Cancel</Button>
      <Button variant="primary" loading={saving} disabled={original === null || text === original || !text.trim()} onClick={save}>Save changes</Button></>}>
    {error && <Banner tone="danger">{error}</Banner>}
    {original !== null ? <Field label="Document text"><Textarea rows={14} value={text} disabled={saving} onChange={event => setText(event.target.value)} /></Field>
      : !error && <Spinner label="Loading original document" />}
  </Dialog>;
}

function WriteText({ open, onOpenChange, upload }: { open: boolean; onOpenChange: (o: boolean) => void; upload: (f: File) => Promise<boolean> }) {
  const [name, setName] = useState("");
  const [text, setText] = useState("");
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (open) {
      setName("");
      setText("");
      setTouched(false);
    }
  }, [open]);
  const nameError = touched ? required(name, "a name") : null;
  const textError = touched ? required(text, "the text") : null;
  // Pasted text goes through the same upload as a Markdown file, named after the user's title.
  const save = async () => {
    setTouched(true);
    if (!name.trim() || !text.trim()) return;
    const title = name.trim();
    const fileName = /\.(md|markdown|txt)$/i.test(title) ? title : `${title}.md`;
    setBusy(true);
    const ok = await upload(new File([text], fileName, { type: "text/markdown" }));
    setBusy(false);
    if (ok) onOpenChange(false);
  };
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      size="lg"
      title="Write or paste text"
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button variant="primary" loading={busy} onClick={save}>
            Save
          </Button>
        </>
      }
    >
      <Field label="Name" error={nameError}>
        <Input value={name} onChange={(e) => setName(e.target.value)} onBlur={() => setTouched(true)} placeholder="e.g. Payments service architecture" />
      </Field>
      <Field label="Text" error={textError}>
        <Textarea rows={12} value={text} onChange={(e) => setText(e.target.value)} />
      </Field>
    </Dialog>
  );
}

function ProposalRow({ proposal, decide, disabled = false, detail }: { proposal: Proposal; decide: (fn: () => Promise<unknown>) => void; disabled?: boolean; detail?: string }) {
  const [summary, setSummary] = useState(proposal.summary);
  const [editing, setEditing] = useState(false);
  return (
    <li className="proposal">
      <Badge tone="neutral" icon={false}>
        {KIND_LABELS[proposal.kind] ?? proposal.kind}
      </Badge>
      <div className="proposal-text">
        <strong>{proposal.title}</strong>
        {detail && <small className="ui-muted">{detail}</small>}
        {editing ? <Input aria-label={`Summary of ${proposal.title}`} value={summary} onChange={(e) => setSummary(e.target.value)} /> : <span className="ui-text-2">{summary}</span>}
        {proposal.evidence && <span className="ui-muted proposal-evidence">"{proposal.evidence}"</span>}
      </div>
      <div className="proposal-actions">
        <Button size="sm" variant="ghost" disabled={disabled} onClick={() => setEditing((v) => !v)} aria-label={`${editing ? "Done editing" : "Edit"} ${proposal.title}`}>
          {editing ? "Done" : "Edit"}
        </Button>
        <Button size="sm" variant="ghost" disabled={disabled} onClick={() => decide(() => rest.rejectProposal(proposal.id))} aria-label={`Reject ${proposal.title}`}>
          Reject
        </Button>
        <Button
          size="sm"
          disabled={disabled}
          onClick={() => decide(() => rest.approveProposal(proposal.id, summary !== proposal.summary ? { summary } : undefined))}
          aria-label={`Approve ${proposal.title}`}
        >
          Approve
        </Button>
      </div>
    </li>
  );
}

// --- Facts -------------------------------------------------------------------------------------

function FactsTab({ employer, onDecided }: { employer: Employer; onDecided: () => void }) {
  const [items, setItems] = useState<MemoryItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<Proposal[]>([]);
  const [reviewError, setReviewError] = useState("");
  const [deciding, setDeciding] = useState(false);
  const refreshProposals = useCallback(async () => {
    try {
      const { proposals } = await rest.proposals(employer.id, POLL_READ);
      setPending(proposals.filter(p => p.status === "pending" && p.source?.type === "project_chat"));
      setReviewError("");
    } catch { setReviewError("Couldn’t load Project AI knowledge proposals."); }
  }, [employer.id]);
  useEffect(() => { void refreshProposals(); }, [refreshProposals]);
  useOnShow(true, refreshProposals);
  usePolling(refreshProposals, 30_000, true, { key: employer.id });
  const load = useCallback(async () => {
    try {
      setItems((await rest.memory(employer.id)).memory);
      setError(null);
    } catch (e) {
      setError(String(e));
    }
  }, [employer.id]);
  useEffect(() => {
    load();
  }, [load]);
  useOnShow(true, load);
  const decide = async (action: () => Promise<unknown>) => {
    if (deciding) return;
    setDeciding(true);
    try { await action(); await Promise.all([load(), refreshProposals()]); onDecided(); }
    catch (cause) { setReviewError(String(cause)); }
    finally { setDeciding(false); }
  };
  return (
    <div className="ui-stack rd-work-facts">
      {!!pending.length && <Card title="Project AI knowledge to review">
        <ul className="proposals">{pending.map(proposal => {
          const fact = items?.find(item => item.id === proposal.target_node_id);
          const change = proposal.target_node_id ? (fact ? "Suggested correction to " + fact.title : "Suggested correction") : "Suggested new fact";
          return <ProposalRow key={proposal.id} proposal={proposal} decide={decide} disabled={deciding}
            detail={change + (proposal.source?.origin === "automatic" ? " · Post-meeting review" : " · Project AI chat")} />;
        })}</ul>
      </Card>}
      {reviewError && <p role="alert" className="ui-field-hint">{reviewError} <Button size="sm" onClick={() => void refreshProposals()}>Retry review</Button></p>}
      <p className="ui-field-hint">What standups and meetings at {employer.name} can draw on. Work logs add to it; documents add what you approve.</p>
      <ListState items={items} error={error} onRetry={load} loadingLabel="facts" empty={<EmptyState icon={<Icon name="layers" size={28} />} title="No facts yet">Write a work log or upload a document.</EmptyState>}>
        {(list) => <Facts items={list} onChanged={load} />}
      </ListState>
    </div>
  );
}

function Facts({ items, onChanged }: { items: MemoryItem[]; onChanged: () => void }) {
  const [editing, setEditing] = useState<MemoryItem | null>(null);
  const [removing, setRemoving] = useState<MemoryItem | null>(null);
  return (
    <div className="ui-stack">
      {byKind(items).map(([kind, list]) => (
        <section key={kind} aria-label={KIND_LABELS[kind]}>
          <h3 className="ui-section-title">{KIND_LABELS[kind]}</h3>
          <List label={KIND_LABELS[kind]}>
            {list.map((i) => (
              <ListRow
                key={i.id}
                title={itemLine(i)}
                fullTitle={itemLine(i)}
                meta={[i.day, i.edited ? "edited" : null].filter(Boolean).join(" · ") || undefined}
                actions={
                  <Menu
                    label={`Actions for ${i.title}`}
                    trigger="⋯"
                    items={[
                      { label: "Edit…", onSelect: () => setEditing(i) },
                      { label: "Remove…", danger: true, onSelect: () => setRemoving(i) },
                    ]}
                  />
                }
              />
            ))}
          </List>
        </section>
      ))}
      <EditFact item={editing} onClose={() => setEditing(null)} onDone={onChanged} />
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(o) => !o && setRemoving(null)}
        title="Remove fact?"
        confirmLabel="Remove fact"
        onConfirm={async () => {
          if (removing) await rest.archiveMemory(removing.id);
          onChanged();
        }}
      >
        <strong className="rd-work-confirm-target">{removing?.title}</strong>
        <p>Standups and meetings will stop using this fact.</p>
      </ConfirmDialog>
    </div>
  );
}

function EditFact({ item, onClose, onDone }: { item: MemoryItem | null; onClose: () => void; onDone: () => void }) {
  const [title, setTitle] = useState("");
  const [summary, setSummary] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setTitle(item?.title ?? "");
    setSummary(item?.summary ?? "");
    setError(null);
  }, [item]);
  const save = async () => {
    if (!item) return;
    if (!title.trim()) {
      setError("Enter a title.");
      return;
    }
    setBusy(true);
    try {
      await rest.updateMemory(item.id, { title: title.trim(), summary: summary.trim() });
      onClose();
      onDone();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={item !== null}
      onOpenChange={(o) => !o && onClose()}
      title="Edit fact"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={busy} onClick={save}>
            Save
          </Button>
        </>
      }
    >
      <Field label="Title" error={error}>
        <Input value={title} onChange={(e) => setTitle(e.target.value)} />
      </Field>
      <Field label="Summary" optional>
        <Textarea rows={3} value={summary} onChange={(e) => setSummary(e.target.value)} />
      </Field>
    </Dialog>
  );
}
