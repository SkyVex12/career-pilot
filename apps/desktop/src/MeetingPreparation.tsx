import { useCallback, useEffect, useId, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { POLL_READ, request as api } from "./api";
import { Badge, Banner, Card, Checkbox, ConfirmDialog, Field, HelpTip, IconButton, PageHeader, Select, SkeletonList, Spinner, Textarea } from "./ui";
import { useDataActivity, usePolling } from "./usePolling";
import { Icon } from "./ui/Icon";
import { SyncedCalendar } from "./SyncedCalendar";
import type { InvitationAccess } from "./CalendarEventDetails";
import type { CalendarCallContext, CalendarEditTarget } from "./CalendarEventActions";
import { CalendarProviderIcon } from "./CalendarProviderIcon";
import { Menu } from "./ui/Controls";
import "./calendarConnectionMenu.css";

type Connection = { provider: "google" | "outlook"; connection_id?: string | null; account_label?: string | null; available: boolean; connected: boolean; status: string; calendars: { id: string; name: string }[]; selected_calendars: string[]; last_sync_at?: string | null; next_sync_at?: string | null; last_error?: string | null; authorization_pending?: boolean; outlook_read_consent_required?: boolean; event_details_granted?: boolean | null };
type AuthorizationWatch = { until: number; previousStatus: string; previousError: string | null; invitationDetails: boolean };
function earliestDeadline(watches: Map<string, AuthorizationWatch>) {
  return watches.size ? Math.min(...Array.from(watches.values(), watch => watch.until)) : 0;
}
const consentLifetime = 10 * 60_000;
const syncCooldown = 5 * 60_000;
const connectionsPath = "/calendars?all_accounts=true";

function accountKey(c: Connection) { return c.connection_id ?? c.provider; }
function providerName(provider: Connection["provider"]) { return provider === "google" ? "Google Calendar" : "Outlook Calendar"; }
function calendarPath(provider: string, action = "", connectionId?: string | null) {
  return `/calendars/${provider}${action}${connectionId ? `?connection_id=${encodeURIComponent(connectionId)}` : ""}`;
}

function nextSync(c: Connection, localDeadline = 0) {
  const remote = c.next_sync_at === undefined && c.last_sync_at
    ? Date.parse(c.last_sync_at) + syncCooldown : Date.parse(c.next_sync_at ?? "");
  return Math.max(localDeadline, remote || 0);
}

function SyncButton({ until, disabled, onSync }: { until: number; disabled: boolean; onSync: () => void }) {
  const [, update] = useState(0);
  useEffect(() => {
    const remaining = until - Date.now();
    if (remaining <= 0) return;
    const timer = window.setTimeout(() => update(value => value + 1), remaining);
    return () => window.clearTimeout(timer);
  }, [until]);
  const cooling = until > Date.now();
  const label = cooling
    ? `Sync available at ${new Date(until).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`
    : "Sync calendar";
  return <>
    <IconButton label={label} icon={<Icon name="refresh" size={17} />} disabled={disabled || cooling} onClick={onSync} />
    {cooling && <small className="ui-field-hint">{label}</small>}
  </>;
}
type Application = { application_id: string; company: string; job_title: string };
type SavedSession = { id: string; title: string; started_at: string };
type Preparation = {
  meeting: { account_id: string; calendar_id: string; instance_id: string; title: string; start: string; end: string; series_id?: string | null };
  candidates: Application[]; selected_application_id: string | null; requires_confirmation: boolean; overlaps: boolean;
  previous: { notes: string; unfinished_actions: string[] }[];
  linked_session_id?: string | null; unfinished_actions?: string[];
};
type PreparationResponse = { items: Preparation[]; connections: { connection_id: string; provider: string }[]; applications?: Application[]; saved_sessions?: SavedSession[] };

export function MeetingPreparation({ onChoose, onStart, onEdit, savedRevision = 0, standalone = false }: {
  onEdit?: (event: CalendarEditTarget) => void;
  savedRevision?: number;
  standalone?: boolean; onChoose?: (title: string, applicationId: string | null) => void;
  onStart?: (title: string, context: CalendarCallContext) => void;
}) {
  const active = useDataActivity();
  const panelId = useId();
  const [open, setOpen] = useState(standalone), [connections, setConnections] = useState<Connection[]>([]);
  const [preparation, setPreparation] = useState<PreparationResponse>({ items: [], connections: [] });
  const [error, setError] = useState<string | null>(null), [changing, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const busy = refreshing || changing;
  const [loading, setLoading] = useState(false), [loaded, setLoaded] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [disconnect, setDisconnect] = useState<Connection | null>(null);
  const [manageOpen, setManageOpen] = useState<boolean | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [watchUntil, setWatchUntil] = useState(0);
  const [invitationAccess, setInvitationAccess] = useState<Record<string, InvitationAccess>>({});
  const setAccess = useCallback((key: string, status: InvitationAccess["status"], message?: string) => {
    setInvitationAccess(previous => ({ ...previous, [key]: {
      status, message, revision: (previous[key]?.revision ?? 0) + Number(status === "granted"),
    } }));
  }, []);
  const waiting = useRef(new Map<string, AuthorizationWatch>());
  const currentConnections = useRef(connections);
  currentConnections.current = connections;
  const cooldowns = useRef(new Map<string, number>());
  const syncTasks = useRef(new Map<string, Promise<void>>());
  const refreshFlight = useRef<number | null>(null), actionRunning = useRef(false);
  const pendingStatusRead = useRef(false);
  const polling = useRef(false);
  const revision = useRef(0), alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; revision.current++; }; }, []);
  const finishAuthorization = useCallback((items: Connection[]) => {
    let finished = false, regularConnection = false, connected = false;
    for (const c of items) {
      const key = accountKey(c), watch = waiting.current.get(key);
      if (!watch || c.authorization_pending === true) continue;
      if (watch.invitationDetails) {
        // An active basic connection stays healthy even after declined consent.
        if (c.authorization_pending !== false) continue;
        waiting.current.delete(key);
        finished = true;
        if (c.event_details_granted === true) setAccess(key, "granted");
        else setAccess(key, "failed", "Microsoft didn’t grant invitation details. Try again with the same Outlook account.");
        continue;
      }
      const success = c.connected && (c.status === "active" || c.status === "connected") && !c.last_error;
      // Older servers expose the outcome but may retain the previous error during a retry.
      const changedFailure = (c.last_error || c.status === "error" || c.status === "reauth_required")
        && (c.status !== watch.previousStatus || (c.last_error ?? null) !== watch.previousError);
      if (c.authorization_pending === false || success || changedFailure) {
        waiting.current.delete(key); finished = true; regularConnection = true;
        if (success) connected = true;
      }
    }
    if (connected) setRefreshKey(value => value + 1);
    if (finished) setWatchUntil(earliestDeadline(waiting.current));
    return { finished, regularConnection };
  }, [setAccess]);
  const syncAccount = useCallback((c: Connection) => {
    const key = accountKey(c);
    const existing = syncTasks.current.get(key);
    if (existing) return existing;
    const pending = api<{ next_sync_at?: string | null }>("POST", calendarPath(c.provider, "/sync", c.connection_id))
      .then(result => {
        cooldowns.current.set(key, Date.parse(result?.next_sync_at ?? "") || Date.now() + syncCooldown);
      }).catch((failure: unknown) => {
        if (!/\bHTTP 429\b/.test(String(failure))) throw failure;
        cooldowns.current.set(key, Date.now() + syncCooldown);
        if (!/cooldown|recently refreshed/i.test(String(failure))) throw failure;
      }).finally(() => { syncTasks.current.delete(key); });
    syncTasks.current.set(key, pending);
    return pending;
  }, []);
  const reload = useCallback(async (refresh = false, syncMode?: "use" | "manual") => {
    if (refreshFlight.current !== null) {
      if (!syncMode) pendingStatusRead.current = true;
      return false;
    }
    const ticket = ++revision.current;
    if (syncMode) { refreshFlight.current = ticket; setRefreshing(true); }
    const current = () => alive.current && ticket === revision.current;
    setLoading(true); setError(null);
    const read = async () => {
      const [calendars, meetings] = await Promise.all([
        api<{ items: Connection[] }>("GET", connectionsPath, undefined, { refresh }),
        api<PreparationResponse>("GET", "/meeting-preparation?all_accounts=true", undefined, { refresh }),
      ]);
      if (!current()) return null;
      finishAuthorization(calendars.items);
      setConnections(calendars.items); setPreparation(meetings); setLoaded(true);
      return calendars.items;
    };
    try {
      const items = await read();
      if (!items) return false;
      if (!syncMode) return true;
      const now = Date.now();
      const eligible = items.filter(c => c.available && c.connected && c.status !== "reauth_required"
        && c.authorization_pending !== true && !waiting.current.has(accountKey(c))
        && c.selected_calendars.length > 0 && nextSync(c, cooldowns.current.get(accountKey(c))) <= now
        && (syncMode === "manual" || !c.last_sync_at || Date.parse(c.last_sync_at) + syncCooldown <= now));
      const results = await Promise.allSettled(eligible.map(syncAccount));
      if (!current()) return false;
      if (syncMode === "manual" || eligible.length) setRefreshKey(value => value + 1);
      if (eligible.length) pendingStatusRead.current = true;
      // A context save can request fresh status while the provider sync or its final read is in flight.
      while (pendingStatusRead.current) {
        pendingStatusRead.current = false;
        if (!await read()) return false;
      }
      const failures = results.flatMap((result, index) => result.status === "rejected"
        ? [eligible[index].account_label || providerName(eligible[index].provider)] : []);
      if (failures.length) setNotice("Couldn’t sync " + failures.join(", ") + ". Showing the last saved events.");
      else if (syncMode === "manual" || eligible.length) {
        setNotice(previous => previous?.startsWith("Couldn\u2019t sync ") ? null : previous);
      }
      return true;
    } catch (e) { if (current()) setError(String(e)); return false; }
    finally {
      if (current()) setLoading(false);
      if (refreshFlight.current === ticket) {
        refreshFlight.current = null;
        if (alive.current) setRefreshing(false);
      }
    }
  }, [finishAuthorization, syncAccount]);
  useEffect(() => {
    if (!open || !active) { setRefreshing(false); return; }
    const hasOtherAccount = () => currentConnections.current.some(c =>
      c.available && c.connected && !waiting.current.has(accountKey(c)));
    const refreshOnUse = () => {
      if (!actionRunning.current && (!waiting.current.size || hasOtherAccount())) void reload(true, "use");
    };
    if (waiting.current.size && !hasOtherAccount()) void reload(true); else refreshOnUse();
    window.addEventListener("focus", refreshOnUse);
    return () => {
      window.removeEventListener("focus", refreshOnUse);
      revision.current++; refreshFlight.current = null; pendingStatusRead.current = false;
    };
  }, [open, active, reload]);
  useEffect(() => {
    if (!watchUntil) return;
    const expire = window.setTimeout(() => {
      for (const [key, watch] of waiting.current) {
        if (watch.until > Date.now()) continue;
        waiting.current.delete(key);
        if (watch.invitationDetails) setAccess(key, "failed", "The Microsoft sign-in window expired. Try again.");
      }
      setWatchUntil(earliestDeadline(waiting.current));
    }, Math.max(0, watchUntil - Date.now()));
    return () => window.clearTimeout(expire);
  }, [watchUntil, setAccess]);
  const checkAuthorization = useCallback(async () => {
    if (polling.current || refreshFlight.current !== null || actionRunning.current || !waiting.current.size || !open || !active || busy) return;
    polling.current = true;
    const ticket = revision.current;
    try {
      const result = await api<{ items: Connection[] }>("GET", connectionsPath, undefined, POLL_READ);
      if (alive.current && ticket === revision.current) {
        const outcome = finishAuthorization(result.items);
        if (outcome.finished) setConnections(result.items);
        if (outcome.regularConnection) void reload(true, "use");
      }
    } catch { return false; } // The next check backs off while offline.
    finally { polling.current = false; }
  }, [open, active, busy, finishAuthorization, reload]);
  const watching = watchUntil > 0 && open && active && !busy;
  usePolling(checkAuthorization, 3_000, watching, { timeoutMs: consentLifetime, key: String(watchUntil) });
  useEffect(() => {
    if (!watching) return;
    window.addEventListener("focus", checkAuthorization);
    return () => window.removeEventListener("focus", checkAuthorization);
  }, [watching, checkAuthorization]);
  const run = async (operation: () => Promise<void>, syncOnSave = false) => {
    if (actionRunning.current || refreshFlight.current !== null) return;
    actionRunning.current = true;
    revision.current++;
    setBusy(true); setError(null); setNotice(null);
    try { await operation(); if (alive.current) await reload(true, syncOnSave ? "use" : undefined); }
    catch (e) { if (alive.current) setError(String(e)); }
    finally { actionRunning.current = false; if (alive.current) setBusy(false); }
  };
  const connect = (c: Connection, kind: "connect" | "add" | "invitation" = "connect") => run(async () => {
    const add = kind === "add", invitationDetails = kind === "invitation";
    const key = accountKey(c);
    const query = new URLSearchParams();
    if (add) query.set("add_account", "true");
    else if (c.connection_id) query.set("connection_id", c.connection_id);
    if (c.provider === "outlook" && (add || invitationDetails || !c.connection_id || c.status === "disconnected")) {
      query.set("event_details", "true");
    }
    if (invitationDetails) setAccess(key, "waiting");
    try {
      const path = calendarPath(c.provider, "/connect") + (query.size ? "?" + query : "");
      const result = await api<{ authorization_url: string; connection_id?: string }>("POST", path);
      if (!alive.current) return;
      if (invitationDetails && result.connection_id !== key) throw Error("Outlook returned a different calendar connection.");
      await invoke("open_calendar_authorization", { url: result.authorization_url });
      if (!alive.current) return;
      if (standalone && !invitationDetails) setManageOpen(true);
      waiting.current.set(result.connection_id ?? key, {
        until: Date.now() + consentLifetime, previousStatus: add ? "disconnected" : c.status,
        previousError: add ? null : c.last_error ?? null, invitationDetails,
      });
      setWatchUntil(earliestDeadline(waiting.current));
    } catch (failure) {
      if (!invitationDetails) throw failure;
      if (alive.current) setAccess(key, "failed", "Couldn’t open Microsoft sign-in. Try again.");
    }
  });
  const allowDetails = (id: string) => {
    const account = currentConnections.current.find(c => c.connection_id === id && c.provider === "outlook");
    if (!account?.available || !account.connected) {
      setAccess(id, "failed", "Reconnect this Outlook account in Calendar connections.");
      return;
    }
    const pending = waiting.current.get(id);
    if (!pending) void connect(account, "invitation");
    else if (!pending.invitationDetails) setAccess(id, "failed", "Finish the current Outlook sign-in before requesting invitation details.");
  };
  const sync = (c: Connection) => run(async () => {
    await syncAccount(c);
    if (alive.current) setRefreshKey(value => value + 1);
  });
  const providers = Object.fromEntries(preparation.connections.map(c => [c.connection_id, c.provider]));
  const connected = connections.filter(c => c.connected && !["reauth_required", "error"].includes(c.status)).length;
  const meetingList = preparation.items.map(item => {
    const key = `${item.meeting.account_id}/${item.meeting.calendar_id}/${item.meeting.instance_id}`;
    const form = <Meeting key={key} item={item} provider={providers[item.meeting.account_id]}
      connectionId={item.meeting.account_id}
      applications={preparation.applications ?? item.candidates} sessions={preparation.saved_sessions ?? []}
      onSaved={reload} onChoose={onChoose} />;
    return standalone ? <details key={key} className="calendar-meeting-details">
      <summary>{item.meeting.title} <time dateTime={item.meeting.start}>{new Date(item.meeting.start).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</time></summary>
      {form}
    </details> : form;
  });
  const accountMenu = useRef<HTMLDivElement>(null);
  const fitAccountMenu = useCallback(() => {
    const anchor = accountMenu.current;
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();
    let top = 0, bottom = window.innerHeight;
    for (let parent = anchor.parentElement; parent; parent = parent.parentElement) {
      if (!/^(auto|scroll|hidden|clip)$/.test(getComputedStyle(parent).overflowY)) continue;
      const bounds = parent.getBoundingClientRect();
      top = Math.max(top, bounds.top); bottom = Math.min(bottom, bounds.bottom);
    }
    const above = rect.top - top, below = bottom - rect.bottom;
    anchor.dataset.placement = above > below ? "above" : "below";
    anchor.style.setProperty("--calendar-menu-space", `${Math.max(0, Math.max(above, below) - 8)}px`);
  }, []);
  useEffect(() => {
    if (!standalone || !loaded || !active) return;
    const fitOpenMenu = () => {
      if (accountMenu.current?.querySelector('[role="menu"]')) fitAccountMenu();
    };
    window.addEventListener("resize", fitOpenMenu);
    document.addEventListener("scroll", fitOpenMenu, true);
    return () => {
      window.removeEventListener("resize", fitOpenMenu);
      document.removeEventListener("scroll", fitOpenMenu, true);
    };
  }, [standalone, loaded, active, fitAccountMenu]);
  const managedAccounts = standalone
    ? connections.filter(c => c.connection_id || c.connected || c.last_error || c.status === "reauth_required")
    : connections;
  const providerItems = (["google", "outlook"] as const).map(provider => {
    const account = connections.find(c => c.provider === provider && c.available);
    const additional = connections.some(c => c.provider === provider && c.connected);
    return {
      label: <span className="calendar-provider-option"><CalendarProviderIcon provider={provider} />{providerName(provider)}</span>,
      disabled: !account || busy || loading,
      hint: account ? undefined : "Setup needed",
      onSelect: () => {
        if (!account) return;
        accountMenu.current?.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')?.focus();
        void connect(account, additional ? "add" : "connect");
      },
    };
  });
  const connectionControls = <>
    <div className="calendar-connections">{managedAccounts.map(c => {
      const key = accountKey(c);
      const waitingForBrowser = waiting.current.has(key);
      const needsReadConsent = c.provider === "outlook" && c.outlook_read_consent_required === true;
      const canConnect = c.available && (!c.connected || c.status === "reauth_required" || needsReadConsent);
      const connectLabel = needsReadConsent ? "Allow read-only access" : c.status === "reauth_required" ? "Reconnect calendar" : "Connect read-only calendar";
      const hintId = `${panelId}-calendar-help-${key}`;
      const signInHint = needsReadConsent
        ? "Microsoft will ask for permission to read your calendars. Approve access, then choose which calendars to sync."
        : c.last_error || "Sign in to give CoRuby read-only access, then choose your calendars.";
      const until = nextSync(c, cooldowns.current.get(key));
      return <Card className="calendar-connection" key={key} title={providerName(c.provider)}
        actions={<Badge tone={["reauth_required", "error"].includes(c.status) ? "warning" : c.connected ? "success" : "neutral"} icon={false}>
          {waitingForBrowser ? "Waiting for sign-in" : c.status === "reauth_required" ? "Reconnect needed" : c.status === "error" ? "Sync needs attention" : c.connected ? "Connected" : c.available ? "Not connected" : "Setup needed"}
        </Badge>}>
        {c.account_label && <p className="ui-field-hint">{c.account_label}</p>}
        {!c.available ? <p className="ui-field-hint">Your server hasn’t enabled this calendar yet. You can choose your call context manually.</p> : canConnect ? (
          <p id={hintId} className="ui-field-hint">{waitingForBrowser && !c.last_error && !needsReadConsent ? "Finish signing in in your browser." : signInHint}</p>
        ) : <div className="ui-stack-tight">
          <p className="ui-field-hint">{c.last_sync_at ? `Last synced ${new Date(c.last_sync_at).toLocaleString()}` : "Choose calendars to prepare upcoming meetings."}</p>
          {c.last_error && <Banner tone="warning" title="Calendar needs attention">{c.last_error}</Banner>}
          <div className="calendar-selection">{c.calendars.map(calendar => <Checkbox key={calendar.id} label={calendar.name}
            checked={c.selected_calendars.includes(calendar.id)} disabled={busy || loading}
            onChange={on => void run(async () => {
              await api("PATCH", calendarPath(c.provider, "/selection", c.connection_id), {
                calendar_ids: on ? [...c.selected_calendars, calendar.id] : c.selected_calendars.filter(id => id !== calendar.id),
              });
              if (alive.current) setRefreshKey(value => value + 1);
            }, true)} />)}
          </div>
        </div>}
        {(canConnect || c.connected || c.connection_id) && <div className="ui-row-inline calendar-connection-actions"
          role="group" aria-label={[providerName(c.provider), c.account_label].filter(Boolean).join(" · ")}>
          {canConnect && <IconButton label={connectLabel} variant="subtle" icon={<Icon name={needsReadConsent ? "shield" : "link"} size={17} />}
            aria-describedby={hintId} disabled={busy || loading} onClick={() => void connect(c)} />}
          {!standalone && c.available && c.connected && !canConnect && <SyncButton until={until} disabled={busy || loading} onSync={() => void sync(c)} />}
          {(c.connected || c.connection_id) && <IconButton label={c.connected ? "Disconnect" : "Cancel connection"}
            icon={<Icon name={c.connected ? "unlink" : "close"} size={17} />} disabled={busy || loading} onClick={() => setDisconnect(c)} />}
        </div>}
      </Card>;
    })}</div>

  </>;
  return <>{standalone && <PageHeader title="Calendar" />}<details className={`ui-disclosure meeting-preparation${standalone ? " calendar-page" : ""}`}
    open={open} onToggle={e => setOpen(e.currentTarget.open)}>
    <summary><Icon name="calendar" size={18} /><span>Meeting preparation</span><span className="ui-disclosure-meta">{connected ? `${connected} calendar${connected === 1 ? "" : "s"} connected` : "Optional calendar"}</span></summary>
    <div className="ui-disclosure-body ui-stack">
      {!standalone && <p className="ui-field-hint">Bring the next meeting and its notes into your call. Calendar access is read-only.</p>}
      {error && <Banner tone="danger" title="Calendar could not be loaded" action={<IconButton label="Retry loading calendar" icon={<Icon name="refresh" size={17} />}
        disabled={busy || loading} onClick={() => void run(async () => {})} />}>{error}</Banner>}
      {notice && <Banner tone="info">{notice}</Banner>}
      {standalone && <SyncedCalendar refreshKey={refreshKey + savedRevision} onEdit={onEdit} refreshing={busy || loading}
        invitationAccess={invitationAccess} onAllowDetails={allowDetails}
        onRefresh={() => void reload(true, "manual")} onStart={onStart} onContextSaved={() => void reload(true)} />}
      {loading && !loaded && <SkeletonList rows={2} label="Loading calendars" />}
      <div className={standalone ? "calendar-secondary" : "calendar-layout"}>
        {(!standalone || meetingList.length > 0) && <section className="calendar-upcoming" aria-label="Upcoming meetings">
          <h2 className="ui-section-title">{standalone ? "Meeting preparation" : "Upcoming meetings"}</h2>
          {meetingList}
          {loaded && !error && !loading && !meetingList.length && <p className="calendar-empty">{connected ? "No meetings in the next 30 minutes in your selected calendars." : "Calendar is optional. You can start a call whenever you’re ready."}</p>}
        </section>}
        {standalone ? loaded && <div className="calendar-manage-row"><details className="ui-disclosure calendar-manage" open={manageOpen ?? !connections.some(c => c.connected)}
          onToggle={e => { e.stopPropagation(); setManageOpen(e.currentTarget.open); }}>
          <summary><Icon name="calendar" size={16} /><span>Calendar connections</span></summary>
          <div className="ui-disclosure-body ui-stack">
            <p className="ui-field-hint">{managedAccounts.length ? "Sync reads events from yesterday through the next 14 days." : "Use the add button to connect your calendar."}</p>
            {connectionControls}
          </div>
        </details>
          <div ref={accountMenu} className="calendar-manage-add"
            onClickCapture={fitAccountMenu} onFocusCapture={fitAccountMenu} onKeyDownCapture={fitAccountMenu}
            onKeyDown={event => {
            if (event.key === "Escape" && event.target instanceof HTMLButtonElement && event.target.getAttribute("aria-expanded") === "true") {
              event.preventDefault();
              event.target.click();
            }
          }}>
            <Menu label="Add calendar account" trigger={<Icon name="plus" size={18} />} items={providerItems} />
          </div>
        </div> : <aside className="calendar-integrations" aria-label="Calendar connections">
          <div className="calendar-section-heading"><h2 className="ui-section-title">Calendar connections</h2><HelpTip label="Calendar access">Calendar access is read-only. Choose the calendars to use for meeting preparation.</HelpTip></div>
          {loaded && connectionControls}
        </aside>}
      </div>
      <ConfirmDialog open={disconnect !== null} onOpenChange={next => { if (!next) setDisconnect(null); }}
        title={disconnect?.connected === false ? "Cancel calendar sign-in?" : "Disconnect calendar?"}
        confirmLabel={disconnect?.connected === false ? "Cancel connection" : "Disconnect"} onConfirm={async () => {
        if (!disconnect) return;
        const c = disconnect, key = accountKey(c);
        const result = await api<{ provider_consent_removal_required: boolean }>("DELETE", calendarPath(c.provider, "", c.connection_id));
        if (alive.current) {
          waiting.current.delete(key);
          setWatchUntil(earliestDeadline(waiting.current));
          cooldowns.current.delete(key);
          setConnections(current => current.some(other => other.provider === c.provider && accountKey(other) !== key)
            ? current.filter(other => accountKey(other) !== key)
            : current.map(other => accountKey(other) !== key ? other : {
              provider: c.provider, available: c.available, connected: false, status: "disconnected", calendars: [], selected_calendars: [],
            }));
          setPreparation(current => {
            const removed = new Set(current.connections.filter(other => c.connection_id ? other.connection_id === c.connection_id : other.provider === c.provider).map(other => other.connection_id));
            return { ...current, connections: current.connections.filter(other => !removed.has(other.connection_id)), items: current.items.filter(item => !removed.has(item.meeting.account_id)) };
          });
          setRefreshKey(value => value + 1);
          if (c.connected && result.provider_consent_removal_required) setNotice("Calendar disconnected. To remove its authorization too, remove CoRuby in your calendar account’s connected apps.");
          await reload(true);
        }
      }}>{disconnect?.connected === false ? "This sign-in attempt will be cancelled." : "Cached calendar events will be removed. Your saved calls and notes will stay."}</ConfirmDialog>
    </div>
  </details></>;
}

