import { Practice, type PracticeEntry } from "./Practice";
import { openAsk } from "./Ask";
import { TrackerBoard } from "./TrackerBoard";
import { MotionDisclosure } from "./ui/MotionDisclosure";
import { listen } from "@tauri-apps/api/event";
// Applications: what the user applied to (company, role, stage, JD), each paired with a resume
// version (ARCHITECTURE.md, "Resume versions"); added by hand or pulled from HubRuby. The
// application workspace keeps each role, resume and interview context together.
import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api, rest, POLL_READ, type ReadPolicy, type ApplicationDetail, type ApplicationFields, type ApplicationItem, type InterviewItem, type Stage } from "./api";
import { STAGES, isTextFile, pairingChoices, pairingValue, resumeStatusLabel, stageLabel } from "./pairing";
import { upcoming } from "./catalog";
import { BaseResumeUtility, RenameResume, statusTone } from "./Resumes";
import "./prep.css";
import "./feature-pages.css";
import { PullDialog, useCareerOs } from "./CareerOs";
import { ACCEPT, PackBadge } from "./shared";
import { DataActivity, useDataActivity, usePolling } from "./usePolling";
import { Icon } from "./ui/Icon";
import {
  Badge,
  Banner,
  Button,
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
  SegmentedControl,
  Select,
  Textarea,
  Tooltip,
  required,
  url,
  useToast,
} from "./ui";

export interface Catalog {
  applications: ApplicationItem[] | null;
  interviews: InterviewItem[] | null;
  error: string | null;
  reload: () => Promise<void>;
  includeApplication: (application: ApplicationItem) => void;
}

const CatalogContext = createContext<{ catalog: Catalog; subscribe: () => () => void } | null>(null);

/** The already-loaded names for older history responses. */
export function useCachedCatalog() {
  return useContext(CatalogContext)?.catalog;
}

/** One catalog owner inside the account/profile boundary, shared by setup and prep. */
export function CatalogProvider({ enabled, children }: { enabled: boolean; children: ReactNode }) {
  const [readers, setReaders] = useState(0);
  const subscribe = useCallback(() => {
    setReaders(value => value + 1);
    return () => setReaders(value => value - 1);
  }, []);
  const catalog = useOwnedCatalog(enabled && readers > 0);
  return <CatalogContext.Provider value={{ catalog, subscribe }}>{children}</CatalogContext.Provider>;
}

export function useCatalog(enabled = true): Catalog {
  const shared = useContext(CatalogContext);
  const local = useOwnedCatalog(enabled && !shared);
  const subscribe = shared?.subscribe;
  useEffect(() => { if (enabled) return subscribe?.(); }, [enabled, subscribe]);
  return shared?.catalog ?? local;
}

function useOwnedCatalog(active: boolean): Catalog {
  const enabled = useDataActivity(active);
  const [applications, setApplications] = useState<ApplicationItem[] | null>(null);
  const [interviews, setInterviews] = useState<InterviewItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const revision = useRef(0);
  const inFlight = useRef<Promise<void> | null>(null);
  const load = useCallback((policy?: ReadPolicy): Promise<void> => {
    if (inFlight.current) return inFlight.current;
    const request = ++revision.current;
    const operation = (async () => { try {
      const [a, i] = await Promise.all([rest.applications(policy), rest.interviews(policy)]);
      if (request !== revision.current) return;
      setApplications(a.applications);
      setInterviews(i.interviews);
      setError(null);
    } catch (e) {
      if (request === revision.current) setError(String(e));
      throw e;
    } })();
    inFlight.current = operation;
    void operation.finally(() => { if (inFlight.current === operation) inFlight.current = null; }).catch(() => {});
    return operation;
  }, []);
  const reload = useCallback(() => load().catch(() => {}), [load]);
  const includeApplication = useCallback((application: ApplicationItem) => {
    ++revision.current;
    setApplications(items => [application, ...(items ?? []).filter(item => item.id !== application.id)]);
  }, []);
  useEffect(() => {
    if (enabled) reload();
  }, [enabled, reload]);
  useEffect(() => {
    if (!enabled) return;
    let stopped = false, timer: ReturnType<typeof setTimeout> | undefined;
    const off = listen<string>("copilot://data-changed", event => {
      if (!/^\/(applications|interviews|resumes|documents|jobs|career-os)(\/|$)/.test(event.payload)) return;
      ++revision.current; // A read begun before the write cannot restore its old catalog.
      clearTimeout(timer);
      timer = setTimeout(() => {
        void (async () => {
          await inFlight.current?.catch(() => {});
          if (!stopped) await load({ wake: false }).catch(() => {});
        })();
      }, 150);
    });
    return () => { stopped = true; clearTimeout(timer); void off.then(unlisten => unlisten()); };
  }, [enabled, load]);
  useEffect(() => () => { ++revision.current; }, []);
  const building =
    (applications ?? []).some((a) => ["queued", "running"].includes(a.pack?.operation_state ?? "") || a.resume?.status === "extracting") ||
    upcoming(interviews ?? []).some((i) => ["queued", "running"].includes(i.pack?.operation_state ?? ""));
  usePolling(async () => {
    const ticket = revision.current;
    const status = await rest.catalogStatus();
    if (ticket !== revision.current) return;
    const packState = (pack: ApplicationItem["pack"] | (typeof status.applications)[number]["pack"] | undefined) =>
      JSON.stringify([pack?.available ?? false, pack?.availability ?? "missing", pack?.operation_state ?? "idle"]);
    const changed = status.applications.length !== applications?.length || status.interviews.length !== interviews?.length ||
      status.applications.some(item => {
        const old = applications?.find(a => a.id === item.id);
        return !old || (old.resume?.status ?? null) !== item.resume_status || packState(old.pack) !== packState(item.pack);
      }) || status.interviews.some(item => {
        const old = interviews?.find(i => i.id === item.id);
        return !old || packState(old.pack) !== packState(item.pack);
      });
    if (changed) await load(POLL_READ);
  }, 4000, enabled && building);
  return { applications, interviews, error, reload, includeApplication };
}

