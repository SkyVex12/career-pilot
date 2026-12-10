import { Practice, type PracticeEntry } from "./Practice";
import { ChatMark, openAsk } from "./Ask";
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
import { createContext, memo, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { api, rest, POLL_READ, accessRejected, type ReadPolicy, type WorkspaceRequestScope, type CareerOsConnection, type ApplicationDetail, type ApplicationFields, type ApplicationItem, type InterviewItem, type Stage, type TrackerPanel } from "./api";
import { STAGES, defaultTrackerPanels, filterApplications, localTrackerItem, trackerItems, panelForApplication, type TrackerItem, isTextFile, stageLabel } from "./pairing";
import { upcoming } from "./catalog";
import { ApplicationResume } from "./ApplicationResume";
import "./prep.css";
import "./feature-pages.css";
import { ACCEPT } from "./shared";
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
  ListState,
  Menu,
  SegmentedControl,
  Spinner,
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
  const currentRead = useRef<{ edits: Map<string, ApplicationItem> | null } | null>(null);
  const load = useCallback((policy?: ReadPolicy): Promise<void> => {
    if (inFlight.current) return inFlight.current;
    const request = ++revision.current;
    const edits = new Map<string, ApplicationItem>();
    const read: NonNullable<typeof currentRead.current> = { edits };
    currentRead.current = read;
    const operation = (async () => { try {
      const applicationRead = rest.applications(policy).then(({ applications }) => {
        if (currentRead.current !== read) return;
        // Publish cards independently of the interview schedule, preserving newer explicit selections.
        const rows = applications.map(item => {
          const updated = edits.get(item.id);
          edits.delete(item.id);
          return updated ?? item;
        });
        setApplications([...Array.from(edits.values()).reverse(), ...rows]);
      }).finally(() => { read.edits = null; });
      const [, i] = await Promise.all([applicationRead, rest.interviews(policy)]);
      if (currentRead.current !== read) return;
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
    currentRead.current?.edits?.set(application.id, application);
    setApplications(items => items?.some(item => item.id === application.id)
      ? items.map(item => item.id === application.id ? application : item)
      : [application, ...(items ?? [])]);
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
      currentRead.current = null;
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
  useEffect(() => () => { ++revision.current; currentRead.current = null; inFlight.current = null; }, []);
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

const mockInterviewNotice = "Practice with a simulated interviewer. Microphone audio is discarded after transcription. Your transcript and feedback stay in Session history until you delete the interview.";

const interviewHelp = {
  interview: { label: "Start interview", ready: "Open session setup with this application selected.",
    running: "Finish the current session to start an interview.", loading: "Preparing interview setup…" },
  mock: { label: "Mock interview", ready: mockInterviewNotice,
    running: "Finish the current session to start a mock interview.", loading: "Preparing interview setup…" },
};

function InterviewDescriptions({ prefix }: { prefix: string }) {
  return <div hidden>{(["interview", "mock"] as const).map(kind => (["ready", "running", "loading"] as const).map(state => {
    const id = `${prefix}-${kind}-${state}`;
    return <span key={id} id={id}>{interviewHelp[kind].label}. <span id={id + "-hint"}>{interviewHelp[kind][state]}</span></span>;
  }))}</div>;
}

const InterviewButton = memo(function InterviewButton({ kind, running, disabled, loading, onStart, iconLabel, descriptionPrefix }: {
  kind: keyof typeof interviewHelp;
  descriptionPrefix: string;
  disabled?: boolean;
  loading?: boolean;
  running: boolean;
  onStart?: () => void;
  iconLabel?: string;
}) {
  const mock = kind === "mock";
  const state = loading ? "loading" : running ? "running" : "ready";
  const { label, [state]: hint } = interviewHelp[kind];
  const id = `${descriptionPrefix}-${kind}-${state}`;
  const icon = <Icon name={mock ? "practiceTarget" : "video"} size={16} />;
  return iconLabel ? <Tooltip descriptionId={id} content={<><strong>{label}.</strong> {hint}</>}>
    <IconButton className={"prep-row-action prep-row-" + kind} label={iconLabel} title="" icon={loading ? <Spinner size="sm" label={null} /> : icon}
      aria-busy={loading || undefined} disabled={running || disabled} onClick={onStart}
      data-shortcut-kind={onStart ? undefined : kind} />
  </Tooltip> : <Button size="sm" variant={mock ? "secondary" : "primary"} title={label + ". " + hint} icon={icon} loading={loading}
    disabled={running || disabled} aria-label={mock ? "Practice mock interview" : "Start interview"} aria-describedby={id + "-hint"}
    onClick={onStart}>{mock ? "Practice" : "Interview"}</Button>;
});

function missingOpenRoute(error: unknown) {
  return /^(?:Error:\s*)?Not Found\s*\(HTTP 404\)\s*$/i.test(String(error)) ||
    (/HTTP 422\b/.test(String(error)) && /preview_only|extra inputs are not permitted|extra_forbidden/i.test(String(error)));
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
  id: string; role: string; action: "detail" | "mock" | "interview" | "ask"; sourceId?: string;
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

type TrackerWrite = "move" | "mock" | "interview" | "ask";
type PanelDestination = { panel: TrackerPanel; boardId: string | null };

export function Applications({
  active = true,
  practiceEntry,
  onReviewMock,
  onStartInterview,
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
  onStartInterview?: (application: ApplicationItem) => void;
  running?: boolean;
  /** An application to show, selected from call setup. */
  focus?: { id: string; n: number; sourceId?: string; action?: "interview" } | null;
}) {
  const interviewDescriptions = useId();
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
  const writes = useRef(new Map<string, TrackerWrite>());
  const [pending, setPendingActions] = useState<ReadonlyMap<string, TrackerWrite>>(new Map());
  const toast = useToast();
  const [selected, setSelected] = useState<string | null>(focus?.action === "interview" ? null : focus?.id ?? null);
  const [adding, setAdding] = useState<PanelDestination | "general" | null>(null);
  const [q, setQ] = useState("");
  const origin = useRef<HTMLButtonElement | null>(null);
  const search = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!focus || focus.action === "interview") return;
    ++navigation.current;
    setPreview(null);
    setOpenedDetail(null);
    setSavedSourceId(focus.sourceId ?? null);
    setSelected(focus.id);
  }, [focus?.id, focus?.n, focus?.action]);
  const [openedDetail, setOpenedDetail] = useState<ApplicationDetail | null>(null);
  const [savedSourceId, setSavedSourceId] = useState<string | null>(focus?.sourceId ?? null);
  const { here, profiles } = useContext(ProfileContext);
  const localData = useMemo(() => ({ local: applications, here: here ?? workspaceScope?.profile ?? null, hintScope: trackerPreferenceScope }),
    [applications, here, workspaceScope?.profile, trackerPreferenceScope]);
  const hub = useTrackerHubApplications(active && !practicing, hubRubyConnection, workspaceScope, q, onRetryHubRubyLink, view, localData);
  const [preview, setPreview] = useState<{ id: string; scope: string; issue?: "unavailable" | "workspace" | "server-version" | "rate-limit" } | null>(null);
  const detailRequests = useRef(new Map<string, ReturnType<typeof rest.openCareerOs>>());
  const lifetime = useRef(0);
  const navigation = useRef(0);
  useLayoutEffect(() => {
    writes.current.clear();
    setPendingActions(previous => previous.size ? new Map() : previous);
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
    // Share only an identical source read within this account, active profile, and source owner.
    // Each action separately verifies its authority to fall back to a saved record.
    const key = JSON.stringify([epoch, workspaceScope.accountScope, workspaceScope.profile, here, owner,
      row.remote.id, includeMaterials, companyHint]);
    let request = detailRequests.current.get(key);
    if (!request) {
      request = rest.openCareerOs(row.remote.id, owner, workspaceScope, includeMaterials, companyHint);
      detailRequests.current.set(key, request);
      void request.finally(() => detailRequests.current.delete(key)).catch(() => {});
    }
    try { detail = await request; }
    catch (failure) {
      if (epoch !== lifetime.current || !recoverableSourceDetail(failure) || lostSourceAccess(failure)) throw failure;
      const saved = await readSavedRow(row, workspaceScope, allowHandoff);
      if (saved) return saved;
      throw failure;
    }
    const foreign = row.otherProfile || (here != null && detail.profile_id !== here) ? detail.profile_id : null;
    return { application: detail, foreign, detail };
  }
  function setPending(id: string, action: TrackerWrite | null) {
    if (action) writes.current.set(id, action);
    else writes.current.delete(id);
    setPendingActions(new Map(writes.current));
  }
  async function prepareInterview(id: string, epoch: number, ticket: number) {
    const prepared = await rest.prepareSessionApplication(id, workspaceScope);
    if (epoch !== lifetime.current || ticket !== navigation.current) return;
    if (prepared.id !== id || prepared.session_setup_eligible === false) throw new Error("The selected application was not prepared. Try again.");
    const item = { ...prepared, session_setup_eligible: true };
    includeApplication(item);
    backToLibrary();
    onStartInterview?.(item);
  }
  const consumedInterview = useRef<string | null>(null);
  useEffect(() => {
    if (!active || running || !onStartInterview || !workspaceScope || focus?.action !== "interview") return;
    const key = JSON.stringify([workspaceScope.accountScope, workspaceScope.profile, focus.id, focus.n]);
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled || consumedInterview.current === key) return;
      consumedInterview.current = key;
      const epoch = lifetime.current, ticket = ++navigation.current;
      setPending(focus.id, "interview");
      void prepareInterview(focus.id, epoch, ticket).catch(error => {
        if (epoch === lifetime.current && ticket === navigation.current) {
          toast({ tone: "error", text: "Could not set up the interview. " + String(error) });
        }
      }).finally(() => { if (epoch === lifetime.current) setPending(focus.id, null); });
    });
    return () => { cancelled = true; };
  }, [active, running, focus?.id, focus?.n, focus?.action, workspaceScope?.accountScope, workspaceScope?.profile, onStartInterview]);
  async function activate(row: TrackerItem, action: LinkedTrackerSelection["action"], button?: HTMLButtonElement, companyHint?: string) {
    if (!active || writes.current.has(row.id)) return;
    if (running && (action === "interview" || action === "mock" || (row.otherProfile && action === "ask"))) return;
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
    let preparedId: string | null = null;
    if (action !== "detail") setPending(row.id, action);
    try {
      const { application, detail, foreign, savedSourceId } = await resolveRow(row, true, companyHint ?? row.remote?.company, row.otherProfile && action === "detail");
      if (epoch !== lifetime.current || ticket !== navigation.current) return;
      if (foreign) {
        if (running) throw new Error("Finish the current session to switch workspaces.");
        if (!onHubRubyOpen) throw new Error("Switch to the application's workspace to open it.");
        setPreview(null);
        onHubRubyOpen(foreign, { id: application.id, role: application.role, action, ...(savedSourceId ? { sourceId: savedSourceId } : {}) });
      } else {
        if (action !== "detail" && row.id !== application.id) {
          preparedId = application.id;
          setPending(preparedId, action);
        }
        if (detail && action !== "interview") {
          if (!savedSourceId && row.remote && (!row.remote.pulled || row.remote.pulled.changed !== false || row.remote.pulled.application_id !== detail.id)) {
            hub.saved(row.remote, detail, !detail.source_detail_pending);
          }
          includeApplication(detail);
        }
        if (action === "interview") await prepareInterview(application.id, epoch, ticket);
        else if (action === "ask") {
          setPreview(null);
          openAsk({ kind: "application", id: application.id });
        } else if (action === "mock") {
          setPreview(null);
          launchMock(application);
        } else {
          setPreview(null);
          setOpenedDetail(detail); setSavedSourceId(savedSourceId ?? null); setSelected(application.id);
        }
      }
    } catch (failure) {
      if (epoch === lifetime.current && row.remote && !missingOpenRoute(failure)) hub.accessFailure(failure);
      if (epoch !== lifetime.current || ticket !== navigation.current) return;
      if (action === "detail" && row.remote && recoverableSourceDetail(failure)) {
        const issue = missingOpenRoute(failure) ? "server-version" : /HTTP 429\b/.test(String(failure)) ? "rate-limit" : "unavailable";
        setPreview({ id: row.id, scope: hub.key, issue });
      } else {
        if (action === "detail" || lostSourceAccess(failure)) setPreview(null);
        else if (preview?.id === row.id && recoverableSourceDetail(failure)) {
          setPreview({ id: row.id, scope: hub.key, issue: "unavailable" });
        }
        toast({ tone: "error", text: (action === "interview" ? "Could not set up the interview for " : "Could not open ") + row.company + ". " + String(failure) });
      }
    } finally {
      if (action !== "detail" && epoch === lifetime.current) {
        setPending(row.id, null);
        if (preparedId) setPending(preparedId, null);
      }
    }
  }
  async function moveToPanel(row: TrackerItem, panel: TrackerPanel) {
    if (!active || row.otherProfile || panelForApplication(row, hub.board) === panel.id || writes.current.has(row.id)) return;
    const epoch = lifetime.current;
    setPending(row.id, "move");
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
    } finally { if (epoch === lifetime.current) setPending(row.id, null); }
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

  const interviewActions = (row: TrackerItem, compact = false) => {
    const suffix = " for " + row.role + " at " + row.company;
    const busy = pending.has(row.id);
    return <>
      <InterviewButton descriptionPrefix={interviewDescriptions} kind="interview" running={running} loading={pending.get(row.id) === "interview"} disabled={busy || !(row.otherProfile ? onHubRubyOpen : onStartInterview)}
        iconLabel={compact ? "Start interview" + suffix : undefined}
        onStart={compact ? undefined : () => void activate(row, "interview")} />
      <InterviewButton descriptionPrefix={interviewDescriptions} kind="mock" running={running} disabled={busy || (row.otherProfile && !onHubRubyOpen)}
        iconLabel={compact ? "Start mock interview" + suffix : undefined}
        onStart={compact ? undefined : () => void activate(row, "mock")} />
    </>;
  };
  // The row supplies the current application when clicked, so unchanged icon buttons can skip page updates.
  function startRowShortcut(row: TrackerItem, event: MouseEvent<HTMLDivElement>) {
    const button = event.target instanceof Element ? event.target.closest<HTMLButtonElement>("button[data-shortcut-kind]:enabled") : null;
    const kind = button?.dataset.shortcutKind;
    if (kind === "interview" || kind === "mock") void activate(row, kind);
  }
  const drawerActions = (row: TrackerItem) => (
    <div className="application-drawer-actions" role="group" aria-label="Application shortcuts">
      {interviewActions(row)}
      <Button size="sm" aria-label="Ask about this role" title="Ask about this role" icon={<ChatMark size={15} />}
        disabled={pending.has(row.id) || (row.otherProfile && (running || !onHubRubyOpen))}
        onClick={() => void activate(row, "ask")}>Ask</Button>
    </div>
  );
  const renderBoard = (list: TrackerItem[]) => (
    <TrackerBoard applications={list} board={hub.board} pending={pending} query={q.trim()}
      initializing={checkingLink || (!applications && !error) || (linkedBoard && hub.loading && !Object.keys(hub.panels).length)}
      feeds={linkedBoard ? hub.panels : undefined} unavailable={!!hub.error || !!hubRubyLinkError || (!!error && !applications && !linkedBoard)}
      onRetry={hub.retry} onApproachEnd={hub.more}
      preferenceScope={trackerPreferenceScope} onAdd={panel => setAdding({ panel, boardId: hub.board?.id ?? null })}
      onMove={moveToPanel} onOpen={(row, button) => void activate(row, "detail", button)}
      actions={app => interviewActions(app, true)} onActionClick={startRowShortcut} />
  );

  return (
    <div className={`apps prep-workspace${practicing ? " is-practicing" : ""}`}>
      <InterviewDescriptions prefix={interviewDescriptions} />
      {practicing && <h1 className="ui-visually-hidden">Interview Tracker</h1>}
      {practicing && <div className="prep-return"><Button variant="ghost" onClick={closePractice}>Back to applications</Button></div>}
      {!practicing && error && (boardView || !!applications?.length) && <Banner tone="danger" title="Could not refresh applications" action={<Button size="sm" onClick={reload}>Retry</Button>}>{error}</Banner>}
      {practice && <div hidden={!practicing} className="prep-practice"><Practice active={active && practicing} running={running} entry={practice.entry} workspaceScope={workspaceScope}
        onReview={id => { closePractice(); onReviewMock?.(id); }} /></div>}
      <DataActivity.Provider value={active && !practicing}><div hidden={practicing}
        className={`prep-library-layout${pagedList ? " tracker-list-scroll" : ""}`}
        role={pagedList ? "region" : undefined} aria-label={pagedList ? "Application list" : undefined}
        tabIndex={pagedList ? 0 : undefined} {...(pagedList ? listPaging : {})}>
        <section className="prep-library" aria-label="Applications">
          <div className="prep-library-heading">
            <h1>Interview Tracker {!q && (linkedBoard ? boardTotal !== null : !!shown) && <span aria-hidden="true">{linkedBoard ? boardTotal?.toLocaleString() : visible.length.toLocaleString() + (hub.cursor ? "+" : "")}</span>}</h1>
            <div className="ui-row-inline">
              <InterviewButton descriptionPrefix={interviewDescriptions} kind="mock" running={running} iconLabel="Start general mock interview" onStart={() => launchMock()} />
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
          {hub.error && !(linkedBoard && q.trim() && Object.values(hub.panels ?? {}).some(panel => panel.error)) && <Banner tone="warning" title="Could not load HubRuby applications" action={<Button size="sm" onClick={() => hub.retry()}>Retry HubRuby</Button>}>{hub.error}</Banner>}
          {!boardView && initialHubLoad && <p role="status" className="ui-field-hint">Loading HubRuby applications…</p>}
          {boardView ? renderBoard(filterApplications(visible, q)) : <ListState items={shown} error={error} onRetry={reload} loadingLabel="applications" empty={hub.cursor ? null : hubRubyLinkError || checkingLink || hub.error || initialHubLoad ? null : q.trim() ?
            <EmptyState icon={<Icon name="search" size={28} />} title="No applications match" action={<Button size="sm" onClick={() => setQ("")}>Clear search</Button>}>Try another company or role.</EmptyState> :
            <EmptyState icon={<Icon name="briefcase" size={28} />} title="No applications yet" action={<Button onClick={() => setAdding("general")}>Add application</Button>} />
          }>
            {(list) => <div className="prep-index">
              <div className="prep-index-labels" aria-hidden="true"><span>Company &amp; role</span><span>Resume</span><span>Stage</span></div>
              <ul aria-label="All applications">{list.map(a => <li key={a.remote ? JSON.stringify([a.remote.user?.id, a.remote.id]) : a.id}>
                <button type="button" className="prep-index-row" disabled={pending.has(a.id)} onClick={event => void activate(a, "detail", event.currentTarget)}>
                  <span className="prep-index-identity">
                    <span className="prep-company-initials" aria-hidden="true">{a.company.trim().split(/\s+/).slice(0, 2).map(word => Array.from(word)[0]).join("").toUpperCase()}</span>
                    <span><strong>{a.company}</strong><small>{a.role}</small>{a.ownerName && <small>{a.ownerName}</small>}</span>
                  </span>
                  <span className="prep-index-resume"><Icon name="document" size={15} /><span>{a.resumeLabel}</span></span>
                  <span className="prep-index-stage" data-stage={a.stage}>{hub.board?.lists.find(panel => panel.id === panelForApplication(a, hub.board))?.title ?? stageLabel(a.stage)}</span>
                </button>
                <div className="prep-index-actions" onClick={event => startRowShortcut(a, event)}>{interviewActions(a, true)}</div>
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
          {drawerActions(previewRow)}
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
          sourceOwner={verifiedOwner} here={here} resumeScope={workspaceScope} workspaceScope={hubRubyConnection?.connected ? workspaceScope : undefined}
          onAccessLost={error => { hub.accessFailure(error); backToLibrary(); void reload(); }}
          stamp={listStamp(applications?.find(a => a.id === selected))}
          drawerActions={app => drawerActions(localTrackerItem(app))}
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

export function AddApplication({ open, inline = false, forSessionSetup = false, destination, workspaceScope, onOpenChange, onAdded, onBusyChange }: {
  destination?: PanelDestination; workspaceScope?: WorkspaceRequestScope;
  open: boolean; inline?: boolean; forSessionSetup?: boolean; onOpenChange: (open: boolean) => void;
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
        ...(forSessionSetup ? { prepare_for_session: true } : {}),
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

/** Reload the open record when its visible content or resume pairing changes. */
export function listStamp(a: ApplicationItem | undefined): string {
  if (!a) return "";
  return JSON.stringify([a.updated_at, a.created_at, a.resume?.version_id, a.resume?.label, a.resume?.kind, a.resume?.manual, a.career_os?.pulled_at]);
}

const trackerDate = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

function LastActivity({ updated, created }: { updated?: string | null; created?: string | null }) {
  for (const [label, value] of [["Updated", updated], ["Added", created]]) {
    if (!value) continue;
    const date = new Date(value);
    if (Number.isFinite(date.getTime())) return <p className="application-last-activity"><time dateTime={value}>{label} {trackerDate.format(date)}</time></p>;
  }
  return null;
}

function RecordHeading({ company, role, stage, panel, owner, source, url, updated, created }: {
  company: string; role: string; stage: Stage; panel?: string; owner?: string;
  source?: string | null; url?: string | null; updated?: string | null; created?: string | null;
}) {
  return <div className="app-view-title">
    <p className="prep-record-company">{company}</p><h2>{role}</h2>
    <div className="prep-document-status">
      <Badge>{panel ?? stageLabel(stage)}</Badge>
      {owner && <span>Owner · {owner}</span>}
      {source && <span>{source}</span>}
      <PostingLink key={url} url={url} />
    </div>
    <LastActivity updated={updated} created={created} />
  </div>;
}

function ApplicationView({ id, initial, summary, panel, expectedSourceId, sourceOwner, here, workspaceScope, resumeScope, onAccessLost,
  stamp, drawerActions, onChanged, onDeleted }: {
  id: string; initial: ApplicationDetail | null; summary?: ApplicationItem; panel?: string;
  expectedSourceId?: string; sourceOwner?: string; here: string | null; workspaceScope?: WorkspaceRequestScope; resumeScope?: WorkspaceRequestScope; onAccessLost: (error: unknown) => void;
  stamp: string;
  drawerActions: (app: ApplicationDetail) => ReactNode;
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
  const saved = (a: ApplicationDetail | null) => { if (a) setApp(a); onChanged(); };
  const shownPanel = summary?.stage === (app ?? summary)?.stage ? panel : undefined;

  return <div className="app-view prep-document">
    {!app && summary && !expectedSourceId && <RecordHeading company={summary.company} role={summary.role} stage={summary.stage} panel={shownPanel} source={summary.source_site} url={summary.url} updated={summary.updated_at} created={summary.created_at} />}
    {error && <div className="drawer-recovery"><p role="status">Could not load the application. {error}</p>
      <Button size="sm" onClick={() => void load({ refresh: true })}>Retry</Button></div>}
    {app ? <>
      <header className="app-view-head prep-document-head">
        <div className="application-drawer-heading">
          <RecordHeading company={app.company} role={app.role} stage={app.stage} panel={shownPanel} source={app.source_site} url={app.url} updated={app.updated_at} created={app.created_at} />
          <div className="application-drawer-tools">
            <Button className="application-drawer-edit" size="sm" variant="ghost" icon={<Icon name="edit" size={15} />} onClick={() => setEditing(!editing)} aria-controls={`application-editor-${app.id}`} aria-expanded={editing} aria-label="Edit application">Edit</Button>
            <Menu label="Application actions" triggerRef={actionsButton} trigger={<Icon name="menu" size={18} />} items={[
              { label: "Delete application…", danger: true, onSelect: () => setDeleting(true) },
            ]} />
          </div>
        </div>
        {drawerActions(app)}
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
        <ApplicationResume key={JSON.stringify([app.id, resumeScope])} app={app} scope={resumeScope} onSaved={saved} />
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
    <div className="prep-section-head"><h3 id={`jd-${app.id}`}>Job description</h3><Button size="sm" onClick={() => { setText(app.jd_text); setError(null); setEditing(!editing); }} disabled={busy} aria-controls={`jd-editor-${app.id}`} aria-expanded={editing}>Edit job description</Button></div>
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
    <div className="prep-section-head"><h3 id={`notes-${app.id}`}>Session notes</h3><Button size="sm" onClick={() => { setText(app.note ?? ""); setError(null); setEditing(!editing); }} disabled={busy} aria-controls={`notes-editor-${app.id}`} aria-expanded={editing}>{app.note ? "Edit notes" : "Add notes"}</Button></div>
    <MotionDisclosure open={editing} id={`notes-editor-${app.id}`}><div className="prep-editor">
      <Field label="Session notes" error={error}><Textarea rows={3} autoFocus value={text} onChange={e => setText(e.target.value)} /></Field>
      <div className="prep-inline-actions prep-editor-actions"><Button variant="ghost" onClick={() => setEditing(false)} disabled={busy}>Cancel</Button><Button variant="primary" onClick={save} disabled={text === (app.note ?? "")} loading={busy}>Save notes</Button></div>
    </div></MotionDisclosure>
    {app.note && <MotionDisclosure open={!editing}><p className="prep-description">{app.note}</p></MotionDisclosure>}
  </section>;
}
