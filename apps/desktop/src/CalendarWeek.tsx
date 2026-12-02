import { useId, useState } from "react";
import { dateKey, eventKey, eventTime, type CalendarEvent } from "./calendarEvents";
import "./calendarWeek.css";

const weekday = new Intl.DateTimeFormat(undefined, { weekday: "short" });
const monthDay = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const fullDate = new Intl.DateTimeFormat(undefined, { dateStyle: "full" });
const visibleEvents = 3;

type WeekProps = {
  days: Date[];
  byDay: Map<string, CalendarEvent[]>;
  selectedKey: string;
  onSelectDay: (day: Date, event?: CalendarEvent) => void;
};

type DayEventsProps = { day: Date; events: CalendarEvent[]; onSelectDay: WeekProps["onSelectDay"] };

function WeekEvents({ day, events, onSelectDay }: DayEventsProps) {
  return <ul className="calendar-week-events" role="list">
    {events.map(event => <li key={eventKey(event)}>
      <button type="button" className="calendar-week-open-event" onClick={() => onSelectDay(day, event)}>
        <span className="calendar-week-time">{eventTime(event, day)}</span>
        <span className="calendar-week-event">
          <strong>{event.title || "Untitled event"}</strong>
          <span>{[event.calendar_name, event.account_label || (event.provider === "google" ? "Google" : "Outlook")].filter(Boolean).join(" · ")}</span>
        </span>
      </button>
    </li>)}
  </ul>;
}

function MoreWeekEvents({ day, events, onSelectDay }: DayEventsProps) {
  const [open, setOpen] = useState(false);
  const remaining = events.length - visibleEvents;
  return <details className="calendar-week-more" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>
      <span className="calendar-week-expand">Show {remaining} more {remaining === 1 ? "event" : "events"}</span>
      <span className="calendar-week-collapse">Show fewer events</span>
    </summary>
    {open && <WeekEvents day={day} events={events.slice(visibleEvents)} onSelectDay={onSelectDay} />}
  </details>;
}

export function CalendarWeek({ days, byDay, selectedKey, onSelectDay }: WeekProps) {
  const id = useId();
  const today = dateKey(new Date());
  return <section className="calendar-week" aria-label="Week calendar">
    <div className="calendar-week-days">
      {days.map(day => {
        const key = dateKey(day);
        const events = byDay.get(key) ?? [];
        return <section className="calendar-week-day" key={key} aria-labelledby={id + key}>
          <h3 className="calendar-week-heading">
            <button type="button" id={id + key} onClick={() => onSelectDay(day)}
              aria-label={fullDate.format(day)} aria-current={key === today ? "date" : undefined}
              aria-pressed={key === selectedKey}>
              <span>{weekday.format(day)}</span>
              <time dateTime={key}>{monthDay.format(day)}</time>
            </button>
          </h3>
          <div className="calendar-week-list">
            {events.length === 0 ? <p className="calendar-week-empty">No events</p>
              : <WeekEvents day={day} onSelectDay={onSelectDay} events={events.slice(0, visibleEvents)} />}
            {events.length > visibleEvents && <MoreWeekEvents day={day} events={events} onSelectDay={onSelectDay} />}
          </div>
        </section>;
      })}
    </div>
  </section>;
}