/** Search every application by company or role, regardless of stage. */
export function filterApplications(list: ApplicationItem[], q: string): ApplicationItem[] {
  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return list.filter((a) => words.every((w) => `${a.company} ${a.role}`.toLowerCase().includes(w)));
}

const mockInterviewNotice = "Microphone audio is discarded after transcription. Your transcript and feedback stay in Session history until you delete the interview.";

function MockInterviewButton({ running, onStart, iconLabel }: {
  running: boolean;
  onStart: () => void;
  iconLabel?: string;
}) {
  const noticeId = useId();
  const disabledReason = "Finish the current session to start a mock interview.";
  return <span className="prep-mock-action">
    {iconLabel
      ? <Tooltip content={running ? disabledReason : <><strong>{iconLabel}.</strong> {mockInterviewNotice}</>}>
          <IconButton className="prep-row-mock" label={iconLabel} title="" icon={<Icon name="mic" size={17} />}
            disabled={running} onClick={onStart} />
        </Tooltip>
      : <Button size="sm" variant="primary" title={running ? disabledReason : mockInterviewNotice}
          icon={<Icon name="mic" size={16} />} disabled={running} aria-describedby={noticeId} onClick={onStart}>Mock interview</Button>}
    {!iconLabel && <span id={noticeId} hidden>{running && disabledReason + " "}{mockInterviewNotice}</span>}
  </span>;
}