function Meeting({ item, provider, connectionId, applications, sessions, onSaved, onChoose }: {
  item: Preparation; provider?: string; connectionId?: string; applications: Application[]; sessions: SavedSession[]; onSaved: () => Promise<boolean>;
  onChoose?: (title: string, applicationId: string | null) => void;
}) {
  const effectiveActions = (item.unfinished_actions ?? item.previous.flatMap(p => p.unfinished_actions)).join("\n");
  const [application, setApplication] = useState(item.selected_application_id ?? ""), [session, setSession] = useState(item.linked_session_id ?? "");
  const [actions, setActions] = useState(effectiveActions), [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false), [error, setError] = useState<string | null>(null), [saved, setSaved] = useState(false);
  useEffect(() => {
    if (!dirty) { setApplication(item.selected_application_id ?? ""); setSession(item.linked_session_id ?? ""); setActions(effectiveActions); }
  }, [item.selected_application_id, item.linked_session_id, effectiveActions, dirty]);
  const changed = () => { setDirty(true); setSaved(false); };
  const save = async () => {
    if (!provider || saving) return;
    setSaving(true); setError(null); setSaved(false);
    try {
      await api("PUT", calendarPath(provider, "/context", connectionId), {
        calendar_id: item.meeting.calendar_id, instance_id: item.meeting.instance_id,
        application_id: application || null, session_id: session || null,
        unfinished_actions: [...new Set(actions.split("\n").map(value => value.trim()).filter(Boolean))],
      });
      const refreshed = await onSaved();
      // A successful save is still authoritative if the subsequent read fails. Keep the
      // edited values until fresh props arrive instead of restoring the previous snapshot.
      if (refreshed) setDirty(false);
      setSaved(true);
    } catch (e) { setError(String(e)); }
    finally { setSaving(false); }
  };
  return <Card title={item.meeting.title}><div className="ui-stack">
    <p>{new Date(item.meeting.start).toLocaleString()} – {new Date(item.meeting.end).toLocaleTimeString()}</p>
    {item.overlaps && <p className="ui-field-hint">Overlapping meetings. Confirm the one you want.</p>}
    {item.requires_confirmation && <p className="ui-field-hint">Suggested: {item.candidates.map(c => `${c.company} · ${c.job_title}`).join("; ")}. Confirm or choose another application.</p>}
    <div className="feature-form-grid">
      <Field label="Application"><Select aria-label="Meeting application" value={application} disabled={saving} onChange={e => { changed(); setApplication(e.target.value); }}>
        <option value="">No application</option>{applications.map(c => <option key={c.application_id} value={c.application_id}>{c.company} · {c.job_title}</option>)}
      </Select></Field>
      <Field label="Related saved call" hint="Link a saved call to reuse its notes for this recurring meeting." hintMode="tooltip"><Select aria-label="Related saved call" value={session} disabled={saving} onChange={e => { changed(); setSession(e.target.value); }}>
        <option value="">No saved call linked</option>{sessions.map(s => <option key={s.id} value={s.id}>{s.title} · {new Date(s.started_at).toLocaleDateString()}</option>)}
      </Select></Field>
    </div>
    {item.previous.some(p => p.notes) && <details><summary>Notes from linked calls</summary>{item.previous.filter(p => p.notes).map((p, i) => <p key={i}>{p.notes}</p>)}</details>}
    <Field label="Unfinished actions" hint="One action per line. Remove completed actions and save; this replaces the open-action list for future meetings in this series." hintMode="tooltip"><Textarea aria-label="Unfinished actions" value={actions} onChange={e => { changed(); setActions(e.target.value); }} maxLength={8000} disabled={saving} /></Field>
    <div className="ui-row-inline">
      {provider && <IconButton label="Save meeting context" variant="subtle"
        icon={saving ? <Spinner size="sm" label={null} /> : <Icon name="save" size={17} />}
        aria-busy={saving || undefined} disabled={saving} onClick={() => void save()} />}
      {onChoose && <IconButton label="Use for call setup" icon={<Icon name="arrow" size={17} />}
        disabled={saving} onClick={() => onChoose(item.meeting.title, application || null)} />}
      {saved && <span role="status">Meeting context saved.</span>}
    </div>
    {error && <Banner tone="danger">{error}</Banner>}
  </div></Card>;
}
