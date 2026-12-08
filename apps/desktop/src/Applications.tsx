import { Practice, type PracticeEntry } from "./Practice";
import { openAsk } from "./Ask";
import { useTrackerHubApplications } from "./CareerOs";
import { ProfileContext } from "./profiles";
import { ApplicationDrawer, PostingLink } from "./ApplicationDrawer";
import { TrackerBoard } from "./TrackerBoard";
import { useTrackerScrollPaging } from "./trackerScroll";
import { MotionDisclosure } from "./ui/MotionDisclosure";
import { listen } from "@tauri-apps/api/event";
// Applications: what the user applied to (company, role, stage, JD), each paired with a resume
// version (ARCHITECTURE.md, "Resume versions"); created in CoRuby or linked through HubRuby. The
// application workspace keeps each role, resume and interview context together.
import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api, rest, POLL_READ, accessRejected, type ReadPolicy, type WorkspaceRequestScope, type CareerOsConnection, type ApplicationDetail, type ApplicationFields, type ApplicationItem, type InterviewItem, type Stage, type TrackerPanel } from "./api";
import { STAGES, defaultTrackerPanels, filterApplications, trackerItems, panelForApplication, type TrackerItem, isTextFile, pairingChoices, pairingValue, resumeStatusLabel, stageLabel } from "./pairing";
import { upcoming } from "./catalog";
import { RenameResume, statusTone } from "./Resumes";
import "./prep.css";
import "./feature-pages.css";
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

export { filterApplications } from "./pairing";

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

function missingOpenRoute(error: unknown) {
  return /^(?:Error:\s*)?Not Found\s*\(HTTP 404\)\s*$/i.test(String(error));
}
function recoverableSourceDetail(error: unknown) {
  return missingOpenRoute(error) || /HTTP (?:408|429|5\d\d)\b|network|timed? ?out|could not be reached|failed to fetch/i.test(String(error));
}
function lostSourceAccess(error: unknown) {
  return !missingOpenRoute(error) && (accessRejected(error) || /\bHTTP 404\b|revoked|no longer accepts|not[ _-]?(linked|connected)/i.test(String(error)));
}

type OpenedTrackerRow = {
  application: Pick<ApplicationItem, "id" | "role">;
  foreign: string | null;
  detail: ApplicationDetail | null;
  savedSourceId?: string;
};
export interface LinkedTrackerSelection {
  id: string; role: string; action: "detail" | "mock"; sourceId?: string;
}

function HubRubySourceLink({ id, scope }: { id: string; scope: WorkspaceRequestScope }) {
  const [source, setSource] = useState<{ key: string; url: string } | null>(null);
  const key = JSON.stringify([id, scope.accountScope, scope.profile]);
  useEffect(() => {
    let active = true;
    void rest.hubRubyApplicationUrl(id, scope).then(url => {
      if (active && url) setSource({ key, url });
    }).catch(() => {});
    return () => { active = false; };
  }, [key]);
  return source?.key === key ? <PostingLink url={source.url} label="View details in HubRuby" /> : null;
}

type PanelDestination = { panel: TrackerPanel; boardId: string | null };