export function Applications({
  active = true,
  practiceEntry,
  onReviewMock,
  running = false,
  focus,
  baseResumeRequest = 0,
}: {
  active?: boolean;
  practiceEntry?: PracticeEntry | null;
  onReviewMock?: (id: string) => void;
  running?: boolean;
  /** An application to show, selected from call setup. */
  focus?: { id: string; n: number } | null;
  /** Open the shared resume editor from call setup or onboarding. */
  baseResumeRequest?: number;
}) {
  const [practice, setPractice] = useState<{ visible: boolean; entry: PracticeEntry | null } | null>(null);
  const entrySequence = useRef(0);
  const practicing = practice?.visible === true;
  const openPractice = (entry: Omit<PracticeEntry, "n">) => {
    setPractice({ visible: true, entry: { ...entry, n: ++entrySequence.current } });
  };
  const closePractice = () => setPractice(panel => panel && { visible: false, entry: null });
  const launchMock = (app?: Pick<ApplicationItem, "id" | "role">) => {
    if (!active || running) return;
    openPractice(app ? { launch: true, application_id: app.id, topic: `Interview for ${app.role}` } : { launch: true });
  };
  useEffect(() => { if (practiceEntry) openPractice(practiceEntry); }, [practiceEntry?.n]);
  useEffect(() => { if (focus || baseResumeRequest) closePractice(); }, [focus?.n, baseResumeRequest]);
  const { applications, error, reload, includeApplication } = useCatalog(active && !practicing);
  const [view, setView] = useState<"board" | "list">("board");
  const stageWrites = useRef(new Set<string>());
  const [pendingStages, setPendingStages] = useState<ReadonlySet<string>>(new Set());
  const toast = useToast();
  const [selected, setSelected] = useState<string | null>(focus?.id ?? null);
  const [adding, setAdding] = useState(false);
  const [pulling, setPulling] = useState(false);
  const [q, setQ] = useState("");
  const origin = useRef<HTMLButtonElement | null>(null);
  const search = useRef<HTMLInputElement | null>(null);
  const { conn } = useCareerOs(true);

  useEffect(() => { if (focus) setSelected(focus.id); }, [focus]);
  useEffect(() => { if (baseResumeRequest) setSelected(null); }, [baseResumeRequest]);
  async function moveStage(app: ApplicationItem, stage: Stage) {
    if (app.stage === stage || stageWrites.current.has(app.id)) return;
    stageWrites.current.add(app.id);
    setPendingStages(new Set(stageWrites.current));
    try {
      const updated = await rest.updateApplication(app.id, { stage });
      includeApplication(updated);
      toast({ tone: "success", text: `${app.role} at ${app.company} moved to ${stageLabel(updated.stage)}.` });
      requestAnimationFrame(() => {
        if (document.activeElement === document.body) document.getElementById("tracker-stage-" + app.id)?.focus();
      });
    } catch (error) {
      toast({ tone: "error", text: `Could not change the stage for ${app.company}. ${String(error)}` });
    } finally {
      stageWrites.current.delete(app.id);
      setPendingStages(new Set(stageWrites.current));
    }
  }

  const backToLibrary = () => {
    setSelected(null);
    requestAnimationFrame(() => (origin.current?.isConnected ? origin.current : search.current)?.focus());
  };
  const shown = useMemo(() => (applications ? filterApplications(applications, q) : null), [applications, q]);

  return (
    <div className={`apps prep-workspace${practicing ? " is-practicing" : ""}`}>
      {(practicing || selected) && <h1 className="ui-visually-hidden">Interview Tracker</h1>}
      {practicing && <div className="prep-return"><Button variant="ghost" onClick={closePractice}>Back to applications</Button></div>}
      {!practicing && error && !!applications?.length && <Banner tone="danger" title="Could not refresh applications" action={<Button size="sm" onClick={reload}>Retry</Button>}>{error}</Banner>}
      {practice && <div hidden={!practicing} className="prep-practice"><Practice active={active && practicing} running={running} entry={practice.entry}
        onReview={id => { closePractice(); onReviewMock?.(id); }} /></div>}
      <DataActivity.Provider value={active && !practicing}><div hidden={practicing} className="prep-library-layout">
        <section className="prep-library" hidden={Boolean(selected)} aria-label="Applications">
          <div className="prep-library-heading">
            <h1>Interview Tracker {applications && <span aria-hidden="true">{applications.length}</span>}</h1>
            <Button variant="primary" icon={<Icon name="plus" size={16} />} onClick={() => setAdding(true)}>Add application</Button>
          </div>
          <div className="prep-library-tools">
            <div className="prep-search">
              <Icon name="search" size={16} />
              <Input ref={search} type="search" aria-label="Search company or role" placeholder="Search company or role" value={q} onChange={(e) => setQ(e.target.value)} />
            </div>
            <SegmentedControl size="sm" label="Tracker view" value={view} onChange={setView} options={[["board", "Board"], ["list", "List"]]} />
            {conn?.connected && <Button variant="ghost" icon={<Icon name="refresh" size={15} />} onClick={() => setPulling(true)}>Pull from HubRuby…</Button>}
          </div>
          <ListState items={shown} error={error} onRetry={reload} loadingLabel="applications" empty={applications?.length ?
            <EmptyState icon={<Icon name="search" size={28} />} title="No applications match" action={<Button size="sm" onClick={() => setQ("")}>Clear search</Button>}>Try another company or role.</EmptyState> :
            <EmptyState icon={<Icon name="briefcase" size={28} />} title="No applications yet" action={<Button onClick={() => setAdding(true)}>Add application</Button>} />
          }>
            {(list) => view === "board" ? <TrackerBoard applications={list} pending={pendingStages} onMove={(app, stage) => void moveStage(app, stage)}
              onOpen={(app, button) => { origin.current = button; setSelected(app.id); }}
              mockAction={app => <MockInterviewButton running={running} iconLabel={`Start mock interview for ${app.role} at ${app.company}`} onStart={() => launchMock(app)} />} />
              : <div className="prep-index">
              <div className="prep-index-labels" aria-hidden="true"><span>Company &amp; role</span><span>Resume</span><span>Stage</span></div>
              <ul aria-label="All applications">{list.map(a => <li key={a.id}>
                <button type="button" className="prep-index-row" onClick={event => { origin.current = event.currentTarget; setSelected(a.id); }}>
                  <span className="prep-index-identity">
                    <span className="prep-company-initials" aria-hidden="true">{a.company.trim().split(/\s+/).slice(0, 2).map(word => Array.from(word)[0]).join("").toUpperCase()}</span>
                    <span><strong>{a.company}</strong><small>{a.role}</small></span>
                  </span>
                  <span className="prep-index-resume"><Icon name="document" size={15} /><span>{a.resume?.label ?? "No resume attached"}</span></span>
                  <span className="prep-index-stage" data-stage={a.stage}>{stageLabel(a.stage)}</span>
                </button>
                <MockInterviewButton running={running} iconLabel={`Start mock interview for ${a.role} at ${a.company}`} onStart={() => launchMock(a)} />
              </li>)}</ul>
            </div>}
          </ListState>
          <div className="prep-default-resume"><span className="prep-default-icon"><Icon name="document" size={21} /></span>
          <BaseResumeUtility active={active} request={baseResumeRequest} revision={applications?.map(a => a.resume?.label).join("|")} onChanged={reload}
            action={<MockInterviewButton running={running} iconLabel="Start general mock interview" onStart={() => launchMock()} />} />
          </div>
        </section>
        {selected && <section className="prep-record" aria-label="Application">
          <ApplicationView key={selected} id={selected}
            stamp={listStamp(applications?.find((a) => a.id === selected))}
            running={running} onMockInterview={launchMock}
            onBack={backToLibrary} onChanged={reload}
            onDeleted={() => { backToLibrary(); void reload(); }}
          />
        </section>}
      </div></DataActivity.Provider>
      <AddApplication open={adding} onOpenChange={setAdding} onAdded={(app) => { void reload(); setSelected(app.id); }} />
      <PullDialog open={pulling} onOpenChange={setPulling} onPulled={(app) => { void reload(); setSelected(app.id); }} />
    </div>
  );
}

