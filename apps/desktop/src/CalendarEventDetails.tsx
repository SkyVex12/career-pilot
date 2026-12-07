import { useEffect, useId, useState, type MouseEvent, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { inTauri, request, type WorkspaceRequestScope } from "./api";
import { appointmentPath, CalendarEventActions, type CalendarCallContext, type CalendarEditTarget } from "./CalendarEventActions";
import { CalendarProviderIcon } from "./CalendarProviderIcon";
import { CalendarEventMaterials, type EventAccess, type EventPermission } from "./CalendarEventMaterials";
import { dateKey, eventKey, notifyCalendarChanged, type CalendarEvent } from "./calendarEvents";
import { copyText } from "./follow";
import { Button, ConfirmDialog, Dialog, IconButton } from "./ui";
import { Icon } from "./ui/Icon";
import "./calendarEventDetails.css";

type InvitationRun = { text: string; href?: string };

type OriginalEvent = {
  title: string | null; start: string | null; end: string | null; all_day: boolean | null;
  is_recurring?: boolean | null;
  description: string | null; location: string | null; organizer: string | null; attendees: string[];
  description_runs?: InvitationRun[]; location_runs?: InvitationRun[];
  meeting_url: string | null; provider_url: string | null; needs_detail_consent?: boolean;
};
type SavedSetup = {
  call_context: CalendarCallContext | null; target_label?: string | null; is_recurring?: boolean; supports_call_materials?: boolean;
  supports_series_setup?: boolean; setup_version?: string;
};
type Props = {
  workspaceScope?: WorkspaceRequestScope;
  sourceColor?: string;
  invitationAccess?: EventAccess; onAllowDetails?: (connectionId: string, permission?: EventPermission) => void; authorizingDisabled?: boolean;
  event: CalendarEvent; onClose: () => void; onEdit?: (target: CalendarEditTarget) => void;
  onStart?: (title: string, context: CalendarCallContext) => void; onSaved: () => void;
};

type Load<T> = { status: "loading" | "error" } | { status: "ready"; value: T };
function useEventDetail<T>(path: string, workspaceScope?: WorkspaceRequestScope, revision = 0) {
  const [state, setState] = useState<Load<T>>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    setState({ status: "loading" });
    void request<T>("GET", path, undefined, { refresh: true, workspaceScope }).then(
      value => { if (current) setState({ status: "ready", value }); },
      () => { if (current) setState({ status: "error" }); },
    );
    return () => { current = false; };
  }, [path, attempt, revision, workspaceScope]);
  return { state, retry: () => setAttempt(count => count + 1) };
}

const dateFormat = new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" });
const timeFormat = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const timeZoneFormat = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit", timeZoneName: "short" });

function eventSchedule(event: CalendarEvent, original?: OriginalEvent): string {
  const source = original?.start && original.end && original.all_day != null ? original : event;
  const parse = (value: string | null) => new Date(source.all_day ? (value ?? "").slice(0, 10) + "T00:00:00" : value ?? "");
  const start = parse(source.start), end = parse(source.end);
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || end < start) {
    return source !== event ? eventSchedule(event) : "Event time unavailable";
  }
  if (source.all_day) {
    if (end > start) end.setDate(end.getDate() - 1);
    const last = dateKey(start) !== dateKey(end) ? " – " + dateFormat.format(end) : "";
    return dateFormat.format(start) + last + " · All day";
  }
  const lastDate = dateKey(start) !== dateKey(end) ? dateFormat.format(end) + ", " : "";
  return dateFormat.format(start) + " · " + timeFormat.format(start) + " – " + lastDate + timeZoneFormat.format(end);
}

const sourceHosts = {
  google: ["calendar.google.com", "www.google.com"],
  outlook: ["outlook.live.com", "outlook.office.com", "outlook.office365.com", "outlook.cloud.microsoft"],
};
function httpsUrl(raw?: string | null, provider?: keyof typeof sourceHosts): URL | undefined {
  if (!raw || /[\s\\]/.test(raw)) return;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" || url.username || url.password) return;
    if (provider && (url.port || !sourceHosts[provider].includes(url.hostname))) return;
    if (provider && url.hostname === "www.google.com" && !url.pathname.startsWith("/calendar/")) return;
    return url;
  } catch { return; }
}