export function Applications({
  active = true,
  practiceEntry,
  onReviewMock,
  hubRubyConnection, hubRubyLinkError, onRetryHubRubyLink, workspaceScope, onHubRubyOpen, trackerPreferenceScope,
  running = false,
  focus,
}: {
  active?: boolean;
  hubRubyConnection?: CareerOsConnection | null;
  hubRubyLinkError?: string | null;
  onRetryHubRubyLink?: () => void;
  workspaceScope?: WorkspaceRequestScope;
  trackerPreferenceScope?: string;
  onHubRubyOpen?: (profileId: string, entry: LinkedTrackerSelection) => void;
  practiceEntry?: PracticeEntry | null;
  onReviewMock?: (id: string) => void;
  running?: boolean;
  /** An application to show, selected from call setup. */
  focus?: { id: string; n: number; sourceId?: string } | null;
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
  useEffect(() => { if (focus) closePractice(); }, [focus?.n]);
  const { applications, error, reload, includeApplication } = useCatalog(active && !practicing);
  const [view, setView] = useState<"board" | "list">("board");
  const stageWrites = useRef(new Set<string>());
  const [pendingStages, setPendingStages] = useState<ReadonlySet<string>>(new Set());
  const toast = useToast();
  const [selected, setSelected] = useState<string | null>(focus?.id ?? null);
  const [adding, setAdding] = useState<PanelDestination | "general" | null>(null);
  const [q, setQ] = useState("");
  const origin = useRef<HTMLButtonElement | null>(null);
  const search = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!focus) return;
    ++navigation.current;
    setPreview(null);
    setOpenedDetail(null);
    setSavedSourceId(focus.sourceId ?? null);
    setSelected(focus.id);
  }, [focus?.id, focus?.n]);
  const [openedDetail, setOpenedDetail] = useState<ApplicationDetail | null>(null);
  const [savedSourceId, setSavedSourceId] = useState<string | null>(focus?.sourceId ?? null);
  const { here, profiles } = useContext(ProfileContext);
  const localData = useMemo(() => ({ local: applications, here: here ?? workspaceScope?.profile ?? null, hintScope: trackerPreferenceScope }),
    [applications, here, workspaceScope?.profile, trackerPreferenceScope]);
  const hub = useTrackerHubApplications(active && !practicing, hubRubyConnection, workspaceScope, q, onRetryHubRubyLink, view, localData);
  const [preview, setPreview] = useState<{ id: string; scope: string; issue?: "unavailable" | "workspace" | "server-version" | "rate-limit" } | null>(null);
  const detailRequests = useRef(new Map<string, ReturnType<typeof resolveRow>>());
  const lifetime = useRef(0);
  const navigation = useRef(0);
  useLayoutEffect(() => {
    stageWrites.current.clear();
    setPendingStages(previous => previous.size ? new Set() : previous);
    setPreview(current => !active || !current ? null : current.issue ? current : { ...current, issue: "unavailable" });
    return () => { ++lifetime.current; ++navigation.current; };
  }, [active, running, workspaceScope?.accountScope, workspaceScope?.profile, hubRubyConnection?.connected, hubRubyConnection?.user?.id]);
  const visible = useMemo(() => {
    const displayed = new Set(hub.items.map(item => item.pulled?.application_id));
    const local = (applications ?? []).filter(a => !hub.linkedLocalIds.has(a.id) || displayed.has(a.id));
    return trackerItems(local, hub.items, localData.here, hubRubyConnection, workspaceScope?.profile ?? null);
  }, [applications, hub.items, hub.linkedLocalIds, localData.here, hubRubyConnection, workspaceScope?.profile]);
  const previewRow = active && preview?.scope === hub.key ? visible.find(row => row.id === preview.id) : undefined;
  const selectedRow = selected ? visible.find(row => row.local?.id === selected) : undefined;
  const verifiedOwner = selectedRow?.remote?.user?.id ?? profiles.find(profile => profile.id === here)?.career_os_user_id
    ?? (hubRubyConnection?.account_type === "user" ? hubRubyConnection.user?.id : undefined);

  /** The source search binds a saved local UUID to a particular owner's home. */
  async function readSavedRow(row: TrackerItem, scope: WorkspaceRequestScope, allowHandoff: boolean): Promise<OpenedTrackerRow | null> {
    const source = row.remote;
    const localId = source?.pulled?.application_id ?? (row.local?.career_os?.application_id === source?.id ? row.local?.id : null);
    if (!source?.user?.id || !source.profile_id || !localId) return null;
    if (source.profile_id !== (scope.profile ?? here)) {
      const home = profiles.find(p => p.id === source.profile_id && p.career_os_user_id === source.user?.id);
      if (!allowHandoff || !row.otherProfile || scope.profile !== null || !home || home.me) return null;
      return { application: { id: localId, role: row.role }, foreign: home.id, detail: null, savedSourceId: source.id };
    }
    if (row.otherProfile) return null;
    try {
      const detail = await rest.savedHubRubyApplication(localId, source.id, scope);
      return { application: detail, foreign: null, detail, savedSourceId: source.id };
    } catch (failure) {
      // A deleted or relinked local copy does not revoke the authorized source card.
      if (String(failure).includes("(HTTP 404)")) return null;
      throw failure;
    }
  }

  async function resolveRow(row: TrackerItem, includeMaterials = true, companyHint?: string, allowHandoff = false): Promise<OpenedTrackerRow> {
    if (row.local && !row.otherProfile && (!row.remote || !includeMaterials)) return { application: row.local, foreign: null, detail: null };
    const owner = row.remote?.user?.id ?? (hubRubyConnection?.account_type === "user" ? hubRubyConnection.user?.id : undefined);
    if (!row.remote || !workspaceScope || !owner) throw new Error("The linked application's workspace is unavailable.");
    const epoch = lifetime.current;
    let detail: ApplicationDetail & { profile_id: string };
    try { detail = await rest.openCareerOs(row.remote.id, owner, workspaceScope, includeMaterials, companyHint); }
    catch (failure) {
      if (epoch !== lifetime.current || !recoverableSourceDetail(failure) || lostSourceAccess(failure)) throw failure;
      const saved = await readSavedRow(row, workspaceScope, allowHandoff);
      if (saved) return saved;
      throw failure;
    }
    const foreign = row.otherProfile || (here != null && detail.profile_id !== here) ? detail.profile_id : null;
    return { application: detail, foreign, detail };
  }
  function readDetails(row: TrackerItem, allowHandoff: boolean, companyHint?: string) {
    // Closing and reopening the same card can reuse its authorized read. Separate scopes never share a request.
    const key = JSON.stringify([lifetime.current, row.id, allowHandoff]);
    let pending = detailRequests.current.get(key);
    if (!pending) {
      const request = resolveRow(row, true, companyHint, allowHandoff);
      detailRequests.current.set(key, request);
      void request.finally(() => detailRequests.current.delete(key)).catch(() => {});
      pending = request;
    }
    return pending;
  }
  function setPending(id: string, pending: boolean) {
    if (pending) stageWrites.current.add(id);
    else stageWrites.current.delete(id);
    setPendingStages(new Set(stageWrites.current));
  }
  async function activate(row: TrackerItem, action: "detail" | "mock", button?: HTMLButtonElement, companyHint?: string) {
    if (!active || stageWrites.current.has(row.id) || (action === "mock" && running)) return;
    if (button) origin.current = button;
    const ticket = ++navigation.current;
    if (action === "detail") {
      if (!row.remote && row.local) {
        setOpenedDetail(null);
        setSavedSourceId(null);
        setPreview(null);
        setSelected(row.local.id);
        return;
      }
      const cannotSwitch = row.otherProfile && (running || !onHubRubyOpen);
      setPreview({ id: row.id, scope: hub.key, issue: cannotSwitch ? "workspace" : undefined });
      if (cannotSwitch) return;
    }
    const epoch = lifetime.current;
    if (action === "mock") setPending(row.id, true);
    try {
      const { application, detail, foreign, savedSourceId } = await readDetails(row, action === "detail", companyHint);
      if (epoch !== lifetime.current || ticket !== navigation.current) return;
      setPreview(null);
      if (foreign) {
        if (running) throw new Error("Finish the current session to switch workspaces.");
        if (!onHubRubyOpen) throw new Error("Switch to the application's workspace to open it.");
        onHubRubyOpen(foreign, { id: application.id, role: application.role, action, ...(savedSourceId ? { sourceId: savedSourceId } : {}) });
      } else {
        if (detail) {
          if (!savedSourceId && row.remote && (!row.remote.pulled || row.remote.pulled.changed || row.remote.pulled.application_id !== detail.id)) {
            hub.saved(row.remote, detail, !detail.source_detail_pending);
          }
          includeApplication(detail);
        }
        if (action === "mock") launchMock(application);
        else { setOpenedDetail(detail); setSavedSourceId(savedSourceId ?? null); setSelected(application.id); }
      }
    } catch (failure) {
      if (epoch === lifetime.current && row.remote && !missingOpenRoute(failure)) hub.accessFailure(failure);
      if (epoch !== lifetime.current || ticket !== navigation.current) return;
      if (action === "detail" && row.remote && recoverableSourceDetail(failure)) {
        const issue = missingOpenRoute(failure) ? "server-version" : /HTTP 429\b/.test(String(failure)) ? "rate-limit" : "unavailable";
        setPreview({ id: row.id, scope: hub.key, issue });
      } else {
        setPreview(null);
        toast({ tone: "error", text: "Could not open " + row.company + ". " + String(failure) });
      }
    } finally { if (action === "mock" && epoch === lifetime.current) setPending(row.id, false); }
  }
  async function moveToPanel(row: TrackerItem, panel: TrackerPanel) {
    if (!active || row.otherProfile || panelForApplication(row, hub.board) === panel.id || stageWrites.current.has(row.id)) return;
    const epoch = lifetime.current;
    setPending(row.id, true);
    try {
      const { application, foreign } = await resolveRow(row, false);
      if (epoch !== lifetime.current) return;
      if (foreign) throw new Error("Open the application in its owner's workspace to change the stage.");
      const updated = await rest.updateApplication(application.id, {
        ...(panel.on_enter_stage ? { stage: panel.on_enter_stage } : {}),
        ...(hub.board ? { tracker_placement: { board_id: hub.board.id, list_id: panel.id } } : {}),
      }, workspaceScope);
      if (epoch !== lifetime.current) return;
      includeApplication(updated);
      if (row.remote) hub.saved(row.remote, updated, false);
      hub.adjustPanelCounts(panelForApplication(row, hub.board), panel.id);
      toast({ tone: "success", text: updated.role + " at " + updated.company + " moved to " + panel.title + "." });
    } catch (failure) {
      if (epoch === lifetime.current && row.remote && !missingOpenRoute(failure)) hub.accessFailure(failure);
      if (epoch === lifetime.current) toast({ tone: "error", text: "Could not change the stage for " + row.company + ". " + String(failure) });
    } finally { if (epoch === lifetime.current) setPending(row.id, false); }
  }

  const backToLibrary = () => {
    ++navigation.current;
    setPreview(null);
    setSelected(null);
    setOpenedDetail(null);
    setSavedSourceId(null);
  };
  const restoreCardFocus = () => {
    requestAnimationFrame(() => {
      const target = origin.current?.isConnected && !origin.current.disabled ? origin.current : search.current;
      if (target?.isConnected && !target.closest('[hidden], [inert], [aria-hidden="true"]')) target.focus({ preventScroll: true });
    });
  };
  const checkingLink = !!workspaceScope && hubRubyConnection === null && !hubRubyLinkError;
  const boardView = view === "board";
  const linkedBoard = boardView && (!!hubRubyConnection?.connected || checkingLink || !!hubRubyLinkError);
  const panels = hub.board?.lists.length ? hub.board.lists : defaultTrackerPanels;
  const panelTotals = panels.map(panel => hub.panels[panel.id]?.total);
  const boardTotal = linkedBoard && panelTotals.every((n): n is number => n != null)
    ? panelTotals.reduce((sum, n) => sum + n, 0) : null;
  const initialHubLoad = hub.loading && !hub.cursor;
  const shown = visible.length || (applications && !initialHubLoad && !checkingLink) ? filterApplications(visible, q) : null;
  const pagedList = active && view === "list" && !practicing;
  const loadNext = hub.cursor && !hub.error ? hub.more : undefined;
  const listPaging = useTrackerScrollPaging(pagedList ? hub.cursor : null, pagedList ? loadNext : undefined,
    JSON.stringify([hub.key, pagedList]));

  const renderBoard = (list: TrackerItem[]) => (
    <TrackerBoard applications={list} board={hub.board} pending={pendingStages} query={q.trim()}
      initializing={checkingLink || (!applications && !error) || (linkedBoard && hub.loading && !Object.keys(hub.panels).length)}
      feeds={linkedBoard ? hub.panels : undefined} unavailable={!!hub.error || !!hubRubyLinkError || (!!error && !applications && !linkedBoard)}
      onRetry={hub.retry} onApproachEnd={hub.more}
      preferenceScope={trackerPreferenceScope} onAdd={panel => setAdding({ panel, boardId: hub.board?.id ?? null })}
      onMove={moveToPanel} onOpen={(row, button) => void activate(row, "detail", button)}
      mockAction={app => <MockInterviewButton running={running} iconLabel={`Start mock interview for ${app.role} at ${app.company}`} onStart={() => void activate(app, "mock")} />} />
  );

  return (
    <div className={`apps prep-workspace${practicing ? " is-practicing" : ""}`}>
      {practicing && <h1 className="ui-visually-hidden">Interview Tracker</h1>}
      {practicing && <div className="prep-return"><Button variant="ghost" onClick={closePractice}>Back to applications</Button></div>}
      {!practicing && error && (boardView || !!applications?.length) && <Banner tone="danger" title="Could not refresh applications" action={<Button size="sm" onClick={reload}>Retry</Button>}>{error}</Banner>}
      {practice && <div hidden={!practicing} className="prep-practice"><Practice active={active && practicing} running={running} entry={practice.entry}
        onReview={id => { closePractice(); onReviewMock?.(id); }} /></div>}
      <DataActivity.Provider value={active && !practicing}><div hidden={practicing}
        className={`prep-library-layout${pagedList ? " tracker-list-scroll" : ""}`}
        role={pagedList ? "region" : undefined} aria-label={pagedList ? "Application list" : undefined}
        tabIndex={pagedList ? 0 : undefined} {...(pagedList ? listPaging : {})}>
        <section className="prep-library" aria-label="Applications">
          <div className="prep-library-heading">
            <h1>Interview Tracker {!q && (linkedBoard ? boardTotal !== null : !!shown) && <span aria-hidden="true">{linkedBoard ? boardTotal?.toLocaleString() : visible.length.toLocaleString() + (hub.cursor ? "+" : "")}</span>}</h1>
            <div className="ui-row-inline">
              <MockInterviewButton running={running} iconLabel="Start general mock interview" onStart={() => launchMock()} />
              <Button variant="primary" icon={<Icon name="plus" size={16} />} onClick={() => setAdding("general")}>Add application</Button>
            </div>
          </div>
          <div className="prep-library-tools" data-tour="tracker-views">
            <div className="prep-search">
              <Icon name="search" size={16} />
              <Input ref={search} type="search" maxLength={200} aria-label="Search company or role" placeholder="Search company or role" value={q} onChange={(e) => setQ(e.target.value)} />
            </div>
            <SegmentedControl size="sm" label="Tracker view" value={view} onChange={setView} options={[["board", "Board"], ["list", "List"]]} />
          </div>
          {hubRubyLinkError && <Banner tone="warning" title="Could not check the HubRuby connection" action={onRetryHubRubyLink && <Button size="sm" onClick={onRetryHubRubyLink}>Retry connection</Button>}>{hubRubyLinkError}</Banner>}
          {!boardView && checkingLink && <p role="status" className="ui-field-hint">Checking the HubRuby connection…</p>}
          {hub.error && <Banner tone="warning" title="Could not load HubRuby applications" action={<Button size="sm" onClick={() => hub.retry()}>Retry HubRuby</Button>}>{hub.error}</Banner>}
          {!boardView && initialHubLoad && <p role="status" className="ui-field-hint">Loading HubRuby applications…</p>}
          {boardView ? renderBoard(filterApplications(visible, q)) : <ListState items={shown} error={error} onRetry={reload} loadingLabel="applications" empty={hub.cursor ? null : hubRubyLinkError || checkingLink || hub.error || initialHubLoad ? null : q.trim() ?
            <EmptyState icon={<Icon name="search" size={28} />} title="No applications match" action={<Button size="sm" onClick={() => setQ("")}>Clear search</Button>}>Try another company or role.</EmptyState> :
            <EmptyState icon={<Icon name="briefcase" size={28} />} title="No applications yet" action={<Button onClick={() => setAdding("general")}>Add application</Button>} />
          }>
            {(list) => <div className="prep-index">
              <div className="prep-index-labels" aria-hidden="true"><span>Company &amp; role</span><span>Resume</span><span>Stage</span></div>
              <ul aria-label="All applications">{list.map(a => <li key={a.remote ? JSON.stringify([a.remote.user?.id, a.remote.id]) : a.id}>
                <button type="button" className="prep-index-row" disabled={pendingStages.has(a.id)} onClick={event => void activate(a, "detail", event.currentTarget)}>
                  <span className="prep-index-identity">
                    <span className="prep-company-initials" aria-hidden="true">{a.company.trim().split(/\s+/).slice(0, 2).map(word => Array.from(word)[0]).join("").toUpperCase()}</span>
                    <span><strong>{a.company}</strong><small>{a.role}</small>{a.ownerName && <small>{a.ownerName}</small>}</span>
                  </span>
                  <span className="prep-index-resume"><Icon name="document" size={15} /><span>{a.resumeLabel}</span></span>
                  <span className="prep-index-stage" data-stage={a.stage}>{hub.board?.lists.find(panel => panel.id === panelForApplication(a, hub.board))?.title ?? stageLabel(a.stage)}</span>
                </button>
                <MockInterviewButton running={running} iconLabel={`Start mock interview for ${a.role} at ${a.company}`} onStart={() => void activate(a, "mock")} />
              </li>)}</ul>
            </div>}
          </ListState>}
        </section>
      </div>
      <ApplicationDrawer open={active && !practicing && !!(selected || previewRow)} preview={!selected}
        beginClose={() => {
          const closingIntent = ++navigation.current;
          return () => { if (navigation.current === closingIntent) backToLibrary(); };
        }} restoreFocus={restoreCardFocus}>
        {previewRow && !selected && <>
          <RecordHeading company={previewRow.company} role={previewRow.role} stage={previewRow.stage}
            panel={panels.find(p => p.id === panelForApplication(previewRow, hub.board))?.title}
            source={previewRow.remote?.source_site} url={previewRow.remote?.url} owner={previewRow.ownerName}
            updated={previewRow.remote?.updated_at} created={previewRow.remote?.created_at} />
          {previewRow.remote && previewRow.remote.resume !== "none" && <p className="ui-field-hint">
            {previewRow.remote.resume === "tailored" ? "Tailored résumé on file in HubRuby" : "Base résumé on file in HubRuby"}
          </p>}
          <div className="drawer-recovery">
            {preview?.issue === "workspace" ? <>
              <p role="status">{running ? "Finish the current session to open this application in its owner’s workspace." : "This application belongs to another workspace."}</p>
              {!running && onHubRubyOpen && <Button size="sm" onClick={() => void activate(previewRow, "detail")}>Open full application</Button>}
            </> : preview?.issue ? <>
              <p role="status">Full application details are unavailable.{preview.issue === "server-version" && " Loading this HubRuby record in CoRuby requires a server update."}
                {preview.issue === "rate-limit" && " HubRuby is busy. Try again in a minute."}</p>
              <Button size="sm" onClick={() => void activate(previewRow, "detail", undefined, previewRow.company)}>Retry details</Button>
              {previewRow.remote && workspaceScope && <HubRubySourceLink id={previewRow.remote.id} scope={workspaceScope} />}
            </> : <p role="status">Loading application details…</p>}
          </div>
        </>}
        {selected && <ApplicationView key={JSON.stringify([selected, savedSourceId, savedSourceId && hubRubyConnection?.connected])}
          id={selected} initial={openedDetail?.id === selected && (!savedSourceId || hubRubyConnection?.connected) ? openedDetail : null}
          expectedSourceId={savedSourceId ?? undefined} summary={applications?.find(a => a.id === selected)}
          panel={selectedRow ? panels.find(p => p.id === panelForApplication(selectedRow, hub.board))?.title : undefined}
          sourceOwner={verifiedOwner} here={here} workspaceScope={hubRubyConnection?.connected ? workspaceScope : undefined}
          onAccessLost={error => { hub.accessFailure(error); backToLibrary(); void reload(); }}
          stamp={listStamp(applications?.find(a => a.id === selected))}
          running={running} onMockInterview={launchMock}
          onChanged={() => { hub.refreshBoard(); void reload(); }}
          onDeleted={() => { hub.refreshBoard(); backToLibrary(); void reload(); }} />}
      </ApplicationDrawer></DataActivity.Provider>
      <AddApplication open={adding !== null} destination={adding && adding !== "general" ? adding : undefined}
        workspaceScope={workspaceScope} onOpenChange={open => { if (!open) setAdding(null); }}
        onAdded={app => {
          includeApplication(app);
          if (!q.trim() || filterApplications([app], q).length) {
            const created = trackerItems([app], [], localData.here, hubRubyConnection, workspaceScope?.profile ?? null)[0];
            hub.adjustPanelCounts(null, panelForApplication(created, hub.board));
          }
          void reload();
          if (adding === "general") { setSavedSourceId(null); setSelected(app.id); }
        }} />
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

export function AddApplication({ open, inline = false, destination, workspaceScope, onOpenChange, onAdded, onBusyChange }: {
  destination?: PanelDestination; workspaceScope?: WorkspaceRequestScope;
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
      setFields({ ...EMPTY, stage: destination?.panel.on_enter_stage ?? EMPTY.stage });
      checks.reset();
      setError(null);
      setFileNote(null);
    }
    return () => { ++fileRead.current; };
  }, [open, destination]);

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
        ...(destination?.boardId ? { tracker_placement: { board_id: destination.boardId, list_id: destination.panel.id } } : {}),
      }, workspaceScope);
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
  return inline ? form : <Dialog open={open} onOpenChange={onOpenChange} title={destination ? "Add application to " + destination.panel.title : "Add application"} size="md" footer={actions}>
    {form}
  </Dialog>;
}