const EMPTY: ApplicationFields = { company: "", role: "", url: null, source_site: null, stage: "applied", note: null, jd_text: "" };

/** Field checks for an application, shown inline. */
export function checkApplication(f: ApplicationFields): Partial<Record<keyof ApplicationFields, string>> {
  const out: Partial<Record<keyof ApplicationFields, string>> = {};
  const c = required(f.company, "the company");
  if (c) out.company = c;
  const r = required(f.role, "the role");
  if (r) out.role = r;
  const j = required(f.jd_text, "the job description");
  if (j) out.jd_text = "Paste the job description. A PDF can be uploaded once the application is added.";
  const u = url(f.url ?? "");
  if (u) out.url = u;
  return out;
}

function useChecks(fields: ApplicationFields) {
  const [touched, setTouched] = useState<Set<string>>(new Set());
  const errors = checkApplication(fields);
  const touch = (k: keyof ApplicationFields) => () => setTouched((t) => new Set(t).add(k));
  const shown = (k: keyof ApplicationFields) => (touched.has(k) ? (errors[k] ?? null) : null);
  const all = () => setTouched(new Set(Object.keys(EMPTY)));
  return { errors, touch, shown, all, reset: () => setTouched(new Set()), ok: Object.keys(errors).length === 0 };
}

