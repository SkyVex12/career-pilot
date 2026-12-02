import { useEffect, useId, useState, type MouseEvent, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { inTauri, request } from "./api";
import { CalendarEventActions, type CalendarCallContext, type CalendarEditTarget } from "./CalendarEventActions";
import { CalendarProviderIcon } from "./CalendarProviderIcon";
import { dateKey, eventKey, type CalendarEvent } from "./calendarEvents";
import { copyText } from "./follow";
import { Dialog, IconButton } from "./ui";
import { Icon } from "./ui/Icon";
import "./calendarEventDetails.css";

type InvitationRun = { text: string; href?: string };

type OriginalEvent = {
  title: string | null; start: string | null; end: string | null; all_day: boolean | null;
  description: string | null; location: string | null; organizer: string | null; attendees: string[];
  description_runs?: InvitationRun[]; location_runs?: InvitationRun[];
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

function meetingService(url: URL): string | undefined {
  if (url.port) return;
  const host = url.hostname;
  if (host === "zoom.us" || host.endsWith(".zoom.us") || host === "zoomgov.com" || host.endsWith(".zoomgov.com")) return "Zoom meeting";
  if (["teams.microsoft.com", "teams.live.com", "teams.cloud.microsoft"].includes(host)) return "Teams meeting";
  if (host === "meet.google.com") return "Google Meet";
}

function shortLinkLabel(href: string, join = false): string {
  const url = new URL(href);
  let service = meetingService(url);
  const host = url.hostname;
  const protectedLink = !url.port && (host === "safelinks.protection.outlook.com" || host.endsWith(".safelinks.protection.outlook.com"));
  if (protectedLink) {
    // Use the embedded destination only for the label. Always open and copy the original URL.
    const destinations = url.searchParams.getAll("url");
    if (destinations.length === 1 && invitationUrl(destinations[0])) service = meetingService(new URL(destinations[0]));
  }
  if (join) return service ? "Join " + service : "Join meeting";
  if (service) return service;
  if (protectedLink) return "Protected link";
  if (!url.port && (["maps.google.com", "maps.app.goo.gl"].includes(host)
    || (["google.com", "www.google.com", "goo.gl"].includes(host) && /^\/maps(?:\/|$)/.test(url.pathname)))) return "Google Maps";
  if (!url.port && host === "maps.apple.com") return "Apple Maps";
  return url.host.replace(/^www\./, "");
}

function openCalendarLink(event: MouseEvent<HTMLAnchorElement>, url: string, meeting = false) {
  if (!inTauri) return;
  event.preventDefault();
  event.stopPropagation();
  return invoke<void>(meeting ? "open_calendar_meeting_url" : "open_calendar_invitation_url", { url });
}

function InvitationLink({ href, text, onOpen }: { href: string; text: string; onOpen: OpenLink }) {
  const address = /^(?:https?:\/\/|www\.)\S+$/i.test(text.trim());
  return <a className="event-detail-url" data-address={address || undefined} href={href} title={href} target="_blank" rel="noopener noreferrer"
    onClick={event => onOpen(event, href)} onAuxClick={event => { if (event.button === 1) onOpen(event, href); }}>
    {address ? shortLinkLabel(href) : text}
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

function languageName(code: string) {
  try { return new Intl.DisplayNames(undefined, { type: "language" }).of(code) || code; }
  catch { return code; }
}

function SetupFields({ context, targetLabel, materials }: {
  context: CalendarCallContext; targetLabel?: string | null; materials?: string[];
}) {
  const [linkFailed, setLinkFailed] = useState(false);
  const openLink: OpenLink = (event, href) => {
    setLinkFailed(false);
    void openCalendarLink(event, href)?.catch(() => setLinkFailed(true));
  };
  const interview = context.mode === "interview";
  const selected = interview ? context.application_id : context.employer_id;
  const target = targetLabel || (interview ? (selected ? "Selected application" : "General interview · Base resume")
    : (selected ? "Selected company" : "No company"));
  return <dl className="event-detail-fields">
    <DetailField label="Call type">{interview ? "Interview" : "Work"}</DetailField>
    <DetailField label={interview ? "Application" : "Company"}>{target}</DetailField>
    {!interview && context.agenda && <DetailField label="Agenda">
      <span className="event-detail-prose"><InvitationText text={context.agenda} onOpen={openLink} /></span>
      {linkFailed && <p role="status" className="event-detail-muted">Couldn’t open this link in your browser. Try again.</p>}
    </DetailField>}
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
        <InvitationLink href={join} text={shortLinkLabel(join, true)} onOpen={(event, url) => openLink(event, url, true)} />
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
  const sourceUrl = httpsUrl(invitation?.provider_url, event.provider);
  const sourceLabel = "Open in " + provider;
  const consentDescriptionId = useId();
  const title = invitation?.title?.trim() || event.title || "Untitled event";
  const source = [event.calendar_name, event.account_label].filter(Boolean).join(" · ");
  return <Dialog open onOpenChange={open => { if (!open) onClose(); }} title={title} description={eventSchedule(event, invitation)}>
    <div className="calendar-event-detail">
      <section className="event-detail-setup" aria-label="CoRuby call setup">
        <header className="event-detail-setup-heading">
          <h3>CoRuby call setup</h3>
          <CalendarEventActions showLabels event={{ ...event, title, call_context: context }}
            onEdit={onEdit} onStart={onStart && ((eventTitle, value) => { onClose(); onStart(eventTitle, value); })}
            onSaved={() => { setup.retry(); onSaved(); }} />
        </header>
        {setup.state.status === "loading" && <p role="status" className="event-detail-muted">Loading saved setup…</p>}
        {setup.state.status === "error" && <div className="event-detail-retry">
          <span>{context ? "Showing the last synced setup." : "Couldn’t load the saved setup."}</span>
          <IconButton size="sm" label="Retry saved setup" icon={<Icon name="refresh" size={16} />} onClick={setup.retry} />
        </div>}
        {context ? <SetupFields context={context} targetLabel={saved?.target_label} materials={saved?.material_labels} />
          : saved && <p className="event-detail-muted">No call context saved for this event.</p>}
      </section>
      <section className="event-detail-original" aria-label="Calendar invitation">
        <header className="event-detail-heading">
          <CalendarProviderIcon provider={event.provider} />
          <div><h3>{provider}</h3>{source && <p className="event-detail-source">{source}</p>}</div>
          {sourceUrl && <a className="ui-icon-btn ui-icon-btn-sm ui-icon-btn-ghost event-detail-source-link" href={sourceUrl.href}
            aria-label={sourceLabel} title={sourceLabel} target="_blank" rel="noopener noreferrer"><Icon name="externalLink" size={16} /></a>}
        </header>
        {original.state.status === "loading" && <p role="status" className="event-detail-muted">Loading invitation…</p>}
        {original.state.status === "error" && <div className="event-detail-retry">
          <span>Couldn’t load the original invitation.</span>
          <IconButton size="sm" label="Retry invitation" icon={<Icon name="refresh" size={16} />} onClick={original.retry} />
        </div>}
        {invitation && <Invitation original={invitation} hasSource={Boolean(sourceUrl)} />}
        {event.provider === "outlook" && invitation?.needs_detail_consent && onAllowDetails && <div className="event-detail-muted">
          <div className="event-detail-consent">
            <p id={consentDescriptionId}>Allow CoRuby to read the description when you open an Outlook invitation.</p>
            <IconButton size="sm" variant="subtle" label="Allow invitation details" aria-describedby={consentDescriptionId}
              icon={<Icon name="shield" size={16} />} disabled={authorizingDisabled || invitationAccess?.status === "waiting"}
              onClick={() => onAllowDetails(event.connection_id)} />
          </div>
          {invitationAccess?.status === "waiting" && <p role="status">Waiting for Microsoft sign-in…</p>}
          {invitationAccess?.status === "failed" && <p role="status">{invitationAccess.message}</p>}
        </div>}
      </section>
    </div>
  </Dialog>;
}
