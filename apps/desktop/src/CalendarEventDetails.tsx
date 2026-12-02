import { useEffect, useState, type MouseEvent, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { inTauri, request } from "./api";
import { CalendarEventActions, type CalendarCallContext, type CalendarEditTarget } from "./CalendarEventActions";
import { CalendarProviderIcon } from "./CalendarProviderIcon";
import { dateKey, eventKey, type CalendarEvent } from "./calendarEvents";
import { copyText } from "./follow";
import { Button, Dialog } from "./ui";
import "./calendarEventDetails.css";

type OriginalEvent = {
  title: string | null; start: string | null; end: string | null; all_day: boolean | null;
  description: string | null; location: string | null; organizer: string | null; attendees: string[];
  meeting_url: string | null; provider_url: string | null; needs_detail_consent?: boolean;
};
type SavedSetup = { call_context: CalendarCallContext | null; target_label?: string | null; material_labels?: string[] };
export type InvitationAccess = { status: "waiting" | "granted" | "failed"; revision: number; message?: string };
type Props = {
  invitationAccess?: InvitationAccess; onAllowDetails?: (connectionId: string) => void; authorizingDisabled?: boolean;
  event: CalendarEvent; onClose: () => void; onEdit?: (target: CalendarEditTarget) => void;
  onStart?: (title: string, context: CalendarCallContext) => void; onSaved: () => void;
};

type Load<T> = { status: "loading" | "error" } | { status: "ready"; value: T };
function useEventDetail<T>(path: string, revision = 0) {
  const [state, setState] = useState<Load<T>>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    setState({ status: "loading" });
    void request<T>("GET", path, undefined, { refresh: true }).then(
      value => { if (current) setState({ status: "ready", value }); },
      () => { if (current) setState({ status: "error" }); },
    );
    return () => { current = false; };
  }, [path, attempt, revision]);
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
function httpsUrl(raw?: string | null, provider?: CalendarEvent["provider"]): URL | undefined {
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

function DetailField({ label, children }: { label: string; children: ReactNode }) {
  return <div className="event-detail-field"><dt>{label}</dt><dd>{children}</dd></div>;
}

function languageName(code: string) {
  try { return new Intl.DisplayNames(undefined, { type: "language" }).of(code) || code; }
  catch { return code; }
}

function SetupFields({ context, targetLabel, materials }: {
  context: CalendarCallContext; targetLabel?: string | null; materials?: string[];
}) {
  const interview = context.mode === "interview";
  const selected = interview ? context.application_id : context.employer_id;
  const target = targetLabel || (interview ? (selected ? "Selected application" : "General interview · Base resume")
    : (selected ? "Selected company" : "No company"));
  return <dl className="event-detail-fields">
    <DetailField label="Call type">{interview ? "Interview" : "Work"}</DetailField>
    <DetailField label={interview ? "Application" : "Company"}>{target}</DetailField>
    {!interview && context.agenda && <DetailField label="Agenda"><span className="event-detail-prose">{context.agenda}</span></DetailField>}
    {!interview && context.material_ids !== undefined && <DetailField label="Focused documents">
      {materials?.length ? <ul>{materials.map((name, index) => <li key={index}>{name}</li>)}</ul>
        : context.material_ids.length ? `${context.material_ids.length} selected` : "None"}
    </DetailField>}
    {context.spoken_language && <DetailField label="Language">{languageName(context.spoken_language)}</DetailField>}
    {context.answer_style && <DetailField label="Answer format">{context.answer_style === "paragraph" ? "Paragraphs" : "Bullets"}</DetailField>}
    {context.response_length && <DetailField label="Response length">{{ default: "Default", concise: "Concise", detailed: "Detailed" }[context.response_length]}</DetailField>}
    {context.store_transcript !== undefined && <DetailField label="Save transcript">{context.store_transcript ? "On" : "Off"}</DetailField>}
    {context.guests !== undefined && <DetailField label="Assistants">{context.guests.length ? <ul>{context.guests.map(guest =>
      <li key={guest.email}>{guest.name ? `${guest.name} (${guest.email})` : guest.email}
        {guest.control ? " · Screen view and control" : guest.screen ? " · Screen view" : ""}</li>)}</ul> : "None"}</DetailField>}
  </dl>;
}

function Invitation({ original, provider }: { original: OriginalEvent; provider: CalendarEvent["provider"] }) {
  const [notice, setNotice] = useState("");
  const source = httpsUrl(original.provider_url, provider);
  const join = meetingUrl(original.meeting_url);
  const openMeeting = (event: MouseEvent<HTMLAnchorElement>) => {
    if (!inTauri || !join) return;
    event.preventDefault();
    event.stopPropagation();
    setNotice("");
    void invoke("open_calendar_meeting_url", { url: join.href }).catch(() => {
      setNotice("Couldn’t open the meeting. Use Copy link to open it in your browser.");
    });
  };
  const hasFields = original.location || original.organizer || original.attendees?.length || join;
  return <>
    {original.description && <p className="event-detail-description event-detail-prose">{original.description}</p>}
    {hasFields ? <dl className="event-detail-fields">
      {original.location && <DetailField label="Location">{original.location}</DetailField>}
      {original.organizer && <DetailField label="Organizer">{original.organizer}</DetailField>}
      {Boolean(original.attendees?.length) && <DetailField label="Attendees">
        <ul>{original.attendees.map((name, index) => <li key={index}>{name}</li>)}</ul></DetailField>}
      {join && <DetailField label="Meeting link"><div className="event-detail-join">
        <a className="event-detail-url" href={join.href} target="_blank" rel="noopener noreferrer"
          onClick={openMeeting} onAuxClick={event => { if (event.button === 1) openMeeting(event); }}>{join.href}</a>
        <Button variant="ghost" size="sm" aria-label="Copy meeting link" onClick={async () => setNotice(await copyText(join.href) ? "Copied" : "Select and copy the link above.")}>Copy link</Button>
        {notice && <span role="status">{notice}</span>}
      </div></DetailField>}
    </dl> : !original.description && !source ? <p className="event-detail-muted">No additional invitation details.</p> : null}
    {source && <a className="event-detail-source-link" href={source.href} target="_blank" rel="noopener noreferrer">
      Open in {provider === "google" ? "Google Calendar" : "Outlook Calendar"} <span aria-hidden="true">↗</span>
    </a>}
  </>;
}

export function CalendarEventDetails(props: Props) {
  return <EventDetails key={eventKey(props.event)} {...props} />;
}

function EventDetails({ event, onClose, onEdit, onStart, onSaved, invitationAccess, onAllowDetails, authorizingDisabled }: Props) {
  const query = new URLSearchParams({ connection_id: event.connection_id, calendar_id: event.calendar_id, instance_id: event.instance_id });
  const original = useEventDetail<OriginalEvent>(`/calendars/${event.provider}/event-details?${query}`, invitationAccess?.revision);
  const setup = useEventDetail<SavedSetup>(`/calendars/${event.provider}/context?${query}`);
  const invitation = original.state.status === "ready" ? original.state.value : undefined;
  const saved = setup.state.status === "ready" ? setup.state.value : undefined;
  const context = saved ? saved.call_context : event.call_context;
  const provider = event.provider === "google" ? "Google Calendar" : "Outlook Calendar";
  const title = invitation?.title?.trim() || event.title || "Untitled event";
  const source = [event.calendar_name, event.account_label].filter(Boolean).join(" · ");
  return <Dialog open onOpenChange={open => { if (!open) onClose(); }} title={title} description={eventSchedule(event, invitation)}
    footer={<CalendarEventActions event={{ ...event, title, call_context: context }}
      onEdit={onEdit}
      onStart={onStart && ((eventTitle, value) => { onClose(); onStart(eventTitle, value); })}
      onSaved={() => { setup.retry(); onSaved(); }} />}>
    <div className="calendar-event-detail">
      <section className="event-detail-original" aria-label="Calendar invitation">
        <header className="event-detail-heading"><CalendarProviderIcon provider={event.provider} /><h3>{provider}</h3></header>
        {source && <p className="event-detail-source">{source}</p>}
        {original.state.status === "loading" && <p role="status" className="event-detail-muted">Loading invitation…</p>}
        {original.state.status === "error" && <div className="event-detail-retry">
          <span>Couldn’t load the original invitation.</span><Button variant="link" size="sm" onClick={original.retry}>Retry invitation</Button>
        </div>}
        {invitation && <Invitation original={invitation} provider={event.provider} />}
        {event.provider === "outlook" && invitation?.needs_detail_consent && onAllowDetails && <div className="event-detail-muted">
          <p>Allow CoRuby to read the description when you open an Outlook invitation.</p>
          <Button size="sm" disabled={authorizingDisabled || invitationAccess?.status === "waiting"}
            onClick={() => onAllowDetails(event.connection_id)}>Allow invitation details</Button>
          {invitationAccess?.status === "waiting" && <p role="status">Waiting for Microsoft sign-in…</p>}
          {invitationAccess?.status === "failed" && <p role="status">{invitationAccess.message}</p>}
        </div>}
      </section>
      <section className="event-detail-setup" aria-label="CoRuby call setup">
        <h3>CoRuby call setup</h3>
        {setup.state.status === "loading" && <p role="status" className="event-detail-muted">Loading saved setup…</p>}
        {setup.state.status === "error" && <div className="event-detail-retry">
          <span>{context ? "Showing the last synced setup." : "Couldn’t load the saved setup."}</span>
          <Button variant="link" size="sm" onClick={setup.retry}>Retry saved setup</Button>
        </div>}
        {context ? <SetupFields context={context} targetLabel={saved?.target_label} materials={saved?.material_labels} />
          : saved && <p className="event-detail-muted">No call context saved for this event.</p>}
      </section>
    </div>
  </Dialog>;
}