export function AddApplication({ open, inline = false, onOpenChange, onAdded, onBusyChange }: {
  open: boolean; inline?: boolean; onOpenChange: (open: boolean) => void;
  onAdded: (app: ApplicationDetail) => void; onBusyChange?: (busy: boolean) => void;
}) {
  const formRef = useRef<HTMLFormElement>(null);
  const submitting = useRef(false);
  const [fields, setFields] = useState<ApplicationFields>(EMPTY);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fileNote, setFileNote] = useState<string | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const fileRead = useRef(0);
  const checks = useChecks(fields);
  const toast = useToast();
  const set = <K extends keyof ApplicationFields>(k: K, v: ApplicationFields[K]) => setFields((f) => ({ ...f, [k]: v }));
  useLayoutEffect(() => {
    if (open) {
      setFields(EMPTY);
      checks.reset();
      setError(null);
      setFileNote(null);
    }
    return () => { ++fileRead.current; };
  }, [open]);

  const submit = async () => {
    if (submitting.current) return;
    checks.all();
    if (!checks.ok) {
      requestAnimationFrame(() => formRef.current?.querySelector<HTMLElement>("[aria-invalid=true]")?.focus());
      return;
    }
    submitting.current = true;
    setBusy(true);
    onBusyChange?.(true);
    setError(null);
    try {
      const app = await rest.createApplication({
        ...fields,
        url: fields.url || null,
        source_site: fields.source_site || null,
        note: fields.note || null,
        resume_text: null,
        resume_label: null,
      });
      toast({ tone: "success", text: `Added ${app.company}.` });
      onOpenChange(false);
      onAdded(app);
    } catch (e) {
      setError(String(e));
    } finally {
      submitting.current = false;
      setBusy(false);
      onBusyChange?.(false);
    }
  };

  const actions = <>
    <Button variant="ghost" type="button" disabled={busy}
      // Blurring a required field can insert an error and move Cancel before pointerup.
      onPointerDown={inline ? event => { if (event.button === 0) event.preventDefault(); } : undefined}
      onClick={() => onOpenChange(false)}>Cancel</Button>
    <Button variant="primary" type={inline ? "submit" : "button"} loading={busy}
      onClick={inline ? undefined : () => void submit()}>Add application</Button>
  </>;
  const form = (
      <form ref={formRef} aria-label={inline ? "New application" : undefined}
        className={inline ? "application-create rd-inline-application" : "application-create"}
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <div className="form-2">
          <Field label="Company" error={checks.shown("company")}>
            <Input autoFocus={inline} value={fields.company} onChange={(e) => set("company", e.target.value)} onBlur={checks.touch("company")} />
          </Field>
          <Field label="Role" error={checks.shown("role")}>
            <Input value={fields.role} onChange={(e) => set("role", e.target.value)} onBlur={checks.touch("role")} />
          </Field>
        </div>
        <Field label="Job description" error={checks.shown("jd_text")} hint={fileNote ?? "Paste it, or load a .txt or .md file."} hintMode="tooltip">
          <Textarea rows={4} value={fields.jd_text} onChange={(e) => set("jd_text", e.target.value)} onBlur={checks.touch("jd_text")} />
        </Field>
        <div className="ui-row-inline form-under">
          <input
            ref={file}
            type="file"
            accept={ACCEPT}
            hidden
            onChange={async (e) => {
              const f = e.target.files?.[0];
              e.target.value = "";
              if (!f) return;
              const request = ++fileRead.current;
              if (isTextFile(f.name)) {
                try {
                  const text = await f.text();
                  if (fileRead.current !== request) return;
                  set("jd_text", text);
                  setFileNote(`Loaded ${f.name}.`);
                  setError(null);
                } catch (e) {
                  if (fileRead.current === request) setError(`Could not read ${f.name}: ${e}`);
                }
              } else setFileNote("A PDF can be uploaded once the application is added (in Job description). Paste the text for now.");
            }}
          />
          <Button size="sm" type="button" onClick={() => file.current?.click()}>
            Load from a file…
          </Button>
        </div>
        {error && <Banner tone="danger">{error}</Banner>}
        {inline ? <div className="rd-inline-application-actions">{actions}</div> : <button type="submit" hidden />}
      </form>
  );
  return inline ? form : <Dialog open={open} onOpenChange={onOpenChange} title="Add application" size="md" footer={actions}>
    {form}
  </Dialog>;
}

/** What the list knows of an application that its open view also shows: when the list reloads
 * (shown again, polled while a pack builds, after a pull) and this changes, the view reloads. */
export function listStamp(a: ApplicationItem | undefined): string {
  if (!a) return "";
  return JSON.stringify([a.updated_at, a.pack?.pack_id ?? null, a.pack?.available ?? null, a.resume?.version_id ?? null, a.resume?.label ?? null, a.resume?.status ?? null, a.career_os?.pulled_at ?? null]);
}

