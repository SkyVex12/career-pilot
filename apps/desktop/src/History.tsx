// The selected workspace's past and active calls, including calls open on another device.
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { rest, type Employer, type HistoryCounts, type HistoryOptions, type ReadPolicy, type LiveSession, type HistorySession, type WorkspaceRequestScope } from "./api";
import { useCatalog } from "./Applications";
import { sessionDateTime, useOnShow } from "./shared";
import { InlineInterviewTitle } from "./InlineInterviewTitle";
import { SessionDetail } from "./SessionDetail";
import { HistoryProjectChats } from "./ProjectChatHistory";
import { MockInterviewDetail } from "./MockInterviewDetail";
import { canEditInterviewIdentity, historyStatus, InterviewContext, LiveNow, minutes, hasIncompleteInterviewIdentity, SESSION_TYPES, sessionIdentity, sessionLabels, SessionTypeBadge } from "./calls";
import { Button, EmptyState, Input, List, ListRow, ListState, PageHeader, SegmentedControl, Select } from "./ui";
import { Icon } from "./ui/Icon";
import "./feature-pages.css";

export { MODE_LABEL, minutes, sessionLabels } from "./calls";

const HISTORY_ICONS = { interview: "video", mock_interview: "practiceTarget", meeting: "work", standup: "users" } as const;

const STATES = [
  ["all", "All"],
  ["active", "Active"],
  ["completed", "Completed"],
] as const;

type HistoryView = Required<Pick<HistoryOptions, "state" | "kind" | "order">>;
const DEFAULT_VIEW: HistoryView = { state: "all", kind: "all", order: "newest" };

function historyKey(item: HistorySession) {
  return `${item.mode === "mock_interview" ? "mock" : "session"}:${item.id}`;
}

function needsInterviewLookup(session: Partial<HistorySession>) {
  // A current session's saved identity can include fields the user explicitly cleared.
  return (session.mode === "mock_interview" || (session.mode === "interview" && session.can_edit_interview_identity === undefined))
    && Boolean(session.job_id || session.interview_id) && hasIncompleteInterviewIdentity(sessionIdentity(session));
}