/** What the list knows of an application that its open view also shows: when the list reloads
 * (shown again, polled while a pack builds, after a source update) and this changes, the view reloads. */
export function listStamp(a: ApplicationItem | undefined): string {
  if (!a) return "";
  return JSON.stringify([a.updated_at, a.pack?.pack_id ?? null, a.pack?.available ?? null, a.resume?.version_id ?? null, a.resume?.label ?? null, a.resume?.status ?? null, a.career_os?.pulled_at ?? null]);
}

const trackerDate = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

function LastActivity({ updated, created }: { updated?: string; created?: string }) {
  for (const [label, value] of [["Updated", updated], ["Added", created]]) {
    if (!value) continue;
    const date = new Date(value);
    if (Number.isFinite(date.getTime())) return <p className="application-last-activity"><time dateTime={value}>{label} {trackerDate.format(date)}</time></p>;
  }
  return null;
}

function RecordHeading({ company, role, stage, panel, owner, source, url, updated, created, children }: {
  company: string; role: string; stage: Stage; panel?: string; owner?: string;
  source?: string | null; url?: string | null; updated?: string; created?: string; children?: ReactNode;
}) {
  return <div className="app-view-title">
    <p className="prep-record-company">{company}</p><h2>{role}</h2>
    <div className="prep-document-status">
      <Badge>{panel ?? stageLabel(stage)}</Badge>{children}
      {owner && <span>Owner · {owner}</span>}
      {source && <span>{source}</span>}
      <PostingLink key={url} url={url} />
    </div>
    <LastActivity updated={updated} created={created} />
  </div>;
}