function ApplicationView({ id, stamp, running, onMockInterview, onBack, onChanged, onDeleted }: {
  id: string;
  stamp: string;
  running: boolean;
  onMockInterview: (app: ApplicationDetail) => void;
  onBack: () => void;
  onChanged: () => void;
  onDeleted: () => void;
}) {
  const [app, setApp] = useState<ApplicationDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const load = useCallback(async (policy?: ReadPolicy) => {
    try { setApp(await rest.application(id, policy)); setError(null); }
    catch (e) { setError(String(e)); return false; }
  }, [id]);
  useEffect(() => { void load(); }, [load, stamp]);
  usePolling(async () => {
    const status = await rest.catalogStatus();
    if (app?.versions.some(version => status.resumes.find(item => item.id === version.id)?.status !== version.status)) return load(POLL_READ);
  }, 3000, !!app && app.versions.some((v) => v.status === "extracting"), { key: id });
  const saved = (a: ApplicationDetail | null) => { if (a) setApp(a); onChanged(); };

  return <div className="app-view prep-document">
    <div className="prep-return"><Button autoFocus variant="ghost" size="sm" onClick={onBack} icon={<Icon name="chevronRight" size={15} />}>Applications</Button></div>
    {error && <Banner tone="danger" title="Could not refresh the application" action={<Button size="sm" onClick={() => void load({ refresh: true })}>Retry</Button>}>{error}</Banner>}
    {app ? <>
      <header className="app-view-head prep-document-head">
        <div className="app-view-title"><p className="prep-record-company">{app.company}</p><h2>{app.role}</h2><div className="prep-document-status"><span className="prep-index-stage" data-stage={app.stage}>{stageLabel(app.stage)}</span><PackBadge pack={app.pack} /></div></div>
        <div className="prep-document-actions">
          <MockInterviewButton running={running} onStart={() => onMockInterview(app)} />
          <Button size="sm" icon={<Icon name="compass" size={15} />} onClick={() => openAsk({ kind: "application", id: app.id })}>Ask about this role</Button>
          <Button size="sm" variant="ghost" icon={<Icon name="edit" size={15} />} onClick={() => setEditing(!editing)} aria-controls={`application-editor-${app.id}`} aria-expanded={editing} aria-label="Edit application">Edit</Button>
          <Menu label="Application actions" trigger={<Icon name="menu" size={18} />} items={[
            { label: "Delete application…", danger: true, onSelect: () => setDeleting(true) },
          ]} />
        </div>
      </header>
      <MotionDisclosure open={editing} id={`application-editor-${app.id}`}>
        <DetailsEditor app={app} onCancel={() => setEditing(false)} onSaved={a => { saved(a); setEditing(false); }} />
      </MotionDisclosure>
      <div className="prep-record-materials">
        <ResumeSection app={app} onSaved={saved} />
        <ApplicationNotes app={app} onSaved={saved} />
        <JobDescription app={app} onSaved={saved} />
      </div>
    </> : !error && <div className="ui-skeleton-list" aria-busy="true"><span className="ui-visually-hidden" role="status">Loading the application…</span></div>}
    <ConfirmDialog open={deleting} onOpenChange={setDeleting} title={`Delete ${app?.company ?? "this application"}?`} confirmLabel="Delete application" onConfirm={async () => { await rest.deleteApplication(id); onDeleted(); }}>
      Its tailored resumes and its interviews are deleted too.
    </ConfirmDialog>
  </div>;
}