function meetingUrl(raw: string | null) {
  if (!raw || raw.length > 4096 || !/^https:\/\/[^/?#@]+(?:[/?#]|$)/i.test(raw) || /[\x00-\x1f\x7f]/.test(raw)) return;
  return httpsUrl(raw);
}

function invitationUrl(raw: string): boolean {
  if (!/^https?:\/\/[^/?#@]+(?:[/?#]|$)/i.test(raw) || /[\s\\\x00-\x1f\x7f-\x9f]/.test(raw)) return false;
  if (new TextEncoder().encode(raw).length > 65_536) return false;
  try {
    const parsed = new URL(raw);
    return Boolean(parsed.hostname) && !parsed.username && !parsed.password;
  } catch { return false; }
}

// Keep balanced punctuation inside an address, while leaving surrounding prose punctuation in place.
function plainInvitationRuns(text: string): InvitationRun[] {
  const runs: InvitationRun[] = [];
  let end = 0;
  for (const match of text.matchAll(/(?<![\w@./:+%?#=&-])(?:https?:\/\/|www\.)[^\s<>"'\x60]+/gi)) {
    let address = match[0].replace(/[.,;!?]+$/, "");
    for (const [open, close] of [["(", ")"], ["[", "]"], ["{", "}"]]) {
      let excess = address.split(close).length - address.split(open).length;
      while (excess > 0 && address.endsWith(close)) {
        address = address.slice(0, -1);
        excess--;
      }
    }
    if (match.index > end) runs.push({ text: text.slice(end, match.index) });
    const bare = /^www\./i.test(address);
    const href = bare ? "https://" + address : address;
    // A bare www address needs a full domain; keep email addresses and incomplete hostnames as text.
    const matchesHost = !bare || /^www\.(?:[\w-]+\.)+[a-z][a-z0-9-]*(?=[:/?#]|$)/i.test(address);
    runs.push(matchesHost ? { text: address, href } : { text: address });
    end = match.index + address.length;
  }
  if (end < text.length) runs.push({ text: text.slice(end) });
  return runs;
}

type OpenLink = (event: MouseEvent<HTMLAnchorElement>, href: string) => void;

function openCalendarLink(event: MouseEvent<HTMLAnchorElement>, url: string, meeting = false) {
  if (!inTauri) return;
  event.preventDefault();
  event.stopPropagation();
  return invoke<void>(meeting ? "open_calendar_meeting_url" : "open_calendar_invitation_url", { url });
}

function InvitationLink({ href, text, onOpen }: { href: string; text: string; onOpen: OpenLink }) {
  const address = /^(?:https?:\/\/|www\.)\S+$/i.test(text.trim());
  const bareAddress = /^www\./i.test(text) && href === "https://" + text;
  return <a className="event-detail-url" data-address={address || undefined} href={href} title={href} target="_blank" rel="noopener noreferrer"
    onClick={event => onOpen(event, href)} onAuxClick={event => { if (event.button === 1) onOpen(event, href); }}>
    {address && !bareAddress ? href : text}
  </a>;
}

function InvitationText({ text, runs, onOpen, singleLine = false }: {
  text: string; runs?: InvitationRun[]; onOpen: OpenLink; singleLine?: boolean;
}) {
  const parts = runs ?? plainInvitationRuns(text);
  return <>{parts.map((part, index) => {
    const label = singleLine ? part.text.replace(/\s+/g, " ") : part.text;
    return part.href && invitationUrl(part.href)
      ? <InvitationLink key={index} href={part.href} text={label || part.href} onOpen={onOpen} />
      : <span key={index}>{label}</span>;
  })}</>;
}

function DetailField({ label, children }: { label: string; children: ReactNode }) {
  return <div className="event-detail-field"><dt>{label}</dt><dd>{children}</dd></div>;
}

function setupHeading(context: CalendarCallContext, targetLabel?: string | null) {
  const callType = context.mode === "interview" ? "Interview" : "Work";
  const target = targetLabel?.trim();
  return target ? `${callType} at ${target}` : callType;
}

function Invitation({ original, hasSource }: { original: OriginalEvent; hasSource: boolean }) {
  const [feedback, setFeedback] = useState<"idle" | "copied" | "copy-error" | "open-error" | "link-error">("idle");
  const join = meetingUrl(original.meeting_url) ? original.meeting_url : null;
  const openLink = (event: MouseEvent<HTMLAnchorElement>, url: string, meeting = false) => {
    setFeedback("idle");
    void openCalendarLink(event, url, meeting)?.catch(() => {
      setFeedback(meeting ? "open-error" : "link-error");
    });
  };
  const hasFields = original.location || original.organizer || original.attendees?.length || join;
  return <>
    {original.description && <div className="event-detail-description">
      <h4>Details</h4>
      <p className="event-detail-prose"><InvitationText text={original.description} runs={original.description_runs} onOpen={openLink} /></p>
    </div>}
    {hasFields ? <dl className="event-detail-fields">
      {original.location && <DetailField label="Location"><span className="event-detail-location" title={original.location}>
        <InvitationText text={original.location} runs={original.location_runs} onOpen={openLink} singleLine />
      </span></DetailField>}
      {original.organizer && <DetailField label="Organizer"><InvitationText text={original.organizer} onOpen={openLink} /></DetailField>}
      {Boolean(original.attendees?.length) && <DetailField label="Attendees">
        <ul className="event-detail-attendees">{original.attendees.map((name, index) => <li key={index}><InvitationText text={name} onOpen={openLink} /></li>)}</ul></DetailField>}
      {join && <DetailField label="Meeting link"><div className="event-detail-join">
        <InvitationLink href={join} text={join} onOpen={(event, url) => openLink(event, url, true)} />
        <IconButton label="Copy meeting link" size="sm" className={feedback === "copied" ? "event-detail-copied" : undefined}
          icon={<Icon name={feedback === "copied" ? "check" : "copy"} size={16} />}
          onClick={async () => setFeedback(await copyText(join) ? "copied" : "copy-error")} />
        <span role="status" className={feedback === "idle" || feedback === "copied" || feedback === "link-error" ? "ui-visually-hidden" : "event-detail-link-notice"}>
          {feedback === "copied" && "Meeting link copied."}
          {feedback === "copy-error" && "Try copying the meeting link again."}
          {feedback === "open-error" && "Couldn’t open the meeting. Copy the link and open it in your browser."}
        </span>
      </div></DetailField>}
    </dl> : !original.description && !hasSource ? <p className="event-detail-muted">No additional invitation details.</p> : null}
    {feedback === "link-error" && <p role="status" className="event-detail-muted">Couldn’t open this link in your browser. Try again.</p>}
  </>;
}

export function CalendarEventDetails(props: Props) {
  const { event } = props;
  return event.provider === "coruby" ? <LocalEventDetails key={eventKey(event)} {...props} />
    : <EventDetails key={eventKey(event)} {...props} event={{ ...event, provider: event.provider }} />;
}

function LocalEventDetails({ event, workspaceScope, onClose, onEdit, onStart, onSaved }: Props) {
  const [confirm, setConfirm] = useState(false);
  const detail = useEventDetail<CalendarEvent & { target_label?: string | null }>(appointmentPath(event.instance_id), workspaceScope);
  const fresh = detail.state.status === "ready" ? detail.state.value : undefined;
  const latest = fresh ?? event;
  const version = latest.setup_version;
  return <>
    <Dialog open onOpenChange={open => { if (!open) onClose(); }} title={latest.title} description={eventSchedule(latest)}>
      <div className="calendar-event-detail">
        <section className="event-detail-setup" aria-label="CoRuby session setup">
          <header className="event-detail-setup-heading">
            <h3>{latest.call_context ? setupHeading(latest.call_context, fresh?.target_label) : "CoRuby session setup"}</h3>
            <CalendarEventActions showLabels event={latest} workspaceScope={workspaceScope} onEdit={onEdit}
              onStart={onStart && ((title, context) => { onClose(); onStart(title, context); })}
              onSaved={() => { detail.retry(); onSaved(); }} />
          </header>
          {detail.state.status === "error" && <div className="event-detail-retry" role="alert">
            <span>Couldn’t load the latest calendar session.</span><Button size="sm" onClick={detail.retry}>Retry</Button>
          </div>}
        </section>
        <div className="event-detail-setup-heading"><span>CoRuby Calendar</span>
          <IconButton label="Delete calendar session" icon={<Icon name="trash" size={16} />} disabled={!version}
            onClick={() => setConfirm(true)} />
        </div>
      </div>
    </Dialog>
    <ConfirmDialog open={confirm} onOpenChange={setConfirm} title="Delete this calendar session?"
      confirmLabel="Delete session" onConfirm={async () => {
        if (!version) throw new Error("Reopen the session to load the latest changes.");
        await request("DELETE", appointmentPath(event.instance_id) + "?" + new URLSearchParams({ expected_setup_version: version }), undefined, { workspaceScope });
        notifyCalendarChanged(); onSaved(); onClose();
      }}>This removes the appointment and its saved session setups from your CoRuby calendar.</ConfirmDialog>
  </>;
}

function EventDetails({ event, sourceColor, workspaceScope, onClose, onEdit, onStart, onSaved, invitationAccess, onAllowDetails, authorizingDisabled }: Props & { event: CalendarEvent & { provider: "google" | "outlook" } }) {
  const query = new URLSearchParams({ connection_id: event.connection_id, calendar_id: event.calendar_id, instance_id: event.instance_id });
  const detailAccess = invitationAccess?.invitation;
  // Outlook uses the same calendar grant for invitation text and file attachments.
  const invitationRevision = (detailAccess?.revision ?? 0) + (event.provider === "outlook" ? invitationAccess?.event_files?.revision ?? 0 : 0);
  const original = useEventDetail<OriginalEvent>(`/calendars/${event.provider}/event-details?${query}`, workspaceScope, invitationRevision);
  const setup = useEventDetail<SavedSetup>(`/calendars/${event.provider}/context?${query}`, workspaceScope);
  const [savingMaterials, setSavingMaterials] = useState(false);
  const invitation = original.state.status === "ready" ? original.state.value : undefined;
  const saved = setup.state.status === "ready" ? setup.state.value : undefined;
  const context = saved ? saved.call_context : event.call_context;
  const provider = event.provider === "google" ? "Google Calendar" : "Outlook Calendar";
  const sourceUrl = httpsUrl(invitation?.provider_url, event.provider);
  const sourceLabel = "Open in " + provider;
  const consentDescriptionId = useId();
  const title = invitation?.title?.trim() || event.title || "Untitled event";
  const source = [event.calendar_name, event.account_label].filter(Boolean).join(" · ");
  const recurring = invitation?.is_recurring ?? saved?.is_recurring ?? event.is_recurring;
  const mark = <CalendarProviderIcon provider={event.provider}/>;
  const headline = <span className="event-detail-headline">
    {sourceUrl
      ? <a className="event-detail-provider-link" href={sourceUrl.href} aria-label={sourceLabel} title={sourceLabel} target="_blank" rel="noopener noreferrer">{mark}</a>
      : <span className="event-detail-provider-mark" role="img" aria-label={provider} title={provider}>{mark}</span>}
    <span>{title}</span>
  </span>;
  const schedule = <span className="event-detail-subhead">
    {source && <span className="event-detail-origin">{sourceColor && <i aria-hidden="true" style={{ backgroundColor: sourceColor }}/>}<span>{source}</span></span>}
    <span className="event-detail-schedule">
      <span>{eventSchedule(event, invitation)}</span>
      {recurring && <span className="event-detail-recurring"><Icon name="repeat" size={14} />Recurring event</span>}
    </span>
  </span>;
  return <Dialog open onOpenChange={open => { if (!open) onClose(); }} title={headline} titleLabel={title} description={schedule}>
    <div className="calendar-event-detail">
      <section className="event-detail-setup" aria-label="CoRuby session setup">
        <header className="event-detail-setup-heading">
          <h3>{context ? setupHeading(context, saved?.target_label) : "CoRuby session setup"}</h3>
          <CalendarEventActions showLabels workspaceScope={workspaceScope} event={{ ...event, title, is_recurring: recurring, call_context: context,
            supports_series_setup: saved ? saved.supports_series_setup === true : event.supports_series_setup,
            setup_version: saved ? saved.setup_version : event.setup_version }}
            onEdit={onEdit} onStart={!savingMaterials && onStart ? ((eventTitle, value) => { onClose(); onStart(eventTitle, value); }) : undefined}
            onSaved={() => { setup.retry(); onSaved(); }} />
        </header>
        {setup.state.status === "error" && <div className="event-detail-retry">
          <span>{context ? "Showing the last synced setup." : "Couldn’t load the saved setup."}</span>
          <IconButton size="sm" label="Retry saved setup" icon={<Icon name="refresh" size={16} />} onClick={setup.retry} />
        </div>}
        {!context && (saved || event.call_context === null) && <p className="event-detail-muted">No session context saved for this event.</p>}
      </section>
      <section className="event-detail-original" aria-label="Calendar invitation">
        {original.state.status === "loading" && <p role="status" className="event-detail-muted">Loading invitation…</p>}
        {original.state.status === "error" && <div className="event-detail-retry">
          <span>Couldn’t load the original invitation.</span>
          <IconButton size="sm" label="Retry invitation" icon={<Icon name="refresh" size={16} />} onClick={original.retry} />
        </div>}
        {invitation && <Invitation original={invitation} hasSource={Boolean(sourceUrl)} />}
        {saved?.supports_call_materials && <CalendarEventMaterials event={event} workspaceScope={workspaceScope} access={invitationAccess}
          onSavingChange={setSavingMaterials} onRequestAccess={event.provider === "outlook" && invitation?.needs_detail_consent ? undefined : onAllowDetails}
          authorizingDisabled={authorizingDisabled} />}
        {event.provider === "outlook" && invitation?.needs_detail_consent && onAllowDetails && <div className="event-detail-muted">
          <div className="event-detail-consent">
            <p id={consentDescriptionId}>Allow CoRuby to read the description when you open an Outlook invitation.</p>
            <IconButton size="sm" variant="subtle" label="Allow invitation details" aria-describedby={consentDescriptionId}
              icon={<Icon name="shield" size={16} />} disabled={authorizingDisabled || detailAccess?.status === "waiting"}
              onClick={() => onAllowDetails(event.connection_id)} />
          </div>
          {detailAccess?.status === "waiting" && <p role="status">Waiting for Microsoft sign-in…</p>}
          {detailAccess?.status === "failed" && <p role="status">{detailAccess.message}</p>}
        </div>}
      </section>
    </div>
  </Dialog>;
}