function ApplicationView({ id, initial, summary, panel, expectedSourceId, sourceOwner, here, workspaceScope, onAccessLost,
  stamp, running, onMockInterview, onChanged, onDeleted }: {
  id: string; initial: ApplicationDetail | null; summary?: ApplicationItem; panel?: string;
  expectedSourceId?: string; sourceOwner?: string; here: string | null; workspaceScope?: WorkspaceRequestScope; onAccessLost: (error: unknown) => void;
  stamp: string;
  running: boolean;
  onMockInterview: (app: ApplicationDetail) => void;
  onChanged: () => void;
  onDeleted: () => void;
}) {
  const [app, setApp] = useState<ApplicationDetail | null>(initial);
  const [refreshing, setRefreshing] = useState(false);
  const refreshInFlight = useRef(false);
  const recordScope = useRef(0);
  useLayoutEffect(() => {
    refreshInFlight.current = false;
    setRefreshing(false);
    return () => { ++recordScope.current; };
  }, [id, workspaceScope?.accountScope, workspaceScope?.profile, sourceOwner, here]);
  const retryMaterials = async () => {
    if (!app?.career_os || !workspaceScope || !sourceOwner || refreshInFlight.current) return;
    const generation = recordScope.current;
    refreshInFlight.current = true;
    setRefreshing(true);
    try {
      const fresh = await rest.openCareerOs(app.career_os.application_id, sourceOwner, workspaceScope, true, app.company);
      if (generation !== recordScope.current) return;
      if (fresh.id !== app.id || (here && here !== fresh.profile_id)) { onAccessLost(new Error("Application workspace changed")); return; }
      setApp(fresh);
    } catch (failure) {
      if (generation === recordScope.current && lostSourceAccess(failure)) onAccessLost(failure);
    } finally {
      if (generation === recordScope.current) { refreshInFlight.current = false; setRefreshing(false); }
    }
  };
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const actionsButton = useRef<HTMLButtonElement>(null);
  const load = useCallback(async (policy?: ReadPolicy) => {
    const generation = recordScope.current;
    try {
      if (expectedSourceId && !workspaceScope) throw new Error("The linked workspace is unavailable.");
      const detail = expectedSourceId && workspaceScope
        ? await rest.savedHubRubyApplication(id, expectedSourceId, workspaceScope)
        : await rest.application(id, policy);
      if (generation === recordScope.current) { setApp(detail); setError(null); }
    } catch (failure) {
      if (generation === recordScope.current) {
        if (expectedSourceId && (!workspaceScope || lostSourceAccess(failure))) setApp(null);
        setError(String(failure));
      }
      return false;
    }
  }, [id, expectedSourceId, workspaceScope?.accountScope, workspaceScope?.profile]);
  const loadedStamp = useRef<string | null>(initial ? stamp : null);
  useEffect(() => { if (loadedStamp.current !== stamp) { loadedStamp.current = stamp; void load(); } }, [load, stamp]);
  usePolling(async () => {
    const status = await rest.catalogStatus();
    if (app?.versions.some(version => status.resumes.find(item => item.id === version.id)?.status !== version.status)) return load(POLL_READ);
  }, 3000, !!app && app.versions.some((v) => v.status === "extracting"), { key: id });
  const saved = (a: ApplicationDetail | null) => { if (a) setApp(a); onChanged(); };
  const shownPanel = summary?.stage === (app ?? summary)?.stage ? panel : undefined;

  return <div className="app-view prep-document">
    {!app && summary && !expectedSourceId && <RecordHeading company={summary.company} role={summary.role} stage={summary.stage} panel={shownPanel} source={summary.source_site} url={summary.url} updated={summary.updated_at} created={summary.created_at} />}
    {error && <div className="drawer-recovery"><p role="status">Could not load the application. {error}</p>
      <Button size="sm" onClick={() => void load({ refresh: true })}>Retry</Button></div>}
    {app ? <>
      <header className="app-view-head prep-document-head">
        <div className="application-drawer-heading">
          <RecordHeading company={app.company} role={app.role} stage={app.stage} panel={shownPanel} source={app.source_site} url={app.url} updated={app.updated_at} created={app.created_at}>
            <PackBadge pack={app.pack} />
          </RecordHeading>
          <div className="application-drawer-tools">
            <Button className="application-drawer-edit" size="sm" variant="ghost" icon={<Icon name="edit" size={15} />} onClick={() => setEditing(!editing)} aria-controls={`application-editor-${app.id}`} aria-expanded={editing} aria-label="Edit application">Edit</Button>
            <Menu label="Application actions" triggerRef={actionsButton} trigger={<Icon name="menu" size={18} />} items={[
              { label: "Delete application…", danger: true, onSelect: () => setDeleting(true) },
            ]} />
          </div>
        </div>
        <div className="prep-document-actions">
          <MockInterviewButton running={running} onStart={() => onMockInterview(app)} />
          <Button size="sm" icon={<Icon name="compass" size={15} />} onClick={() => openAsk({ kind: "application", id: app.id })}>Ask about this role</Button>
        </div>
      </header>
      {expectedSourceId && !app.source_detail_pending && workspaceScope && <div className="drawer-recovery">
        <p role="status">Showing the saved CoRuby application.</p>
        <HubRubySourceLink id={expectedSourceId} scope={workspaceScope} />
      </div>}
      {app.source_detail_pending && <div className="drawer-recovery">
        <p role="status">Showing application details from the tracker. Retry to load the job description and résumé.</p>
        <Button size="sm" disabled={!workspaceScope || !sourceOwner} loading={refreshing} onClick={retryMaterials}>Retry materials</Button>
        {app.career_os && workspaceScope && <HubRubySourceLink id={app.career_os.application_id} scope={workspaceScope} />}
      </div>}
      <MotionDisclosure open={editing} id={`application-editor-${app.id}`}>
        <DetailsEditor app={app} onCancel={() => setEditing(false)} onSaved={a => { saved(a); setEditing(false); }} />
      </MotionDisclosure>
      <div className="prep-record-materials">
        <ResumeSection app={app} onSaved={saved} />
        <ApplicationNotes app={app} onSaved={saved} />
        <JobDescription app={app} onSaved={saved} />
      </div>
    </> : !error && <div className="ui-skeleton-list" aria-busy="true"><span className="ui-visually-hidden" role="status">Loading the application…</span></div>}
    <ConfirmDialog open={deleting} onOpenChange={setDeleting} returnFocusRef={actionsButton} title={`Delete ${app?.company ?? "this application"}?`} confirmLabel="Delete application" onConfirm={async () => { await rest.deleteApplication(id); onDeleted(); }}>
      {app?.career_os ? "This deletes the CoRuby copy, its tailored resumes, and its interviews. The application will still appear in Interview Tracker while it is in HubRuby." : "Its tailored resumes and its interviews are deleted too."}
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