function DetailsEditor({ app, onSaved, onCancel }: { app: ApplicationDetail; onSaved: (a: ApplicationDetail | null) => void; onCancel: () => void }) {
  const initial: ApplicationFields = { company: app.company, role: app.role, url: app.url, source_site: app.source_site, stage: app.stage, note: app.note, jd_text: app.jd_text };
  const [fields, setFields] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const checks = useChecks(fields);
  const toast = useToast();
  const set = <K extends keyof ApplicationFields>(k: K, v: ApplicationFields[K]) => setFields((f) => ({ ...f, [k]: v }));
  const dirty = JSON.stringify(fields) !== JSON.stringify(initial);
  const save = async () => {
    checks.all(); if (!checks.ok || busy) return;
    setBusy(true); setError(null);
    try {
      const out = await rest.updateApplication(app.id, { company: fields.company, role: fields.role, stage: fields.stage, url: fields.url || null, source_site: fields.source_site || null });
      toast({ tone: "success", text: "Application saved." }); onSaved(out);
    } catch (e) { setError(String(e)); } finally { setBusy(false); }
  };
  return <form className="prep-editor" onSubmit={(e) => { e.preventDefault(); void save(); }}>
    <div className="form-2">
      <Field label="Company" error={checks.shown("company")}><Input autoFocus value={fields.company} onChange={e => set("company", e.target.value)} onBlur={checks.touch("company")} /></Field>
      <Field label="Role" error={checks.shown("role")}><Input value={fields.role} onChange={e => set("role", e.target.value)} onBlur={checks.touch("role")} /></Field>
    </div>
    <details className="context-details" open={checks.shown("url") ? true : undefined}>
      <summary>Application details</summary>
      <div className="form-2">
        <Field label="Stage"><Select value={fields.stage} onChange={e => set("stage", e.target.value as Stage)}>{STAGES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</Select></Field>
        <Field label="Source" optional><Input value={fields.source_site ?? ""} onChange={e => set("source_site", e.target.value)} /></Field>
      </div>
      <Field label="Posting link" optional error={checks.shown("url")}><Input value={fields.url ?? ""} onChange={e => set("url", e.target.value)} onBlur={checks.touch("url")} placeholder="https://" /></Field>
    </details>
    {error && <Banner tone="danger">{error}</Banner>}
    <div className="prep-inline-actions prep-editor-actions"><Button variant="ghost" disabled={busy} onClick={onCancel}>Cancel</Button><Button type="submit" variant="primary" disabled={!dirty} loading={busy}>Save application</Button></div>
  </form>;
}

function measureDescription(text: HTMLSpanElement | null) {
  if (!text) return;
  const measure = () => text.parentElement?.style.setProperty("--full-description-height", `${Math.ceil(text.getBoundingClientRect().height)}px`);
  const observer = new ResizeObserver(measure);
  measure();
  observer.observe(text);
  return () => observer.disconnect();
}

function JobDescription({ app, onSaved }: { app: ApplicationDetail; onSaved: (a: ApplicationDetail | null) => void }) {
  const [editing, setEditing] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [text, setText] = useState(app.jd_text);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const toast = useToast();
  const save = async () => {
    if (!text.trim()) { setError("The job description can't be empty."); return; }
    if (busy) return;
    setBusy(true); setError(null);
    try { onSaved(await rest.updateApplication(app.id, { jd_text: text })); setEditing(false); toast({ tone: "success", text: "Job description saved." }); }
    catch (e) { setError(String(e)); } finally { setBusy(false); }
  };
  const pick = async (f: File) => {
    setBusy(true); setError(null);
    try {
      if (isTextFile(f.name)) { setText(await f.text()); return; }
      await api.uploadDocument("job_description", f, { application_id: app.id });
      const updated = await rest.application(app.id); onSaved(updated); setText(updated.jd_text);
      setEditing(false); toast({ tone: "success", text: "Uploaded. The job description is being read." });
    } catch (e) { setError(`${f.name}: ${e}`); } finally { setBusy(false); }
  };
  return <section className="prep-section" aria-labelledby={`jd-${app.id}`}>
    <div className="prep-section-head"><h3 id={`jd-${app.id}`}><Icon name="briefcase" size={16} />Job description</h3><Button size="sm" onClick={() => { setText(app.jd_text); setError(null); setEditing(!editing); }} disabled={busy} aria-controls={`jd-editor-${app.id}`} aria-expanded={editing}>Edit job description</Button></div>
    <MotionDisclosure open={editing} id={`jd-editor-${app.id}`}><div className="prep-editor">
      <Field label="Job description" error={error}><Textarea autoFocus rows={7} value={text} onChange={e => setText(e.target.value)} /></Field>
      <div className="prep-inline-actions prep-editor-actions">
        <input ref={file} type="file" accept={ACCEPT} hidden onChange={e => { const f = e.target.files?.[0]; e.target.value = ""; if (f) void pick(f); }} />
        <Button onClick={() => file.current?.click()} disabled={busy}>Upload file…</Button><span className="ui-spacer" />
        <Button variant="ghost" disabled={busy} onClick={() => setEditing(false)}>Cancel</Button>
        <Button variant="primary" disabled={text === app.jd_text} loading={busy} onClick={save}>Save description</Button>
      </div>
    </div></MotionDisclosure>
    <MotionDisclosure open={!editing}><div className="prep-jd-preview">
      <p className={expanded ? "prep-description" : "prep-description is-collapsed"} id={`jd-preview-${app.id}`}><span ref={measureDescription}>{app.jd_text || "No job description added."}</span></p>
      {(app.jd_text.length > 340 || app.jd_text.split(/\r?\n/).length > 5) && <Button size="sm" variant="ghost" onClick={() => setExpanded(!expanded)} aria-controls={`jd-preview-${app.id}`} aria-expanded={expanded}>{expanded ? "Show less" : "Show full description"}</Button>}
    </div></MotionDisclosure>
  </section>;
}

function ApplicationNotes({ app, onSaved }: { app: ApplicationDetail; onSaved: (a: ApplicationDetail | null) => void }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(app.note ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    if (busy) return; setBusy(true); setError(null);
    try { onSaved(await rest.updateApplication(app.id, { note: text.trim() || null })); setEditing(false); }
    catch (e) { setError(String(e)); } finally { setBusy(false); }
  };
  return <section className="prep-section" aria-labelledby={`notes-${app.id}`}>
    <div className="prep-section-head"><h3 id={`notes-${app.id}`}><Icon name="notebook" size={16} />Session notes</h3><Button size="sm" onClick={() => { setText(app.note ?? ""); setError(null); setEditing(!editing); }} disabled={busy} aria-controls={`notes-editor-${app.id}`} aria-expanded={editing}>{app.note ? "Edit notes" : "Add notes"}</Button></div>
    <MotionDisclosure open={editing} id={`notes-editor-${app.id}`}><div className="prep-editor">
      <Field label="Session notes" error={error}><Textarea rows={3} autoFocus value={text} onChange={e => setText(e.target.value)} /></Field>
      <div className="prep-inline-actions prep-editor-actions"><Button variant="ghost" onClick={() => setEditing(false)} disabled={busy}>Cancel</Button><Button variant="primary" onClick={save} disabled={text === (app.note ?? "")} loading={busy}>Save notes</Button></div>
    </div></MotionDisclosure>
    {app.note && <MotionDisclosure open={!editing}><p className="prep-description">{app.note}</p></MotionDisclosure>}
  </section>;
}

function ResumeSection({ app, onSaved }: { app: ApplicationDetail; onSaved: (a: ApplicationDetail | null) => void }) {
  const [editing, setEditing] = useState(false);
  const [adding, setAdding] = useState(false);
  const [text, setText] = useState("");
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<ApplicationDetail["versions"][number] | null>(null);
  const [deleting, setDeleting] = useState<ApplicationDetail["versions"][number] | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const toast = useToast();
  const run = async (what: () => Promise<unknown>, done: string) => {
    if (busy) return; setBusy(true); setError(null);
    try { await what(); onSaved(await rest.application(app.id)); toast({ tone: "success", text: done }); }
    catch (e) { setError(String(e)); } finally { setBusy(false); }
  };
  const tailored = app.versions.filter(v => v.kind === "tailored");
  return <section className="prep-section prep-resume" aria-labelledby={`resume-${app.id}`}>
    <div className="prep-section-head"><h3 id={`resume-${app.id}`}><Icon name="document" size={16} />Resume</h3><Button size="sm" onClick={() => setEditing(!editing)} aria-controls={`resume-editor-${app.id}`} aria-expanded={editing} disabled={busy}>Change resume</Button></div>
    <div className="prep-attached-resume"><Icon name="document" size={21} /><div><strong title={app.resume?.label}>{app.resume?.label ?? "No resume attached"}</strong><span>{app.resume?.kind === "tailored" ? "Tailored for this application" : app.resume ? "Default resume" : "Add a resume for this application"}</span></div>{app.resume && <Badge tone={statusTone(app.resume.status)}>{resumeStatusLabel(app.resume.status)}</Badge>}</div>
    <MotionDisclosure open={editing} id={`resume-editor-${app.id}`}><div className="prep-editor">
      <Field label="Resume for this application"><Select value={pairingValue(app)} disabled={busy} onChange={e => run(() => rest.updateApplication(app.id, { resume_version_id: e.target.value }), "Application resume changed.")}>
        {pairingChoices(app).map(c => <option key={c.value} value={c.value}>{c.value === "auto" ? "Automatic · latest tailored resume or default" : c.label.replace("Base resume:", "Default:")}</option>)}
      </Select></Field>
      {tailored.length > 0 && <List label="Saved resumes for this application" className="prep-version-list">{tailored.map(v => <ListRow key={v.id} title={v.label} fullTitle={v.label} meta={v.id === app.resume?.version_id ? "In use" : resumeStatusLabel(v.status)} actions={<Menu label={`Actions for ${v.label}`} trigger="⋯" items={[
        { label: "Rename…", onSelect: () => setRenaming(v) }, "separator", { label: "Delete…", danger: true, onSelect: () => setDeleting(v) },
      ]} />}/>)}</List>}
      <Button size="sm" onClick={() => setAdding(!adding)} aria-controls={`resume-add-${app.id}`} aria-expanded={adding}>Add tailored resume</Button>
      <MotionDisclosure open={adding} id={`resume-add-${app.id}`}><div className="prep-add-resume">
        <Field label="Resume name" optional><Input value={label} onChange={e => setLabel(e.target.value)} placeholder={`${app.company} resume`} /></Field>
        <Field label="Resume text"><Textarea rows={5} value={text} onChange={e => setText(e.target.value)} placeholder="Paste your tailored resume" /></Field>
        <div className="prep-inline-actions prep-editor-actions">
          <input ref={file} type="file" accept={ACCEPT} hidden onChange={e => { const f = e.target.files?.[0]; e.target.value = ""; if (f) void run(() => api.uploadDocument("resume", f, { application_id: app.id, label: label.trim() || f.name }), "Resume uploaded."); }} />
          <Button onClick={() => file.current?.click()} disabled={busy}>Upload file…</Button><span className="ui-spacer" />
          <Button variant="primary" disabled={!text.trim()} loading={busy} onClick={() => run(async () => { await rest.createResume({ kind: "tailored", application_id: app.id, label: label.trim() || null, text }); setText(""); setLabel(""); setAdding(false); }, "Tailored resume added.")}>Add pasted resume</Button>
        </div>
      </div></MotionDisclosure>
      {error && <Banner tone="danger">{error}</Banner>}
    </div></MotionDisclosure>
    <RenameResume version={renaming} onClose={() => setRenaming(null)} onDone={() => { void rest.application(app.id).then(onSaved).catch(e => setError(String(e))); }} />
    <ConfirmDialog open={deleting !== null} onOpenChange={open => { if (!open) setDeleting(null); }} title={`Delete "${deleting?.label ?? ""}"?`} confirmLabel="Delete resume" onConfirm={async () => {
      if (!deleting) return; await rest.deleteResume(deleting.id); onSaved(await rest.application(app.id)); toast({ tone: "success", text: "Resume deleted." });
    }}>This application will use its next available resume.</ConfirmDialog>
  </section>;
}
