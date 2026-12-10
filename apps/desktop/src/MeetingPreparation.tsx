import { useCallback, useEffect, useId, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { POLL_READ, request as api, type WorkspaceRequestScope } from "./api";
import { Banner, Button, Card, Checkbox, ConfirmDialog, Dialog, Field, IconButton, PageHeader, Select, SkeletonList, Spinner, Textarea } from "./ui";
import { useDataActivity, usePolling } from "./usePolling";
import { Icon } from "./ui/Icon";
import { SyncedCalendar } from "./SyncedCalendar";
import { useCalendarSourceColors } from "./CalendarSourceColors";
import { notifyCalendarChanged, type CalendarSlot } from "./calendarEvents";
import type { AccessResult, EventAccess, EventPermission } from "./CalendarEventMaterials";
import type { CalendarCallContext, CalendarEditTarget } from "./CalendarEventActions";
import { CalendarConnectionCards, accountKey, providerName, type CalendarConnection as Connection } from "./CalendarConnectionCards";

type AuthorizationKind = "connect" | "add" | "shared" | EventPermission;
function isEventPermission(kind: AuthorizationKind | "resumed"): kind is EventPermission {
  return kind === "invitation" || kind === "event_files";
}
const permissionNames: Record<EventPermission, string> = {
  invitation: "invitation details", event_files: "access to invitation files",
};
type SelectionFeedback = { message: string; needsConsent: boolean };
type SelectionResult = { selection_synced?: boolean; sync_warning?: string; outlook_shared_consent_required?: boolean };
type AuthorizationWatch = {
  until: number; previousStatus: string; previousError: string | null; kind: AuthorizationKind | "resumed";
  attemptId?: string; retrySharedIfGranted?: boolean;
};
function earliestDeadline(watches: Map<string, AuthorizationWatch>) {
  return watches.size ? Math.min(...Array.from(watches.values(), watch => watch.until)) : 0;
}
const consentLifetime = 10 * 60_000;
const syncCooldown = 5 * 60_000;
type SyncMode = "use" | "manual";
type SyncOutcome = "in-progress" | void;
const syncInProgress = "A calendar sync is already running. Showing the last saved events.";
const connectionsPath = "/calendars?all_accounts=true";

function calendarPath(provider: string, action = "", connectionId?: string | null, params?: Record<string, string>) {
  const query = new URLSearchParams(connectionId ? { connection_id: connectionId, ...params } : params);
  return `/calendars/${provider}${action}${query.size ? `?${query}` : ""}`;
}

function nextAutomaticSync(c: Connection, localDeadline = 0) {
  const lastSync = Date.parse(c.last_sync_at ?? "");
  return Math.max(localDeadline, Date.parse(c.next_sync_at ?? "") || 0, (lastSync + syncCooldown) || 0);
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

export function MeetingPreparation({ onChoose, onStart, onEdit, onCreate, workspaceScope, colorOwner, savedRevision = 0, standalone = false, reminderError = false }: {
  workspaceScope?: WorkspaceRequestScope;
  colorOwner?: string;
  onCreate?: (slot: CalendarSlot) => void;
  reminderError?: boolean;
  onEdit?: (event: CalendarEditTarget) => void;
  savedRevision?: number;
  standalone?: boolean; onChoose?: (title: string, applicationId: string | null) => void;
  onStart?: (title: string, context: CalendarCallContext) => void;
}) {
  const active = useDataActivity();
  const panelId = useId();
  const [open, setOpen] = useState(standalone), [connections, setConnections] = useState<Connection[]>([]);
  const calendarColors = useCalendarSourceColors(colorOwner, connections);
  const [notesOpen, setNotesOpen] = useState(false);
  const [preparation, setPreparation] = useState<PreparationResponse>({ items: [], connections: [] });
  const [error, setError] = useState<string | null>(null), [changing, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const busy = refreshing || changing;
  const [loading, setLoading] = useState(false), [loaded, setLoaded] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [accountSyncNotice, setAccountSyncNotice] = useState<{ key: string; message: string } | null>(null);
  const [disconnect, setDisconnect] = useState<Connection | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [watchUntil, setWatchUntil] = useState(0);
  const [invitationAccess, setInvitationAccess] = useState<Record<string, EventAccess>>({});
  const [selectionFeedback, setSelectionFeedback] = useState<Record<string, SelectionFeedback | undefined>>({});
  const setSelectionIssue = useCallback((key: string, message?: string, needsConsent = false) => {
    setSelectionFeedback(previous => ({ ...previous, [key]: message ? { message, needsConsent } : undefined }));
  }, []);
  const setAccess = useCallback((key: string, kind: EventPermission, status: AccessResult["status"], message?: string) => {
    setInvitationAccess(previous => ({ ...previous, [key]: { ...previous[key], [kind]: {
      status, message, revision: (previous[key]?.[kind]?.revision ?? 0) + Number(status === "granted"),
    } } }));
  }, []);
  const waiting = useRef(new Map<string, AuthorizationWatch>());
  const dismissedAttempts = useRef(new Map<string, string>());
  const currentConnections = useRef(connections);
  currentConnections.current = connections;
  const cooldowns = useRef(new Map<string, number>());
  const syncTasks = useRef(new Map<string, Promise<SyncOutcome>>());
  const refreshFlight = useRef<number | null>(null), actionRunning = useRef(false);
  const pendingStatusRead = useRef(false);
  const polling = useRef(false);
  const revision = useRef(0), alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; revision.current++; }; }, []);
  const saveSelection = useCallback(async (c: Connection, selected?: string[]) => {
    const result = selected === undefined
      ? await api<SelectionResult>("POST", calendarPath(c.provider, "/selection/retry", c.connection_id))
      : await api<SelectionResult>("PATCH", calendarPath(c.provider, "/selection", c.connection_id), { calendar_ids: selected });
    notifyCalendarChanged();
    if (alive.current) {
      const needsConsent = result?.outlook_shared_consent_required === true;
      setSelectionIssue(accountKey(c), result?.sync_warning || (needsConsent ? "Microsoft needs permission to read this shared calendar." : undefined), needsConsent);
      setRefreshKey(value => value + 1);
    }
    // Older servers save selections separately from importing their events.
    return result?.selection_synced === true ? undefined : "use" as const;
  }, [setSelectionIssue]);
  const finishAuthorization = useCallback(async (items: Connection[]) => {
    let finished = false, regularConnection = false, connected = false;
    const sharedReady: Connection[] = [];
    for (const c of items) {
      const key = accountKey(c), watch = waiting.current.get(key);
      if (c.authorization_pending === true) {
        const id = c.authorization_attempt_id, expires = Date.parse(c.authorization_expires_at ?? "");
        if (id && expires > Date.now() && dismissedAttempts.current.get(key) !== id && (!watch || watch.attemptId !== id)) {
          const until = Math.min(expires, Date.now() + consentLifetime);
          if (watch && !watch.attemptId) {
            waiting.current.set(key, { ...watch, attemptId: id, until: Math.min(watch.until, until) });
            continue;
          }
          if (watch && isEventPermission(watch.kind)) setAccess(key, watch.kind, "failed", "Another sign-in replaced this request.");
          waiting.current.set(key, {
            kind: "resumed", attemptId: id, until,
            previousStatus: c.status, previousError: c.last_error ?? null,
            retrySharedIfGranted: c.outlook_shared_consent_required === true,
          });
        }
        continue;
      }
      if (!watch) continue;
      if (watch.kind === "shared") {
        if (c.authorization_pending !== false) continue;
        waiting.current.delete(key);
        finished = true;
        if (c.shared_calendars_granted === true) sharedReady.push(c);
        else setSelectionIssue(key, "Microsoft didn’t grant shared-calendar access. Choose the same Outlook account and approve the request.", true);
        continue;
      }
      if (isEventPermission(watch.kind)) {
        // An active basic connection stays healthy even after declined consent.
        if (c.authorization_pending !== false) continue;
        waiting.current.delete(key);
        finished = true;
        const grant = watch.kind === "invitation" ? c.event_details_granted : c.event_files_granted;
        if (grant === true) setAccess(key, watch.kind, "granted");
        else {
          const provider = c.provider === "outlook" ? "Microsoft" : "Google";
          setAccess(key, watch.kind, "failed", `${provider} didn’t grant ${permissionNames[watch.kind]}. Try again with the same ${c.provider === "outlook" ? "Outlook" : "Google"} account.`);
        }
        continue;
      }
      const success = c.connected && (c.status === "active" || c.status === "connected") && !c.last_error;
      // Older servers expose the outcome but may retain the previous error during a retry.
      const changedFailure = (c.last_error || c.status === "error" || c.status === "reauth_required")
        && (c.status !== watch.previousStatus || (c.last_error ?? null) !== watch.previousError);
      if (c.authorization_pending === false || success || changedFailure) {
        waiting.current.delete(key); finished = true; regularConnection = true;
        if (success) connected = true;
        if (watch.retrySharedIfGranted && c.shared_calendars_granted) sharedReady.push(c);
      }
    }
    if (connected) { setRefreshKey(value => value + 1); notifyCalendarChanged(); }
    setWatchUntil(earliestDeadline(waiting.current));
    await Promise.all(sharedReady.map(async c => {
      try { await saveSelection(c); }
      catch { if (alive.current) setSelectionIssue(accountKey(c), "Access granted. Retry loading the selected calendars."); }
    }));
    return { finished, regularConnection, sharedRefreshed: sharedReady.length > 0 };
  }, [saveSelection, setAccess, setSelectionIssue]);
  const syncAccount = useCallback((c: Connection, mode: SyncMode) => {
    const key = accountKey(c);
    const existing = syncTasks.current.get(key);
    if (existing) return existing;
    const path = calendarPath(c.provider, "/sync", c.connection_id, mode === "manual" ? { manual: "true" } : undefined);
    const pending = api<SelectionResult & { next_sync_at?: string | null; sync_in_progress?: boolean }>("POST", path)
      .then(result => {
        if (result?.sync_in_progress) return "in-progress" as const;
        if (alive.current) setAccountSyncNotice(previous => previous?.key === key ? null : previous);
        notifyCalendarChanged();
        cooldowns.current.set(key, Date.parse(result?.next_sync_at ?? "") || Date.now() + syncCooldown);
        if (alive.current && result?.selection_synced) setSelectionIssue(key, result.sync_warning, result.outlook_shared_consent_required);
      }).catch((failure: unknown) => {
        if (!/\bHTTP 429\b/.test(String(failure))) throw failure;
        cooldowns.current.set(key, Date.now() + syncCooldown);
        if (mode === "manual" || !/Calendar sync is on cooldown|Calendar was recently refreshed/i.test(String(failure))) throw failure;
      }).finally(() => { syncTasks.current.delete(key); });
    syncTasks.current.set(key, pending);
    return pending;
  }, [setSelectionIssue]);
  const reload = useCallback(async (refresh = false, syncMode?: SyncMode) => {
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
        standalone ? null : api<PreparationResponse>("GET", "/meeting-preparation?all_accounts=true", undefined, { refresh }),
      ]);
      if (!current()) return null;
      const { sharedRefreshed } = await finishAuthorization(calendars.items);
      const latestMeetings = meetings && sharedRefreshed
        ? await api<PreparationResponse>("GET", "/meeting-preparation?all_accounts=true", undefined, { refresh: true })
        : meetings;
      if (!current()) return null;
      setConnections(calendars.items);
      if (latestMeetings) setPreparation(latestMeetings);
      setLoaded(true);
      return calendars.items;
    };
    try {
      const items = await read();
      if (!items) return false;
      if (!syncMode) return true;
      const now = Date.now();
      const eligible = items.filter(c => c.available && c.connected && c.status !== "reauth_required"
        && !waiting.current.has(accountKey(c))
        && c.selected_calendars.length > 0
        && (syncMode === "manual" || nextAutomaticSync(c, cooldowns.current.get(accountKey(c))) <= now));
      const results = await Promise.allSettled(eligible.map(c => syncAccount(c, syncMode)));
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
      else if (syncMode === "manual" && results.some(result => result.status === "fulfilled" && result.value === "in-progress")) {
        setNotice(syncInProgress);
      } else if (syncMode === "manual" || eligible.length) {
        setNotice(previous => previous === syncInProgress || previous?.startsWith("Couldn\u2019t sync ") ? null : previous);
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
  }, [finishAuthorization, standalone, syncAccount]);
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
        if (watch.attemptId) dismissedAttempts.current.set(key, watch.attemptId);
        if (watch.kind === "shared") setSelectionIssue(key, "The Microsoft sign-in window expired. Try again.", true);
        if (isEventPermission(watch.kind)) setAccess(key, watch.kind, "failed", "The sign-in window expired. Try again.");
      }
      setWatchUntil(earliestDeadline(waiting.current));
    }, Math.max(0, watchUntil - Date.now()));
    return () => window.clearTimeout(expire);
  }, [watchUntil, setAccess, setSelectionIssue]);
  const checkAuthorization = useCallback(async () => {
    if (polling.current || refreshFlight.current !== null || actionRunning.current || !waiting.current.size || !open || !active || busy) return;
    polling.current = true;
    const ticket = revision.current;
    try {
      const result = await api<{ items: Connection[] }>("GET", connectionsPath, undefined, POLL_READ);
      if (alive.current && ticket === revision.current) {
        const outcome = await finishAuthorization(result.items);
        if (!alive.current || ticket !== revision.current) return;
        if (outcome.finished) setConnections(result.items);
        if (outcome.regularConnection) void reload(true, "use");
        else if (outcome.sharedRefreshed) void reload(true);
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
  const run = async (operation: () => Promise<void | "use">) => {
    if (actionRunning.current || refreshFlight.current !== null) return;
    actionRunning.current = true;
    revision.current++;
    setBusy(true); setError(null); setNotice(null);
    try { const mode = await operation(); if (alive.current) await reload(true, mode || undefined); }
    catch (e) { if (alive.current) setError(String(e)); }
    finally { actionRunning.current = false; if (alive.current) setBusy(false); }
  };
  const stopWatching = (key: string, watch: AuthorizationWatch) => {
    if (watch.attemptId) dismissedAttempts.current.set(key, watch.attemptId);
    waiting.current.delete(key);
    setWatchUntil(earliestDeadline(waiting.current));
  };
  const cancelAuthorization = (c: Connection) => run(async () => {
    const key = accountKey(c), watch = waiting.current.get(key);
    if (!watch) return;
    let cancelled = true;
    if (watch.attemptId && c.connection_id) {
      const result = await api<{ cancelled: boolean }>("POST", calendarPath(c.provider, "/authorization/cancel", c.connection_id),
        { authorization_attempt_id: watch.attemptId });
      cancelled = result.cancelled;
    }
    if (!alive.current || waiting.current.get(key) !== watch) return;
    // A callback or newer attempt may already have won. Let the status read resolve it.
    if (!cancelled) return;
    stopWatching(key, watch);
    if (watch.kind === "shared") setSelectionIssue(key, "Shared calendar access is still needed for your selection.", true);
    if (isEventPermission(watch.kind)) setAccess(key, watch.kind, "failed", "Sign-in cancelled. Try again when you’re ready.");
  });
  const connect = (c: Connection, kind: AuthorizationKind = "connect") => run(async () => {
    const add = kind === "add", eventPermission = isEventPermission(kind);
    const key = accountKey(c);
    const query = new URLSearchParams();
    if (add) query.set("add_account", "true");
    else if (c.connection_id) query.set("connection_id", c.connection_id);
    if (c.provider === "outlook" && (add || kind === "invitation" || !c.connection_id || c.status === "disconnected")) {
      query.set("event_details", "true");
    }
    if (kind === "shared") query.set("shared_calendars", "true");
    if (kind === "event_files") query.set("event_files", "true");
    if (eventPermission) setAccess(key, kind, "waiting");
    let watchKey: string | undefined;
    try {
      const path = calendarPath(c.provider, "/connect") + (query.size ? "?" + query : "");
      const result = await api<{ authorization_url: string; connection_id?: string; authorization_attempt_id?: string; authorization_expires_at?: string }>("POST", path);
      if (!alive.current) return;
      if ((eventPermission || kind === "shared") && result.connection_id !== key) throw Error("A different calendar connection was returned.");
      watchKey = result.connection_id ?? key;
      waiting.current.set(watchKey, {
        until: Math.min(Date.parse(result.authorization_expires_at ?? "") || Infinity, Date.now() + consentLifetime),
        attemptId: result.authorization_attempt_id, previousStatus: add ? "disconnected" : c.status,
        previousError: add ? null : c.last_error ?? null, kind,
      });
      setWatchUntil(earliestDeadline(waiting.current));
      await invoke("open_calendar_authorization", { url: result.authorization_url });
    } catch (failure) {
      const watch = watchKey && waiting.current.get(watchKey);
      if (watchKey && watch && alive.current) {
        stopWatching(watchKey, watch);
        if (watch.attemptId) await api("POST", calendarPath(c.provider, "/authorization/cancel", watchKey),
          { authorization_attempt_id: watch.attemptId }).catch(() => {});
      }
      if (kind === "shared") {
        if (alive.current) setSelectionIssue(key, "Couldn’t open Microsoft sign-in. Try again.", true);
        return;
      }
      if (!eventPermission) throw failure;
      if (alive.current) setAccess(key, kind, "failed", `Couldn’t open ${c.provider === "outlook" ? "Microsoft" : "Google"} sign-in. Try again.`);
    }
  });
  const allowDetails = (id: string, permission: EventPermission = "invitation") => {
    const account = currentConnections.current.find(c => c.connection_id === id);
    if (!account?.available || !account.connected) {
      setAccess(id, permission, "failed", "Reconnect this account in Calendars.");
      return;
    }
    const pending = waiting.current.get(id);
    if (!pending) void connect(account, permission);
    else if (pending.kind !== permission) setAccess(id, permission, "failed", "Finish the current sign-in before requesting another permission.");
  };
  const sync = (c: Connection) => run(async () => {
    try {
      const outcome = await syncAccount(c, "manual");
      if (!alive.current) return;
      if (outcome === "in-progress") setAccountSyncNotice({ key: accountKey(c), message: syncInProgress });
      setRefreshKey(value => value + 1);
    } catch (failure) {
      if (alive.current) setAccountSyncNotice({ key: accountKey(c), message: String(failure) });
    }
  });
  const providers = Object.fromEntries(preparation.connections.map(c => [c.connection_id, c.provider]));
  const connected = connections.filter(c => c.connected && !["reauth_required", "error"].includes(c.status)).length;
  const meetingList = preparation.items.map(item => {
    const key = `${item.meeting.account_id}/${item.meeting.calendar_id}/${item.meeting.instance_id}`;
    return <Meeting key={key} item={item} provider={providers[item.meeting.account_id]}
      connectionId={item.meeting.account_id}
      applications={preparation.applications ?? item.candidates} sessions={preparation.saved_sessions ?? []}
      onSaved={reload} onChoose={onChoose} />;
  });
  const isWaiting = (c: Connection) => waiting.current.has(accountKey(c));
  const connectionControls = (c: Connection) => {
    const key = accountKey(c);
    const watch = waiting.current.get(key), waitingForBrowser = Boolean(watch);
    const needsReadConsent = c.provider === "outlook" && c.outlook_read_consent_required === true;
    const canConnect = c.available && (!c.connected || c.status === "reauth_required" || needsReadConsent);
    const connectLabel = needsReadConsent ? "Allow read-only access" : c.status === "reauth_required" ? "Reconnect calendar" : "Connect read-only calendar";
    const hintId = `${panelId}-calendar-help-${key}`;
    const signInHint = needsReadConsent
      ? "Microsoft will ask for permission to read your calendars. Approve access, then choose which calendars to sync."
      : c.last_error || "Sign in to give CoRuby read-only access, then choose your calendars.";
    const issue = selectionFeedback[key];
    const feedback = issue?.needsConsent && (!c.selected_calendars.length || c.shared_calendars_granted || c.outlook_shared_consent_required === false) ? undefined : issue;
    const canAllowShared = c.provider === "outlook" && c.connected && c.available && c.selected_calendars.length > 0
      && c.shared_calendars_granted !== true && (c.outlook_shared_consent_required ?? feedback?.needsConsent) === true;
    return <>
      {!c.available ? <p className="ui-field-hint">Your server hasn’t enabled this calendar yet. You can choose your session context manually.</p> : canConnect ? (
        <p id={hintId} className="ui-field-hint">{waitingForBrowser && !c.last_error && !needsReadConsent ? "Finish signing in in your browser." : signInHint}</p>
      ) : <div className="ui-stack-tight">
        <p className="ui-field-hint">{c.last_sync_at ? `Last synced ${new Date(c.last_sync_at).toLocaleString()}` : "Choose calendars to prepare upcoming meetings."}</p>
        {c.last_error && !canAllowShared && c.last_error !== feedback?.message && <Banner tone="warning" title="Calendar needs attention">{c.last_error}</Banner>}
        <div className="calendar-selection">{c.calendars.map(calendar => <Checkbox key={calendar.id}
          label={<span className="rd-connection-calendar"><i className="rd-calendar-swatch" aria-hidden="true"
            style={{backgroundColor:calendarColors.colorFor({provider:c.provider, connection_id:key, calendar_id:calendar.id})}}/>
            {calendar.unavailable ? calendar.name + " (unavailable)" : calendar.name}</span>}
          checked={c.selected_calendars.includes(calendar.id)} disabled={busy || loading || (calendar.unavailable && !c.selected_calendars.includes(calendar.id))}
          onChange={on => void run(() => saveSelection(c, on
            ? [...c.selected_calendars, calendar.id]
            : c.selected_calendars.filter(id => id !== calendar.id)))} />)}
        </div>
      </div>}
      {accountSyncNotice?.key === key && <p className="ui-field-hint" role="status">{accountSyncNotice.message}</p>}
      {(feedback || canAllowShared) && <div className="calendar-shared-access">
        <p className="ui-field-hint" id={hintId + "-shared"} role="status">
          {feedback?.message || "Microsoft needs permission to sync your selected shared calendars."}
        </p>
        {canAllowShared && !waitingForBrowser && <Button size="sm" icon={<Icon name="shield" size={16} />}
          aria-describedby={hintId + "-shared"} disabled={busy || loading}
          onClick={() => void connect(c, "shared")}>Allow access</Button>}
        {feedback && !feedback.needsConsent && <IconButton label="Retry loading selected calendars" icon={<Icon name="refresh" size={17} />}
          disabled={busy || loading || Boolean(waitingForBrowser)} onClick={() => void run(() => saveSelection(c))} />}
      </div>}
      {(canConnect || c.connected || c.connection_id) && <div className="ui-row-inline calendar-connection-actions"
        role="group" aria-label={[providerName(c.provider), c.account_label].filter(Boolean).join(" · ")}>
        {watch && <Button size="sm" disabled={busy || loading} onClick={() => void cancelAuthorization(c)}
          icon={<Icon name="close" size={16} />}>{watch.attemptId ? "Cancel sign-in" : "Stop waiting"}</Button>}
        {canConnect && !waitingForBrowser && <IconButton label={connectLabel} variant="subtle" icon={<Icon name={needsReadConsent ? "shield" : "link"} size={17} />}
          aria-describedby={hintId} disabled={busy || loading} onClick={() => void connect(c)} />}
        {c.available && c.connected && !canConnect && !waitingForBrowser && <IconButton label="Sync calendar"
          icon={<Icon name="refresh" size={17} />} disabled={busy || loading} onClick={() => void sync(c)} />}
        {(c.connected || c.connection_id) && !waitingForBrowser && <IconButton label={c.connected ? "Disconnect" : "Cancel connection"}
          icon={<Icon name={c.connected ? "unlink" : "close"} size={17} />} disabled={busy || loading} onClick={() => setDisconnect(c)} />}
      </div>}
    </>;
  };
  const accountCards = loaded && <CalendarConnectionCards connections={connections} compact={standalone} active={active && open} busy={busy || loading}
    confirming={disconnect !== null} isWaiting={isWaiting} hasSyncIssue={c => selectionFeedback[accountKey(c)]?.needsConsent === false}
    onAdd={(c, additional) => void connect(c, additional ? "add" : "connect")} controls={connectionControls} />;
  const content = <>{standalone && <PageHeader title="Calendar" hideTitle />}
    {reminderError && <Banner tone="warning" action={<IconButton label="Retry scheduling reminders" icon={<Icon name="refresh" size={17} />}
      onClick={() => notifyCalendarChanged()} />}>CoRuby couldn’t update your calendar reminders. Check your connection and Windows notification settings.</Banner>}
    <details className={`ui-disclosure meeting-preparation${standalone ? " calendar-page" : ""}`}
    open={open} onToggle={e => setOpen(e.currentTarget.open)}>
    <summary><Icon name="calendar" size={18} /><span>Meeting preparation</span><span className="ui-disclosure-meta">{connected ? `${connected} calendar${connected === 1 ? "" : "s"} connected` : "Optional calendar"}</span></summary>
    <div className="ui-disclosure-body ui-stack">
      {!standalone && <p className="ui-field-hint">Bring the next meeting and its notes into your session. Calendar access is read-only.</p>}
      {error && <Banner tone="danger" title="Calendar could not be loaded" action={<IconButton label="Retry loading calendar" icon={<Icon name="refresh" size={17} />}
        disabled={busy || loading} onClick={() => void run(async () => {})} />}>{error}</Banner>}
      {notice && <Banner tone="info">{notice}</Banner>}
      {standalone && <SyncedCalendar colorPreferences={calendarColors} refreshKey={refreshKey + savedRevision} workspaceScope={workspaceScope} onEdit={onEdit} onCreate={onCreate} refreshing={busy || loading}
        onOpenMeetingNotes={() => setNotesOpen(true)} invitationAccess={invitationAccess} onAllowDetails={allowDetails}
        onRefresh={() => void reload(true, "manual")} onStart={onStart} onContextSaved={() => void reload(true)} />}
      {standalone && active && notesOpen && <UpcomingMeetingNotes key={JSON.stringify([workspaceScope?.accountScope, workspaceScope?.profile])}
        workspaceScope={workspaceScope} onClose={() => setNotesOpen(false)}
        onChoose={onChoose && ((title, application) => { setNotesOpen(false); onChoose(title, application); })} />}
      {loading && !loaded && <SkeletonList rows={2} label="Loading calendars" />}
      {!standalone && <div className="calendar-layout">
        <section className="calendar-upcoming" aria-label="Upcoming meetings">
          <h2 className="ui-section-title">Upcoming meetings</h2>
          {meetingList}
          {loaded && !error && !loading && !meetingList.length && <p className="calendar-empty">{connected ? "No meetings in the next 30 minutes in your selected calendars." : "Calendar is optional. You can start a session whenever you’re ready."}</p>}
        </section>
        {accountCards}
      </div>}
      <ConfirmDialog open={disconnect !== null} onOpenChange={next => { if (!next) setDisconnect(null); }}
        title={disconnect?.connected === false ? "Cancel calendar sign-in?" : "Disconnect calendar?"}
        confirmLabel={disconnect?.connected === false ? "Cancel connection" : "Disconnect"} onConfirm={async () => {
        if (!disconnect) return;
        const c = disconnect, key = accountKey(c);
        const result = await api<{ provider_consent_removal_required: boolean }>("DELETE", calendarPath(c.provider, "", c.connection_id));
        notifyCalendarChanged();
        if (alive.current) {
          waiting.current.delete(key);
          setWatchUntil(earliestDeadline(waiting.current));
          cooldowns.current.delete(key);
          setSelectionIssue(key);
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
      }}>{disconnect?.connected === false ? "This sign-in attempt will be cancelled." : "Disconnecting removes this calendar and its synced events from all your profiles. You can still open saved sessions and notes."}</ConfirmDialog>
    </div>
  </details></>;
  return standalone ? <><div className="calendar-main">{content}</div>{open && accountCards}</> : content;
}

function UpcomingMeetingNotes({ workspaceScope, onClose, onChoose }: {
  workspaceScope?: WorkspaceRequestScope; onClose: () => void; onChoose?: (title: string, applicationId: string | null) => void;
}) {
  const [data, setData] = useState<PreparationResponse | null>(null);
  const [selected, setSelected] = useState("");
  const [error, setError] = useState<string | null>(null);
  const generation = useRef(0);
  const reload = useCallback(async () => {
    const ticket = ++generation.current;
    setError(null);
    try {
      const response = await api<PreparationResponse>("GET", "/meeting-preparation?all_accounts=true", undefined, { refresh: true, workspaceScope });
      if (ticket !== generation.current) return false;
      setData(response);
      return true;
    } catch (e) {
      if (ticket === generation.current) setError(String(e));
      return false;
    }
  }, [workspaceScope?.accountScope, workspaceScope?.profile]);
  useEffect(() => {
    void reload();
    return () => { generation.current++; };
  }, [reload]);
  const meetingKey = (item: Preparation) => JSON.stringify([item.meeting.account_id, item.meeting.calendar_id, item.meeting.instance_id]);
  const item = data?.items.find(meeting => meetingKey(meeting) === selected) ?? data?.items[0];
  return <Dialog open title="Meeting notes" onOpenChange={open => { if (!open) onClose(); }}>
    <div className="ui-stack rd-meeting-notes">
      {error && <Banner tone="danger" title="Couldn’t load meeting notes" action={<Button size="sm" onClick={() => void reload()}>Retry</Button>}>{error}</Banner>}
      {!data && !error && <SkeletonList rows={2} label="Loading meeting notes" />}
      {data && data.items.length > 1 && <Field label="Upcoming meeting">
        <Select aria-label="Upcoming meeting" value={item && meetingKey(item)} onChange={e => setSelected(e.target.value)}>
          {data.items.map(meeting => <option key={meetingKey(meeting)} value={meetingKey(meeting)}>{meeting.meeting.title} · {new Date(meeting.meeting.start).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</option>)}
        </Select>
      </Field>}
      {data?.items.map(meeting => <div key={meetingKey(meeting)} hidden={meeting !== item}>
        <Meeting item={meeting} provider={data.connections.find(connection => connection.connection_id === meeting.meeting.account_id)?.provider}
          connectionId={meeting.meeting.account_id} applications={data.applications ?? meeting.candidates} sessions={data.saved_sessions ?? []}
          workspaceScope={workspaceScope} onSaved={reload} onChoose={onChoose} />
      </div>)}
      {data && !item && <p className="ui-field-hint">No meetings in the next 30 minutes on your connected calendars.</p>}
    </div>
  </Dialog>;
}

function Meeting({ item, provider, connectionId, applications, sessions, onSaved, onChoose, workspaceScope }: {
  workspaceScope?: WorkspaceRequestScope;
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
      }, { workspaceScope });
      notifyCalendarChanged();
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
      <Field label="Related saved session" hint="Link a saved session to reuse its notes for this recurring meeting." hintMode="tooltip"><Select aria-label="Related saved session" value={session} disabled={saving} onChange={e => { changed(); setSession(e.target.value); }}>
        <option value="">No saved session linked</option>{sessions.map(s => <option key={s.id} value={s.id}>{s.title} · {new Date(s.started_at).toLocaleDateString()}</option>)}
      </Select></Field>
    </div>
    {item.previous.some(p => p.notes) && <details><summary>Notes from linked sessions</summary>{item.previous.filter(p => p.notes).map((p, i) => <p key={i}>{p.notes}</p>)}</details>}
    <Field label="Unfinished actions" hint="One action per line. Remove completed actions and save; this replaces the open-action list for future meetings in this series." hintMode="tooltip"><Textarea aria-label="Unfinished actions" value={actions} onChange={e => { changed(); setActions(e.target.value); }} maxLength={8000} disabled={saving} /></Field>
    <div className="ui-row-inline">
      {provider && <IconButton label="Save meeting context" variant="subtle"
        icon={saving ? <Spinner size="sm" label={null} /> : <Icon name="save" size={17} />}
        aria-busy={saving || undefined} disabled={saving} onClick={() => void save()} />}
      {onChoose && <IconButton label="Use for session setup" icon={<Icon name="arrow" size={17} />}
        disabled={saving} onClick={() => onChoose(item.meeting.title, application || null)} />}
      {saved && <span role="status">Meeting context saved.</span>}
    </div>
    {error && <Banner tone="danger">{error}</Banner>}
  </div></Card>;
}
