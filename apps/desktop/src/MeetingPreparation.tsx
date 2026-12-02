import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { POLL_READ, request as api } from "./api";
import { Badge, Banner, Button, Card, Checkbox, ConfirmDialog, Field, Select, SkeletonList, Textarea, PageHeader, HelpTip } from "./ui";
import { useDataActivity, usePolling } from "./usePolling";
import { Icon } from "./ui/Icon";
import { SyncedCalendar } from "./SyncedCalendar";

type Connection = { provider: "google" | "outlook"; connection_id?: string | null; account_label?: string | null; available: boolean; connected: boolean; status: string; calendars: { id: string; name: string }[]; selected_calendars: string[]; last_sync_at?: string | null; next_sync_at?: string | null; last_error?: string | null; outlook_read_consent_required?: boolean };
const consentLifetime = 10 * 60_000;
const syncCooldown = 5 * 60_000;
const connectionsPath = "/calendars?all_accounts=true";

function accountKey(c: Connection) { return c.connection_id ?? c.provider; }
function providerName(provider: Connection["provider"]) { return provider === "google" ? "Google Calendar" : "Outlook Calendar"; }
function calendarPath(provider: string, action = "", connectionId?: string | null) {
  return `/calendars/${provider}${action}${connectionId ? `?connection_id=${encodeURIComponent(connectionId)}` : ""}`;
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
  return <Button size="sm" disabled={disabled || cooling} onClick={onSync}>
    {cooling ? `Sync available at ${new Date(until).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}` : "Sync calendar"}
  </Button>;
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

export function MeetingPreparation({ onChoose, standalone = false }: { standalone?: boolean; onChoose?: (title: string, applicationId: string | null) => void }) {
  const active = useDataActivity();
  const [open, setOpen] = useState(standalone), [connections, setConnections] = useState<Connection[]>([]);
  const [preparation, setPreparation] = useState<PreparationResponse>({ items: [], connections: [] });
  const [error, setError] = useState<string | null>(null), [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false), [loaded, setLoaded] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [disconnect, setDisconnect] = useState<Connection | null>(null);
  const [manageOpen, setManageOpen] = useState<boolean | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [watchUntil, setWatchUntil] = useState(0);
  const waiting = useRef(new Map<string, number>());
  const cooldowns = useRef(new Map<string, number>());
  const polling = useRef(false);
  const revision = useRef(0), alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; revision.current++; }; }, []);
  const finishAuthorization = useCallback((items: Connection[]) => {
    let completed = false;
    for (const c of items) {
      if (c.connected && (c.status === "active" || c.status === "connected")) {
        if (waiting.current.delete(accountKey(c))) completed = true;
      }
    }
    if (completed) {
      setRefreshKey(value => value + 1);
      setWatchUntil(waiting.current.size ? Math.min(...waiting.current.values()) : 0);
    }
    return completed;
  }, []);
  const reload = useCallback(async (refresh = false) => {
    const ticket = ++revision.current;
    setLoading(true); setError(null);
    try {
      const [calendars, meetings] = await Promise.all([api<{ items: Connection[] }>("GET", connectionsPath, undefined, { refresh }), api<PreparationResponse>("GET", "/meeting-preparation?all_accounts=true", undefined, { refresh })]);
      if (!alive.current || ticket !== revision.current) return false;
      finishAuthorization(calendars.items);
      for (const c of calendars.items) {
        const key = accountKey(c);
        if (c.next_sync_at || (cooldowns.current.get(key) ?? 0) <= Date.now()) cooldowns.current.delete(key);
      }
      setConnections(calendars.items); setPreparation(meetings); setLoaded(true);
      return true;
    } catch (e) { if (alive.current && ticket === revision.current) setError(String(e)); return false; }
    finally { if (alive.current && ticket === revision.current) setLoading(false); }
  }, [finishAuthorization]);
  useEffect(() => {
    if (open && active) void reload(true);
    return () => { revision.current++; };
  }, [open, active, reload]);
  useEffect(() => {
    if (!watchUntil) return;
    const expire = window.setTimeout(() => {
      for (const [key, until] of waiting.current) {
        if (until <= Date.now()) waiting.current.delete(key);
      }
      setWatchUntil(waiting.current.size ? Math.min(...waiting.current.values()) : 0);
    }, Math.max(0, watchUntil - Date.now()));
    return () => window.clearTimeout(expire);
  }, [watchUntil]);
  const checkAuthorization = useCallback(async () => {
    if (polling.current || !waiting.current.size || !open || !active || busy) return;
    polling.current = true;
    const ticket = revision.current;
    try {
      const result = await api<{ items: Connection[] }>("GET", connectionsPath, undefined, POLL_READ);
      if (alive.current && ticket === revision.current && finishAuthorization(result.items)) {
        setConnections(result.items);
        void reload(true);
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
  const run = async (operation: () => Promise<void>) => {
    revision.current++;
    setBusy(true); setError(null); setNotice(null);
    try { await operation(); if (alive.current) await reload(true); }
    catch (e) { if (alive.current) setError(String(e)); }
    finally { if (alive.current) setBusy(false); }
  };
  const connect = (c: Connection, add = false) => run(async () => {
    const path = add ? calendarPath(c.provider, "/connect") + "?add_account=true" : calendarPath(c.provider, "/connect", c.connection_id);
    const result = await api<{ authorization_url: string; connection_id?: string }>("POST", path);
    if (!alive.current) return;
    await invoke("open_calendar_authorization", { url: result.authorization_url });
    if (!alive.current) return;
    if (standalone) setManageOpen(true);
    waiting.current.set(result.connection_id ?? accountKey(c), Date.now() + consentLifetime);
    setWatchUntil(Math.min(...waiting.current.values()));
  });
  const sync = (c: Connection) => run(async () => {
    const key = accountKey(c);
    try {
      const result = await api<{ next_sync_at?: string | null }>("POST", calendarPath(c.provider, "/sync", c.connection_id));
      if (!alive.current) return;
      cooldowns.current.set(key, Date.parse(result?.next_sync_at ?? "") || Date.now() + syncCooldown);
      setRefreshKey(value => value + 1);
    } catch (e) {
      if (!/\bHTTP 429\b/.test(String(e))) {
        if (alive.current) await reload(true);
        throw e;
      }
      cooldowns.current.set(key, Date.now() + syncCooldown);
    }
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
  const connectionControls = <>
    <div className="calendar-connections">{connections.map(c => {
      const key = accountKey(c);
      const waitingForBrowser = waiting.current.has(key);
      const needsReadConsent = c.provider === "outlook" && c.outlook_read_consent_required === true;
      const signInHint = needsReadConsent
        ? "Microsoft will ask for permission to read your calendars. CoRuby only syncs meeting details such as titles and times from the calendars you choose."
        : c.last_error || "Choose which calendars to use after signing in.";
      const remoteCooldown = c.next_sync_at === undefined && c.last_sync_at
        ? Date.parse(c.last_sync_at) + syncCooldown : Date.parse(c.next_sync_at ?? "");
      const until = Math.max(cooldowns.current.get(key) ?? 0, remoteCooldown || 0);
      return <Card className="calendar-connection" key={key} title={providerName(c.provider)}
        actions={<Badge tone={["reauth_required", "error"].includes(c.status) ? "warning" : c.connected ? "success" : "neutral"} icon={false}>
          {waitingForBrowser ? "Waiting for sign-in" : c.status === "reauth_required" ? "Reconnect needed" : c.status === "error" ? "Sync needs attention" : c.connected ? "Connected" : c.available ? "Not connected" : "Setup needed"}
        </Badge>}>
        {c.account_label && <p className="ui-field-hint">{c.account_label}</p>}
        {!c.available ? <p className="ui-field-hint">Your server hasn’t enabled this calendar yet. You can choose your call context manually.</p> : !c.connected || c.status === "reauth_required" || needsReadConsent ? <div className="ui-stack-tight">
          <p className="ui-field-hint">{waitingForBrowser ? "Finish signing in in your browser." : signInHint}</p>
          <div><Button size="sm" disabled={busy || loading} onClick={() => void connect(c)}>
            {needsReadConsent ? "Allow read-only access" : c.status === "reauth_required" ? "Reconnect calendar" : "Connect read-only calendar"}
          </Button></div></div> : <div className="ui-stack-tight">
          <p className="ui-field-hint">{c.last_sync_at ? `Last synced ${new Date(c.last_sync_at).toLocaleString()}` : "Choose calendars to prepare upcoming meetings."}</p>
          {c.last_error && <Banner tone="warning" title="Calendar needs attention">{c.last_error}</Banner>}
          <div className="calendar-selection">{c.calendars.map(calendar => <Checkbox key={calendar.id} label={calendar.name}
            checked={c.selected_calendars.includes(calendar.id)} disabled={busy || loading}
            onChange={on => void run(async () => {
              await api("PATCH", calendarPath(c.provider, "/selection", c.connection_id), {
                calendar_ids: on ? [...c.selected_calendars, calendar.id] : c.selected_calendars.filter(id => id !== calendar.id),
              });
              if (alive.current) setRefreshKey(value => value + 1);
            })} />)}
          </div>
        </div>}
        {c.connected && <div className="ui-row-inline calendar-connection-actions">
          {c.available && c.status !== "reauth_required" && !needsReadConsent && <SyncButton until={until} disabled={busy || loading} onSync={() => void sync(c)} />}
          <Button size="sm" variant="ghost" disabled={busy || loading} onClick={() => setDisconnect(c)}>Disconnect</Button>
        </div>}
        {!c.connected && c.connection_id && <Button size="sm" variant="ghost" disabled={busy || loading}
          onClick={() => setDisconnect(c)}>Cancel connection</Button>}
      </Card>;
    })}</div>
    {standalone && <div className="ui-row-inline">{connections.filter((c, index) => c.connected && c.available &&
      connections.findIndex(other => other.provider === c.provider && other.connected && other.available) === index
    ).map(c => <Button key={c.provider} size="sm" variant="ghost" disabled={busy || loading} onClick={() => void connect(c, true)}>
      Add another {c.provider === "google" ? "Google" : "Outlook"} account
    </Button>)}</div>}
    <div className="calendar-refresh"><Button variant="ghost" size="sm" loading={loading && loaded} disabled={busy || loading}
      onClick={() => void run(async () => {})}>Refresh connection status</Button></div>
  </>;
  return <>{standalone && <PageHeader title="Calendar" />}<details className={`ui-disclosure meeting-preparation${standalone ? " calendar-page" : ""}`}
    open={open} onToggle={e => setOpen(e.currentTarget.open)}>
    <summary><Icon name="calendar" size={18} /><span>Meeting preparation</span><span className="ui-disclosure-meta">{connected ? `${connected} calendar${connected === 1 ? "" : "s"} connected` : "Optional calendar"}</span></summary>
    <div className="ui-disclosure-body ui-stack">
      {!standalone && <p className="ui-field-hint">Bring the next meeting and its notes into your call. Calendar access is read-only.</p>}
      {error && <Banner tone="danger" title="Calendar could not be loaded" action={<Button size="sm" disabled={busy || loading}
        onClick={() => void run(async () => {})}>Retry</Button>}>{error}</Banner>}
      {notice && <Banner tone="info">{notice}</Banner>}
      {standalone && <SyncedCalendar refreshKey={refreshKey} />}
      {loading && !loaded && <SkeletonList rows={2} label="Loading calendars" />}
      <div className={standalone ? "calendar-secondary" : "calendar-layout"}>
        {(!standalone || meetingList.length > 0) && <section className="calendar-upcoming" aria-label="Upcoming meetings">
          <h2 className="ui-section-title">{standalone ? "Meeting preparation" : "Upcoming meetings"}</h2>
          {meetingList}
          {loaded && !error && !loading && !meetingList.length && <p className="calendar-empty">{connected ? "No meetings in the next 30 minutes in your selected calendars." : "Calendar is optional. You can start a call whenever you’re ready."}</p>}
        </section>}
        {standalone ? loaded && <details className="ui-disclosure calendar-manage" open={manageOpen ?? !connections.some(c => c.connected)}
          onToggle={e => { e.stopPropagation(); setManageOpen(e.currentTarget.open); }}>
          <summary><Icon name="calendar" size={16} /><span>Calendar connections</span></summary>
          <div className="ui-disclosure-body ui-stack">
            <p className="ui-field-hint">Sync reads events from yesterday through the next 14 days.</p>
            {connectionControls}
          </div>
        </details> : <aside className="calendar-integrations" aria-label="Calendar connections">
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
          setWatchUntil(waiting.current.size ? Math.min(...waiting.current.values()) : 0);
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
      {provider && <Button disabled={saving} onClick={() => void save()}>{saving ? "Saving…" : "Save meeting context"}</Button>}
      {onChoose && <Button disabled={saving} onClick={() => onChoose(item.meeting.title, application || null)}>Use for call setup</Button>}
      {saved && <span role="status">Meeting context saved.</span>}
    </div>
    {error && <Banner tone="danger">{error}</Banner>}
  </div></Card>;
}
