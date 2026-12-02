import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { request as api } from "./api";
import { useDataActivity } from "./usePolling";
import "./syncedCalendar.css";

type CalendarEvent = {
  provider: "google" | "outlook";
  connection_id: string;
  account_label: string;
  calendar_id: string;
  calendar_name: string;
  instance_id: string;
  title: string;
  start: string;
  end: string;
  all_day: boolean;
};

const monthFormat = new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric" });
const dayFormat = new Intl.DateTimeFormat(undefined, { weekday: "long", month: "long", day: "numeric", year: "numeric" });
const weekdayFormat = new Intl.DateTimeFormat(undefined, { weekday: "short" });
const timeFormat = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

function dateKey(date: Date) {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

function offsetDay(date: Date, days: number) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
}

function eventTime(event: CalendarEvent, day: Date) {
  if (event.all_day) return "All day";
  const start = new Date(event.start), end = new Date(event.end);
  const startDay = dateKey(start), endDay = dateKey(end), selected = dateKey(day);
  if (startDay < selected && endDay > selected) return "Continues all day";
  if (startDay < selected) return `Until ${timeFormat.format(end)}`;
  if (endDay > selected) return `From ${timeFormat.format(start)}`;
  return `${timeFormat.format(start)} – ${timeFormat.format(end)}`;
}

function eventKey(event: CalendarEvent) {
  return JSON.stringify([event.connection_id, event.calendar_id, event.instance_id]);
}

function sourceKey(event: CalendarEvent) {
  return JSON.stringify([event.connection_id, event.calendar_id]);
}

function eventsByDay(events: CalendarEvent[], days: Date[]) {
  const result = new Map(days.map(day => [dateKey(day), [] as CalendarEvent[]]));
  const first = days[0], last = days[days.length - 1];
  for (const event of events) {
    // All-day dates are already calendar-local. Timed intervals use local days and an exclusive end.
    const start = event.all_day ? new Date(event.start.slice(0, 10) + "T00:00:00") : new Date(event.start);
    const end = event.all_day ? new Date(event.end.slice(0, 10) + "T00:00:00") : new Date(event.end);
    if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || end < start) continue;
    const finalDay = new Date(Math.max(start.getTime(), end.getTime() - 1));
    let day = start < first ? first : offsetDay(start, 0);
    while (day <= last && day <= finalDay) {
      result.get(dateKey(day))?.push(event);
      day = offsetDay(day, 1);
    }
  }
  for (const items of result.values()) {
    items.sort((a, b) => Number(b.all_day) - Number(a.all_day) || a.start.localeCompare(b.start) || a.title.localeCompare(b.title));
  }
  return result;
}

export function SyncedCalendar({ refreshKey }: { refreshKey: number }) {
  const active = useDataActivity();
  const titleId = useId();
  const [selected, setSelected] = useState(() => offsetDay(new Date(), 0));
  const selectedButton = useRef<HTMLButtonElement>(null);
  const followFocus = useRef(false);
  const [events, setEvents] = useState<CalendarEvent[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!active) return;
    let current = true;
    setFailed(false);
    void api<{ items: CalendarEvent[] }>("GET", "/calendars/events", undefined, { refresh: true }).then(response => {
      if (current) { setEvents(response.items); setLoaded(true); }
    }).catch(() => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [active, refreshKey, retry]);

  const year = selected.getFullYear(), month = selected.getMonth();
  const days = useMemo(() => {
    const first = new Date(year, month, 1);
    const offset = first.getDay();
    const count = Math.ceil((offset + new Date(year, month + 1, 0).getDate()) / 7) * 7;
    return Array.from({ length: count }, (_, i) => offsetDay(first, i - offset));
  }, [year, month]);
  const byDay = useMemo(() => eventsByDay(events, days), [events, days]);
  const colors = useMemo(() => {
    const sources = Array.from(new Set(events.map(sourceKey))).sort();
    return new Map(sources.map((key, index) => [key, index % 5]));
  }, [events]);
  const today = dateKey(new Date()), selectedKey = dateKey(selected);
  const agenda = byDay.get(selectedKey) ?? [];
  useEffect(() => {
    if (followFocus.current) {
      selectedButton.current?.focus();
      followFocus.current = false;
    }
  }, [selected]);
  function changeMonth(delta: number) {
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
      <h2 id={titleId}>{monthFormat.format(selected)}</h2>
      <div className="synced-nav">
        <button type="button" onClick={() => setSelected(offsetDay(new Date(), 0))}>Today</button>
        <button type="button" className="synced-arrow" aria-label="Previous month" onClick={() => changeMonth(-1)}><i aria-hidden="true" /></button>
        <button type="button" className="synced-arrow" aria-label="Next month" onClick={() => changeMonth(1)}><i aria-hidden="true" /></button>
      </div>
    </div>
    <div className="synced-content">
      <div className="synced-grid" role="group" aria-label={monthFormat.format(selected)}>
        {days.slice(0, 7).map(day => <div className="synced-weekday" key={day.getDay()}>{weekdayFormat.format(day)}</div>)}
        {days.map(day => {
          const key = dateKey(day), items = byDay.get(key) ?? [];
          const count = items.length;
          return <button type="button" className="synced-cell" key={key}
            aria-label={`${dayFormat.format(day)}, ${count} ${count === 1 ? "event" : "events"}`}
            aria-current={key === today ? "date" : undefined} aria-pressed={key === selectedKey}
            ref={key === selectedKey ? selectedButton : undefined} tabIndex={key === selectedKey ? 0 : -1}
            data-outside={day.getMonth() !== month || undefined} onClick={() => setSelected(day)}
            onKeyDown={event => navigateDay(event, day)}>
            <span className="synced-date">{day.getDate()}</span>
            <span className="synced-chips" aria-hidden="true">
              {items.slice(0, 2).map(event => <span key={eventKey(event)} className="synced-chip" data-color={colors.get(sourceKey(event))}>{event.title || "Untitled event"}</span>)}
              {count > 2 && <span className="synced-more">+{count - 2}</span>}
            </span>
          </button>;
        })}
      </div>
      <section className="synced-agenda" aria-label="Day agenda">
        <h3>{dayFormat.format(selected)}</h3>
        {failed && <p role="status">Couldn’t refresh synced events. <button className="synced-retry" type="button" onClick={() => setRetry(v => v + 1)}>Try again</button></p>}
        {!failed && !loaded && <p role="status">Loading calendar…</p>}
        {loaded && !agenda.length && <p>No synced events for this day.</p>}
        {agenda.length > 0 && <ul>{agenda.map(event => <li key={eventKey(event)} data-color={colors.get(sourceKey(event))}>
          <time dateTime={event.start}>{eventTime(event, selected)}</time>
          <div><strong>{event.title || "Untitled event"}</strong>
            <span>{event.calendar_name} · {event.account_label || (event.provider === "google" ? "Google" : "Outlook")}</span>
          </div>
        </li>)}</ul>}
      </section>
    </div>
  </section>;
}