export function History({
  running,
  liveId,
  onOpenLive,
  active = true,
  ready = true,
  onSignIn,
  focusMock,
  workspaceScope,
}: {
  /** Shown now: a kept-open tab refreshes when shown again and polls only while shown. */
  active?: boolean;
  /** Signed in (or the dev token set): the API can be called. */
  ready?: boolean;
  /** A call runs in this app now. */
  running: boolean;
  /** That call's id. */
  liveId: string | null;
  onOpenLive: (live: LiveSession, microphoneOnly?: boolean) => Promise<void>;
  onSignIn?: () => void;
  workspaceScope?: WorkspaceRequestScope;
  focusMock?: { id: string; n: number } | null;
}) {
  const [chatFilter, setChatFilter] = useState(false);
  const showChats = chatFilter && !!workspaceScope;
  const typeId = useId();
  const restoreTypeFocus = useRef(false);
  useLayoutEffect(() => {
    if (restoreTypeFocus.current) document.getElementById(typeId)?.focus({ preventScroll: true });
    restoreTypeFocus.current = false;
  }, [showChats, typeId]);
  const [sessions, setSessions] = useState<HistorySession[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const pages = useRef(1), revision = useRef(0);
  const [refreshing, setRefreshing] = useState(false);
  const [counts, setCounts] = useState<HistoryCounts | null>(null);
  const [legacy, setLegacy] = useState(false);
  const [employers, setEmployers] = useState<Record<string, Employer>>({});
  const catalog = useCatalog(false);
  const missingCatalog = !catalog.applications || !catalog.interviews;
  const needsCatalog = sessions?.some(needsInterviewLookup);
  useEffect(() => {
    if (active && ready && !showChats && needsCatalog && missingCatalog) void catalog.reload();
  }, [active, ready, showChats, needsCatalog, missingCatalog, catalog.reload]);
  const identityFor = useMemo(() => {
    const applications = new Map(catalog.applications?.map(item => [item.id, item]));
    const interviews = new Map(catalog.interviews?.map(item => [item.id, item]));
    return (session: Partial<HistorySession>) => {
      const names = sessionIdentity(session);
      if (session.mode === "interview" && session.can_edit_interview_identity !== undefined) return names;
      const interview = session.interview_id ? interviews.get(session.interview_id) : undefined;
      const job = interview?.job_id || session.job_id;
      const application = job ? applications.get(job) : undefined;
      if (session.mode === "interview" || session.mode === "mock_interview") {
        return sessionIdentity({ ...session,
          job_title: names.job_title ?? application?.role ?? interview?.title,
          company: names.company ?? application?.company ?? interview?.company,
        });
      }
      const employer = session.employer_id ? employers[session.employer_id] : undefined;
      return sessionIdentity(session, {
        job_title: application?.role ?? interview?.title ?? employer?.title,
        company: application?.company ?? interview?.company ?? employer?.name,
      });
    };
  }, [catalog.applications, catalog.interviews, employers]);
  const labelsFor = useCallback((session: Partial<HistorySession>) => sessionLabels({ ...session, ...identityFor(session) }), [identityFor]);
  const resolving = (session: Partial<HistorySession>) => needsInterviewLookup(session) && missingCatalog && !catalog.error;
  const [open, setOpen] = useState<{ id: string; mock: boolean } | null>(null);
  const titleWrites = useRef(new Map<string, Promise<boolean>>());
  const trackTitleWrite = useCallback((id: string, request: Promise<boolean> | null) => {
    if (request) titleWrites.current.set(id, request);
    else titleWrites.current.delete(id);
  }, []);
  const reviewIntent = useRef(0);
  useEffect(() => () => { ++reviewIntent.current; }, [active]);
  const handledFocus = useRef<number | null>(null);
  // Returning to this tab always starts at the list; cached data and filters stay ready.
  useEffect(() => { if (!active) setOpen(null); }, [active]);
  useEffect(() => {
    if (active && ready && focusMock && handledFocus.current !== focusMock.n) {
      handledFocus.current = focusMock.n;
      setChatFilter(false);
      setOpen({ id: focusMock.id, mock: true });
    }
  }, [active, ready, focusMock]);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState(DEFAULT_VIEW);
  // Servers without counts serve only newest-first, unfiltered pages. Preserve these pages
  // when applying a local filter and switch to server-side filtering on a server upgrade.
  const serverView = legacy ? DEFAULT_VIEW : view;
  const previousView = useRef(serverView);
  const [loadingMore, setLoadingMore] = useState(false);
  const [query, setQuery] = useState("");

  function changeView(change: Partial<HistoryView>) {
    setView(previous => ({ ...previous, ...change }));
  }

  const read = useCallback(async (policy?: ReadPolicy) => {
    if (!ready || showChats) return;
    const ticket = ++revision.current;
    setRefreshing(true);
    setLoadingMore(false);
    try {
      const s = await rest.sessions(undefined, policy, undefined, { ...serverView, includeCounts: true, includeMock: true });
      const items = [...s.sessions]; let last = s, loaded = 1;
      while (loaded < pages.current && (last.next_cursor || last.next_before)) {
        if (ticket !== revision.current) return;
        last = await rest.sessions(last.next_before, policy, last.next_cursor, { ...serverView, includeMock: true });
        items.push(...last.sessions); loaded++;
      }
      if (ticket !== revision.current) return;
      pages.current = loaded;
      setSessions([...new Map(items.map(item => [historyKey(item), item])).values()]);
      setNext(last.next_before);
      setCursor(last.next_cursor ?? null);
      setCounts(s.counts ?? null);
      setLegacy(!s.counts);
      setError(null);
    } catch (e) {
      if (ticket === revision.current) setError(String(e));
    } finally { if (ticket === revision.current) setRefreshing(false); }
  }, [ready, showChats, serverView]);
  const load = useCallback(() => read(), [read]);
  useEffect(() => {
    if (serverView !== previousView.current) {
      previousView.current = serverView;
      pages.current = 1;
      setSessions(null);
      setNext(null);
      setCursor(null);
      setError(null);
    }
    void load();
    return () => { ++revision.current; };
  }, [load, serverView]);
  useOnShow(active, load);
  const wasRunning = useRef(running);
  useEffect(() => {
    if (wasRunning.current && !running && ready && active) void read({ refresh: true, wake: false });
    wasRunning.current = running;
  }, [active, ready, running, read]);

  // Current servers supply names on each row. Resolve old work calls without blocking the list.
  const needsEmployers = sessions?.some(s => s.employer_id && (s.job_title === undefined || s.company === undefined));
  useEffect(() => {
    if (!needsEmployers || !ready) return;
    let current = true;
    void rest.employers().then(({ employers }) => {
      if (current) setEmployers(Object.fromEntries(employers.map(employer => [employer.id, employer])));
    }).catch(() => {});
    return () => { current = false; };
  }, [needsEmployers, ready]);

  const more = async () => {
    if ((!next && !cursor) || refreshing || loadingMore) return;
    const ticket = revision.current;
    setLoadingMore(true);
    try {
      const s = await rest.sessions(next, undefined, cursor, { ...serverView, includeMock: true });
      if (ticket !== revision.current) return;
      pages.current++;
      setSessions((cur) => [...new Map([...(cur ?? []), ...s.sessions].map(item => [historyKey(item), item])).values()]);
      setNext(s.next_before);
      setCursor(s.next_cursor ?? null);
      setError(null);
    } catch (e) {
      if (ticket === revision.current) setError(String(e));
    } finally {
      if (ticket === revision.current) setLoadingMore(false);
    }
  };

  const shown = useMemo(() => {
    const words = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    if (!sessions) return null;
    const matches = sessions.filter(s => {
      if (view.state === "active" && s.status !== "live") return false;
      if (view.state === "completed" && s.status === "live") return false;
      if (view.kind === "interview" && s.mode !== "interview") return false;
      if (view.kind === "mock_interview" && s.mode !== "mock_interview") return false;
      if (view.kind === "work" && s.mode !== "meeting" && s.mode !== "standup") return false;
      const { title, context } = labelsFor(s);
      const searchable = [title, context, SESSION_TYPES[s.mode]?.name, s.platform, s.started_at?.slice(0, 10), s.started_at && sessionDateTime(s.started_at)].join(" ").toLocaleLowerCase();
      return words.every(word => searchable.includes(word));
    });
    return legacy && view.order === "oldest" ? matches.reverse() : matches;
  }, [sessions, view, query, labelsFor, legacy]);

  const total = counts?.total ?? sessions?.length;
  const activeCount = counts?.active ?? sessions?.filter(s => s.status === "live").length ?? 0;
  const hasMore = Boolean(next || cursor);
  const loadedOnly = legacy && hasMore;
  const filtered = view.kind !== "all" || view.state !== "all";

  async function openReview(session: HistorySession) {
    const intent = ++reviewIntent.current;
    // Clicking this row blurs its title field. Open the detail after the title has been saved.
    const write = session.mode === "interview" && titleWrites.current.get(session.id);
    if (write && !(await write)) return;
    if (intent === reviewIntent.current) setOpen({ id: session.id, mock: session.mode === "mock_interview" });
  }

  function titleSaved(id: string, historyTitle: string | null) {
    setSessions(previous => previous?.map(item => item.id === id && item.mode === "interview"
      ? { ...item, history_title: historyTitle } : item) ?? null);
    void read({ refresh: true });
  }

  if (!ready) {
    return (
      <>
        <PageHeader title="Session history" hideTitle />
        <EmptyState icon={<Icon name="history" size={28} />} title="Sign in to see your sessions" action={onSignIn && <Button variant="primary" onClick={onSignIn}>Open settings</Button>} />
      </>
    );
  }

  if (open) {
    const close = () => setOpen(null);
    const deleted = () => { close(); void read({ refresh: true }); };
    if (open.mock) {
      const item = sessions?.find(s => s.id === open.id && s.mode === "mock_interview");
      return <MockInterviewDetail key={open.id} sessionId={open.id} item={item} labelsFor={labelsFor}
        running={running} onClose={close} onDeleted={deleted} onChanged={() => void read({ refresh: true })} />;
    }
    const selected = sessions?.find(s => s.id === open.id && s.mode !== "mock_interview");
    return (
      <SessionDetail
        canReadAloud={active && !running}
        key={open.id}
        sessionId={open.id}
        identityFor={session => identityFor({ ...selected, ...session })}
        identityPending={session => resolving({ ...selected, ...session })}
        workspaceScope={workspaceScope}
        onTitleSaved={title => titleSaved(open.id, title)}
        editableIdentity={selected?.can_edit_interview_identity}
        onIdentitySaved={identity => {
          setSessions(previous => previous?.map(item => item.id === open.id && item.mode === "interview" ? { ...item, ...identity } : item) ?? null);
          void read({ refresh: true });
        }}
        onClose={close}
        onDeleted={deleted}
      />
    );
  }

  const typeFilter = <Select id={typeId} aria-label="Session type" value={showChats ? "project_ai" : view.kind} onChange={e => {
    const kind = e.target.value;
    restoreTypeFocus.current = showChats !== (kind === "project_ai");
    setChatFilter(kind === "project_ai");
    if (kind !== "project_ai" && kind !== view.kind) changeView({ kind: kind as HistoryView["kind"] });
  }}>
    <option value="all">All types</option><option value="interview">Live job interviews</option><option value="mock_interview">Mock interviews</option><option value="work">Work</option>
    {workspaceScope && <option value="project_ai">Project AI chats</option>}
  </Select>;
  const sortButton = <Button size="sm" variant="ghost" aria-label={`Sort by date: ${view.order} first`}
    icon={<Icon name={view.order === "newest" ? "chevronDown" : "chevronUp"} size={14} />}
    onClick={() => changeView({ order: view.order === "newest" ? "oldest" : "newest" })}>
    {view.order === "newest" ? "Newest" : "Oldest"}
  </Button>;
  return (
    <div className="history-workspace feature-page">
      <PageHeader title="Session history" hideTitle />
      {showChats && workspaceScope ? active && <HistoryProjectChats key={JSON.stringify([workspaceScope.accountScope, workspaceScope.profile])}
        workspaceScope={workspaceScope} typeFilter={typeFilter} order={view.order} sortButton={sortButton} /> : <>
      <div className="history-summary-line">
        <div className="history-counts ui-num" role="group" aria-label={loadedOnly ? "Loaded session summary" : "Session summary"}>
          {total !== undefined && <>
            <span><strong>{total.toLocaleString()}</strong> {total === 1 ? "session" : "sessions"}{loadedOnly && " loaded"}</span>
            <span><strong>{(counts?.completed ?? (total - activeCount)).toLocaleString()}</strong> completed</span>
            <span><strong>{activeCount.toLocaleString()}</strong> active</span>
          </>}
        </div>
        <Button size="sm" variant="ghost" icon={<Icon name="refresh" size={15} />} loading={refreshing} disabled={loadingMore} onClick={() => void read({ refresh: true })}>Refresh</Button>
      </div>
      <div className="history-controls">
        <div className="history-search-field" data-tour="history-filters">
          <Icon name="search" size={16} />
          <Input type="search" aria-label="Search sessions" placeholder="Search by role, company, title, or date" value={query} onChange={e => setQuery(e.target.value)} />
        </div>
        <div className="history-filters">
          <SegmentedControl label="Session status" size="sm" value={view.state} options={STATES} onChange={state => changeView({ state })} />
          <div className="history-options">
            {typeFilter}{sortButton}
          </div>
        </div>
      </div>
      {active && <LiveNow running={running} liveId={liveId} onOpen={onOpenLive} onEnded={load} />}
      {shown && query.trim() && <p className="history-matches" aria-live="polite">
        {shown.length.toLocaleString()} {shown.length === 1 ? "match" : "matches"}{hasMore ? " in loaded sessions" : ""}
      </p>}
      <ListState
        items={shown}
        error={error}
        onRetry={() => read({ refresh: true })}
        loadingLabel="sessions"
        empty={
          <EmptyState icon={<Icon name="history" size={28} />} title={query.trim() ? "No matching sessions" : filtered ? "No sessions match these filters" : "No sessions yet"} action={query.trim() ? <Button size="sm" onClick={() => setQuery("")}>Clear search</Button> : filtered ? <Button size="sm" onClick={() => changeView({ kind: "all", state: "all" })}>Show all sessions</Button> : undefined}>
            {hasMore ? "Load more sessions to see additional results." : query.trim() ? "Try another role, company, title, or date." : filtered ? undefined : "Your live job interviews, mock interviews, and work sessions appear here."}
          </EmptyState>
        }
      >
        {(items) => (
          <List label="Session history">
            {items.map((s) => {
              const status = historyStatus(s.mode === "mock_interview" ? s.practice_status : s.status);
              const { title, context } = labelsFor(s);
              const names = identityFor(s);
              const editable = canEditInterviewIdentity(s) && !resolving(s);
              const icon = <span className="history-session-icon" data-mode={s.mode}><Icon name={HISTORY_ICONS[s.mode]} /></span>;
              const timestamp = s.started_at ? sessionDateTime(s.started_at) : "Date unavailable";
              return (
                <ListRow
                  key={historyKey(s)}
                  onClick={editable ? undefined : () => void openReview(s)}
                  className={editable ? "history-editable-row" : undefined}
                  leading={editable ? <button type="button" className="history-open-review" onClick={() => void openReview(s)}
                    aria-label={[`Open ${title}`, SESSION_TYPES[s.mode].name, context, timestamp].filter(Boolean).join(" · ")}>{icon}</button> : icon}
                  title={<span className="session-titled-badge">{editable
                    ? <InlineInterviewTitle sessionId={s.id} title={title} historyTitle={s.history_title ?? null}
                        workspaceScope={workspaceScope} onSaved={value => titleSaved(s.id, value)} onWrite={trackTitleWrite} />
                    : <span className="ui-truncate">{title}</span>}<SessionTypeBadge mode={s.mode} /></span>}
                  meta={context && (s.mode === "interview" || s.mode === "mock_interview" ? <InterviewContext company={names.company} context={context} /> : context)}
                  fullTitle={title}
                  trailing={
                    <>
                      <time dateTime={s.started_at ?? undefined}>{timestamp}</time>
                      <span className="history-row-status"><span className="ui-num history-duration"><Icon name="clock" size={12} />{minutes(s)}</span>{status && <span>{status}</span>}</span>
                    </>
                  }
                />
              );
            })}
          </List>
        )}
      </ListState>
      {error && sessions && sessions.length > 0 && (
        <p className="ui-field-error" role="alert">
          {error}
        </p>
      )}
      {(next || cursor) && (
        <div className="history-more">
          <Button onClick={more} loading={loadingMore} disabled={refreshing}>
            {view.order === "oldest" && !legacy ? "Load newer sessions" : "Load older sessions"}
          </Button>
        </div>
      )}
      </>}
    </div>
  );
}
