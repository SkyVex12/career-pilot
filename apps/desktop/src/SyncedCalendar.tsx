import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { request as api, type WorkspaceRequestScope } from "./api";
import { useDataActivity } from "./usePolling";
import "./syncedCalendar.css";

import { CalendarEventDetails } from "./CalendarEventDetails";
import type { EventAccess, EventPermission } from "./CalendarEventMaterials";
import { CalendarEventActions, type CalendarCallContext, type CalendarEditTarget } from "./CalendarEventActions";
import { CalendarProviderIcon } from "./CalendarProviderIcon";
import { CalendarWeek } from "./CalendarWeek";
import { CalendarColorsPicker, eventColorStyle, type CalendarColors } from "./CalendarSourceColors";
import { Button, IconButton } from "./ui";
import { Icon } from "./ui/Icon";
import {
  dayFormat, monthFormat, weekdayFormat, dateKey, offsetDay, eventTime,
  calendarChangedEvent, eventKey, eventLabel, eventSource, sourceKey, eventsByDay, calendarSlot, type CalendarEvent, type CalendarSlot,
} from "./calendarEvents";

const shortDate = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const weekFormat = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" });

export function SyncedCalendar({ refreshKey, workspaceScope, colorPreferences, onRefresh, refreshing, onStart, onEdit, onCreate, onContextSaved, invitationAccess, onAllowDetails, onOpenMeetingNotes }: {
  colorPreferences?: CalendarColors;
  workspaceScope?: WorkspaceRequestScope;
  onCreate?: (slot: CalendarSlot) => void;
  onOpenMeetingNotes?: () => void;
  invitationAccess?: Record<string, EventAccess>; onAllowDetails?: (connectionId: string, permission?: EventPermission) => void;
  onEdit?: (event: CalendarEditTarget) => void;
  refreshKey: number; onRefresh: () => void; refreshing: boolean;
  onStart?: (title: string, context: CalendarCallContext) => void; onContextSaved?: () => void;
}) {
  const active = useDataActivity();
  const accountScope = workspaceScope?.accountScope, profile = workspaceScope?.profile ?? null;
  const scope = useMemo(() => accountScope == null ? undefined : { accountScope, profile }, [accountScope, profile]);
  const titleId = useId();
  const [selected, setSelected] = useState(() => offsetDay(new Date(), 0));
  useEffect(() => {
    const focusAppointment = (event: Event) => {
      const start = (event as CustomEvent<{ focusDate?: string }>).detail?.focusDate;
      if (!start) return;
      const day = new Date(start.length === 10 ? start + "T00:00:00" : start);
      if (Number.isFinite(day.getTime())) setSelected(offsetDay(day, 0));
    };
    window.addEventListener(calendarChangedEvent, focusAppointment);
    return () => window.removeEventListener(calendarChangedEvent, focusAppointment);
  }, []);
  const [view, setView] = useState<"month" | "week">("month");
  const agendaTitle = useRef<HTMLHeadingElement>(null);
  const [agendaFocus, setAgendaFocus] = useState(false);
  const [detailKey, setDetailKey] = useState<string | null>(null);
  const selectedButton = useRef<HTMLButtonElement>(null);
  const followFocus = useRef(false);
  const [events, setEvents] = useState<CalendarEvent[]>([]);
  const [now, setNow] = useState(Date.now);
  const nextMeeting = useMemo(() => {
    let next: CalendarEvent | undefined, nextStart = Infinity;
    for (const event of events) {
      const start = Date.parse(event.start);
      if (event.all_day || !(start > now) || !(Date.parse(event.end) >= start)) continue;
      if (start < nextStart || (next && start === nextStart && eventKey(event) < eventKey(next))) {
        next = event; nextStart = start;
      }
    }
    return next;
  }, [events, now]);
  useEffect(() => {
    if (!active) return;
    const refreshClock = () => setNow(Date.now());
    const onVisible = () => { if (!document.hidden) refreshClock(); };
    refreshClock();
    window.addEventListener("focus", refreshClock);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("focus", refreshClock);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [active]);
  useEffect(() => {
    if (!active) return;
    const midnight = offsetDay(new Date(now), 1).getTime();
    const changeAt = Math.min(midnight, nextMeeting ? Date.parse(nextMeeting.start) : Infinity);
    const timer = window.setTimeout(() => setNow(Date.now()), Math.max(0, changeAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [active, nextMeeting, now]);
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!active) return;
    let current = true;
    setFailed(false);
    void api<{ items: CalendarEvent[] }>("GET", "/calendars/events", undefined, { refresh: true, workspaceScope: scope }).then(response => {
      if (current) { setEvents(response.items); setLoaded(true); }
    }).catch(() => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [active, refreshKey, retry, scope]);

  const year = selected.getFullYear(), month = selected.getMonth();
  const weekStart = offsetDay(selected, -selected.getDay()).getTime();
  const days = useMemo(() => {
    if (view === "week") return Array.from({ length: 7 }, (_, i) => offsetDay(new Date(weekStart), i));
    const first = new Date(year, month, 1);
    const offset = first.getDay();
    const count = Math.ceil((offset + new Date(year, month + 1, 0).getDate()) / 7) * 7;
    return Array.from({ length: count }, (_, i) => offsetDay(first, i - offset));
  }, [year, month, view, weekStart]);
  const byDay = useMemo(() => eventsByDay(events, days), [events, days]);
  const colors = useMemo(() => {
    const sources = Array.from(new Set(events.map(sourceKey))).sort();
    return new Map(sources.map((key, index) => [key, index % 5]));
  }, [events]);
  const today = dateKey(new Date(now)), selectedKey = dateKey(selected);
  const lastToday = useRef(today);
  useEffect(() => {
    const previous = lastToday.current;
    if (previous === today) return;
    lastToday.current = today;
    setSelected(day => dateKey(day) === previous ? offsetDay(new Date(), 0) : day);
  }, [today]);
  const agenda = byDay.get(selectedKey) ?? [];
  useEffect(() => {
    if (followFocus.current) {
      selectedButton.current?.focus();
      followFocus.current = false;
    }
  }, [selected]);
  const firstDate = days[0].getFullYear() === days[6].getFullYear() ? shortDate : weekFormat;
  const period = view === "month" ? monthFormat.format(selected)
    : firstDate.format(days[0]) + " – " + weekFormat.format(days[6]);
  useEffect(() => {
    if (!agendaFocus) return;
    agendaTitle.current?.focus();
    setAgendaFocus(false);
  }, [agendaFocus]);
  function selectDay(day: Date, event?: CalendarEvent) {
    setSelected(day);
    if (event) setDetailKey(eventKey(event));
  }
  function openAgenda(day: Date) {
    setSelected(day);
    setAgendaFocus(true);
  }
  const detailEvent = detailKey ? events.find(event => eventKey(event) === detailKey) : undefined;
  const scheduleSelectedDay = () => onCreate?.(calendarSlot(selected));
  const refreshContext = () => { setRetry(n => n + 1); onContextSaved?.(); };
  function changePeriod(delta: number) {
    if (view === "week") { setSelected(offsetDay(selected, delta * 7)); return; }
    const limit = new Date(year, month + delta + 1, 0).getDate();
    setSelected(new Date(year, month + delta, Math.min(selected.getDate(), limit)));
  }
  function navigateDay(event: KeyboardEvent<HTMLButtonElement>, day: Date) {
    const offsets: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7,
      Home: -day.getDay(), End: 6 - day.getDay() };
    const offset = offsets[event.key];
    if (offset === undefined) return;
    event.preventDefault();
    followFocus.current = true;
    setSelected(offsetDay(day, offset));
  }

  return <section className="synced-calendar" aria-labelledby={titleId}>
    <div className="synced-toolbar">
      <div className="rd-calendar-period">
        <h2 id={titleId} title={period}>{period}</h2>
        <div className="synced-nav" role="group" aria-label="Date navigation">
          <button type="button" className="synced-arrow synced-prev" aria-label={"Previous " + view} onClick={() => changePeriod(-1)}><i aria-hidden="true" /></button>
          <button type="button" onClick={() => setSelected(offsetDay(new Date(), 0))}>Today</button>
          <button type="button" className="synced-arrow" aria-label={"Next " + view} onClick={() => changePeriod(1)}><i aria-hidden="true" /></button>
        </div>
      </div>
      <div className="rd-calendar-actions" data-tour="calendar-tools">
        <div className="synced-views" role="group" aria-label="Calendar view">
          <button type="button" aria-pressed={view === "month"} onClick={() => setView("month")}>Month</button>
          <button type="button" aria-pressed={view === "week"} onClick={() => setView("week")}>Week</button>
        </div>
        <div className="rd-calendar-tools">
          {onOpenMeetingNotes && <IconButton className="rd-calendar-notes" label="Meeting notes" icon={<Icon name="notebook" size={16} />}
            aria-haspopup="dialog" onClick={onOpenMeetingNotes} />}
          {colorPreferences && <CalendarColorsPicker colors={colorPreferences} events={events} />}
          <IconButton className="synced-refresh" label="Refresh calendar" icon={<Icon name="refresh" size={15} />}
            aria-busy={refreshing} disabled={refreshing} onClick={onRefresh} />
        </div>
        {onCreate && <Button className="rd-cal-create" variant="primary" size="sm"
          aria-label={`Schedule a session on ${dayFormat.format(selected)}`} title="Schedule a session"
          icon={<Icon name="plus" size={15} />} onClick={scheduleSelectedDay}>
          <span>Schedule<span className="rd-calendar-schedule-suffix"> a session</span></span>
        </Button>}
      </div>
    </div>
    <div className={"synced-content synced-content-" + view}>
      {view === "week" ? <CalendarWeek days={days} byDay={byDay} colors={colors} colorFor={colorPreferences?.colorFor} selectedKey={selectedKey} onSelectDay={selectDay} onShowMore={openAgenda}
        onCreate={onCreate && (slot => { setSelected(offsetDay(new Date(slot.start), 0)); onCreate(slot); })} /> :
      <div className="synced-grid" role="group" aria-label={period}>
        {days.slice(0, 7).map(day => <div className="synced-weekday" key={day.getDay()}>{weekdayFormat.format(day)}</div>)}
        {days.map(day => {
          const key = dateKey(day), items = byDay.get(key) ?? [];
          const count = items.length;
          const selectedDay = key === selectedKey;
          const label = dayFormat.format(day);
          return <div className="synced-cell" key={key} data-selected={selectedDay || undefined}
            data-outside={day.getMonth() !== month || undefined}>
            <button className="synced-day" type="button" aria-label={`${label}, ${count} ${count === 1 ? "event" : "events"}`}
              aria-current={key === today ? "date" : undefined} aria-pressed={selectedDay}
              ref={selectedDay ? selectedButton : undefined} tabIndex={selectedDay ? 0 : -1}
              aria-controls={titleId + "-agenda"} onClick={() => setSelected(day)}
              onDoubleClick={onCreate ? () => onCreate(calendarSlot(day)) : undefined}
              onKeyDown={event => navigateDay(event, day)}>
              <span className="synced-date">{day.getDate()}</span>
            </button>
            <div className="synced-chips">
              {items.slice(0, 2).map(event => {
                const name = eventLabel(event, day);
                return <button type="button" key={eventKey(event)} className="synced-chip"
                  style={colorPreferences && eventColorStyle(colorPreferences.colorFor(event))}
                  data-color={colors.get(sourceKey(event))} title={name} aria-label={name} aria-haspopup="dialog"
                  tabIndex={selectedDay ? 0 : -1} onClick={() => selectDay(day, event)}>
                  {event.is_recurring && <Icon name="repeat" size={12} />}<span>{event.title || "Untitled event"}</span>
                </button>;
              })}
              {count > 2 && <button className="synced-more" type="button" tabIndex={selectedDay ? 0 : -1}
                aria-label={`Show ${count - 2} more ${count === 3 ? "event" : "events"} for ${label}`}
                aria-controls={titleId + "-agenda"} onClick={() => openAgenda(day)}>+{count - 2}<span> more</span></button>}
            </div>
          </div>;
        })}
      </div>}
      <section id={titleId + "-agenda"} className="synced-agenda" aria-label="Day agenda">
        <div className="synced-agenda-heading"><h3 ref={agendaTitle} tabIndex={-1}>{dayFormat.format(selected)}</h3>
          {onCreate && <IconButton size="sm" label="Schedule a session" icon={<Icon name="plus" size={16} />}
            onClick={scheduleSelectedDay} />}
        </div>
        {failed && <p role="status">Couldn’t refresh synced events. <IconButton size="sm" label="Retry synced events" icon={<Icon name="refresh" size={15} />} onClick={() => setRetry(v => v + 1)} /></p>}
        {!failed && !loaded && <p role="status">Loading calendar…</p>}
        {loaded && !agenda.length && <p className="rd-agenda-empty"><Icon name="calendar" size={15} />No synced events for this day.</p>}
        {agenda.length > 0 && <ul key={selectedKey}>{agenda.map(event => <li key={eventKey(event)} data-color={colors.get(sourceKey(event))}
          style={colorPreferences && eventColorStyle(colorPreferences.colorFor(event))}>
          <time dateTime={event.start}>{eventTime(event, selected)}</time>
          <div className="synced-event-copy"><div className="synced-event-heading"><button type="button" className="synced-event-title" aria-haspopup="dialog"
            aria-label={eventLabel(event)} title={event.is_recurring ? "Recurring event" : undefined} onClick={() => setDetailKey(eventKey(event))}>
            {event.is_recurring && <Icon name="repeat" size={13} />}<strong>{event.title || "Untitled event"}</strong>
          </button>{event === nextMeeting && <span className="synced-up-next">Up next</span>}</div>
            <span className="synced-source rd-agenda-source">
              {event.provider === "coruby" ? <Icon name="calendar" size={13} /> : <CalendarProviderIcon provider={event.provider} />}
              {eventSource(event)}
            </span>
          </div>
          <CalendarEventActions event={event} workspaceScope={scope} onStart={onStart} onEdit={onEdit} onSaved={refreshContext} />
        </li>)}</ul>}
      </section>
    </div>
    {active && detailEvent && <CalendarEventDetails key={detailKey} event={detailEvent} workspaceScope={scope}
      sourceColor={colorPreferences?.colorFor(detailEvent)}
      invitationAccess={invitationAccess?.[detailEvent.connection_id]} onAllowDetails={onAllowDetails} authorizingDisabled={refreshing}
      onClose={() => setDetailKey(null)} onEdit={onEdit} onStart={onStart} onSaved={refreshContext} />}
  </section>;
}
