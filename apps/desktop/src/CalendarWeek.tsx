import { eventColorStyle } from "./CalendarSourceColors";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { calendarSlot, dateKey, dayFormat, eventKey, eventLabel, offsetDay, sourceKey, weekdayFormat, type CalendarEvent, type CalendarSlot } from "./calendarEvents";
import { layoutWeekDay, minutesPerDay } from "./calendarWeekLayout";
import { useDataActivity } from "./usePolling";
import { Icon } from "./ui/Icon";
import "./calendarWeek.css";

const dayNumber = new Intl.DateTimeFormat(undefined, { day: "numeric" });
const hourFormat = new Intl.DateTimeFormat(undefined, { hour: "numeric" });
const minuteFormat = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const zoneFormat = new Intl.DateTimeFormat(undefined, { timeZoneName: "shortGeneric" });
const hours = Array.from({ length: 24 }, (_, hour) => ({
  hour, label: hourFormat.format(new Date(2000, 0, 1, hour)),
}));

type WeekProps = {
  days: Date[];
  byDay: Map<string, CalendarEvent[]>;
  selectedKey: string;
  colors?: ReadonlyMap<string, number>;
  colorFor?: (event: CalendarEvent) => string;
  onSelectDay: (day: Date, event?: CalendarEvent) => void;
  onShowMore?: (day: Date) => void;
  onCreate?: (slot: CalendarSlot) => void;
};

const halfHours = Array.from({ length: 48 }, (_, index) => index * 30);

function SlotButtons({ day, selected, onCreate }: { day: Date; selected: boolean; onCreate: (slot: CalendarSlot) => void }) {
  const [focusedMinute, setFocusedMinute] = useState(9 * 60);
  return <div className="calendar-week-slots">
    {halfHours.map(minute => {
      const start = new Date(day.getFullYear(), day.getMonth(), day.getDate(), 0, minute);
      // A local clock can skip a half-hour during a daylight-saving transition.
      const valid = start.getHours() * 60 + start.getMinutes() === minute;
      const label = `Schedule a session on ${dayFormat.format(day)} at ${minuteFormat.format(start)}`;
      return <button key={minute} type="button" title={label} aria-label={label} disabled={!valid}
        tabIndex={selected && focusedMinute === minute ? 0 : -1}
        onFocus={() => setFocusedMinute(minute)} onClick={() => onCreate(calendarSlot(day, minute))}
        onKeyDown={e => {
          const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
          if (!step) return;
          e.preventDefault();
          const choices = Array.from(e.currentTarget.parentElement!.querySelectorAll<HTMLButtonElement>("button:enabled"));
          choices[choices.indexOf(e.currentTarget) + step]?.focus();
        }} />;
    })}
  </div>;
}

function blockStartTime(event: CalendarEvent, day: Date) {
  const start = new Date(Math.max(Date.parse(event.start), day.getTime()));
  return (start.getMinutes() === 0 ? hourFormat : minuteFormat).format(start);
}

function CurrentTime({ days }: { days: Date[] }) {
  const active = useDataActivity();
  const [now, setNow] = useState(() => new Date());
  const start = days[0].getTime(), end = offsetDay(days[6], 1).getTime();
  useEffect(() => {
    if (!active) return;
    const clock = new Date();
    setNow(clock);
    if (clock.getTime() < start || clock.getTime() >= end) return;
    const timer = window.setInterval(() => {
      const value = new Date();
      setNow(value);
      if (value.getTime() >= end) window.clearInterval(timer);
    }, 60000);
    return () => window.clearInterval(timer);
  }, [active, start, end]);
  const column = days.findIndex(day => dateKey(day) === dateKey(now));
  if (!active || column < 0) return null;
  const top = (now.getHours() * 60 + now.getMinutes()) / minutesPerDay * 100;
  return <div aria-hidden="true" className="calendar-week-clock" style={{ top: `${top}%` }}>
    <span style={{ gridColumn: column + 2 }} />
  </div>;
}

export function CalendarWeek({ days, byDay, selectedKey, colors, colorFor, onSelectDay, onShowMore = onSelectDay, onCreate }: WeekProps) {
  const viewport = useRef<HTMLDivElement>(null), hourGrid = useRef<HTMLDivElement>(null);
  const headerViewport = useRef<HTMLDivElement>(null);
  const alignDays = (source: HTMLDivElement, target: HTMLDivElement | null) => {
    if (target && target.scrollLeft !== source.scrollLeft) target.scrollLeft = source.scrollLeft;
  };
  const positioned = useRef<{ week: string; hasTimed: boolean; top: number } | null>(null);
  const layout = useMemo(() => days.map(day => {
    const key = dateKey(day);
    return { key, day, ...layoutWeekDay(day, byDay.get(key) ?? []) };
  }), [days, byDay]);
  const week = layout[0].key;
  const today = dateKey(new Date());
  const timeZone = zoneFormat.formatToParts(layout[0].day).find(part => part.type === "timeZoneName")?.value;

  useLayoutEffect(() => {
    const scroller = viewport.current, grid = hourGrid.current;
    if (!scroller || !grid) return;
    const selected = layout.find(item => item.key === selectedKey);
    const previous = positioned.current;
    const hasTimed = layout.some(item => item.timed.length > 0);
    const entering = previous?.week !== week;
    // A first fetched snapshot can replace the empty-week position. Later refreshes and
    // ordinary day selection preserve the user's scroll.
    if (!entering && previous && (previous.hasTimed || !hasTimed || Math.abs(scroller.scrollTop - previous.top) > 1)) return;
    const starts = selected?.timed.length ? selected.timed : layout.flatMap(day => day.timed);
    const firstMinute = starts.length ? starts.reduce((first, slot) => Math.min(first, slot.startMinute), minutesPerDay) : 8 * 60;
    const firstHour = Math.max(0, Math.floor((firstMinute - (starts.length ? 30 : 0)) / 60));
    scroller.scrollTop = firstHour * grid.offsetHeight / 24;
    positioned.current = { week, hasTimed, top: scroller.scrollTop };
    if (entering && scroller.scrollWidth > scroller.clientWidth) {
      const heading = headerViewport.current?.querySelector<HTMLElement>('[aria-pressed="true"]');
      if (heading) {
        const box = heading.getBoundingClientRect();
        scroller.scrollLeft = (headerViewport.current?.scrollLeft ?? 0) + box.left - scroller.getBoundingClientRect().left - (scroller.clientWidth - box.width) / 2;
        alignDays(scroller, headerViewport.current);
      }
    }
  }, [layout, selectedKey, week]);

  return <section className="calendar-week" aria-label="Week calendar">
    <div className="rd-week-header" ref={headerViewport} onScroll={e => alignDays(e.currentTarget, viewport.current)}>
      <div className="calendar-week-sheet calendar-week-pinned">
        <div className="calendar-week-headings">
          <div className="calendar-week-gutter calendar-week-zone" title={Intl.DateTimeFormat().resolvedOptions().timeZone}><span>{timeZone}</span></div>
          {layout.map(({ key, day, hidden }) => <div key={key} className="calendar-week-heading">
            <button type="button" aria-label={dayFormat.format(day)} aria-pressed={key === selectedKey}
              aria-current={key === today ? "date" : undefined} onClick={() => onSelectDay(day)}>
              <span>{weekdayFormat.format(day)}</span><time dateTime={key}>{dayNumber.format(day)}</time>
            </button>
            {hidden > 0 && <button type="button" className="calendar-week-more"
              aria-label={`Show ${hidden} more ${hidden === 1 ? "event" : "events"} for ${dayFormat.format(day)}`}
              onClick={() => onShowMore(day)}>+{hidden} more</button>}
          </div>)}
        </div>
        <div className="calendar-week-all-day" role="group" aria-label="All-day events">
          <div className="calendar-week-gutter">All day</div>
          {layout.map(({ key, day, allDay }) => <div key={key} className="calendar-week-all-cell" data-date={key}>
            {allDay.map(event => {
              const label = eventLabel(event, day);
              return <button type="button" className="calendar-week-all-event" aria-haspopup="dialog" key={eventKey(event)}
                data-color={colors?.get(sourceKey(event))} style={colorFor && eventColorStyle(colorFor(event))} title={label} aria-label={label} onClick={() => onSelectDay(day, event)}>
                {event.is_recurring && <Icon name="repeat" size={12} />}{event.title || "Untitled event"}
              </button>;
            })}
          </div>)}
        </div>
      </div>
    </div>
    <div className="calendar-week-viewport" ref={viewport} tabIndex={0} role="region" aria-label="Scrollable week timetable"
      onScroll={e => alignDays(e.currentTarget, headerViewport.current)}>
      <div className="calendar-week-sheet">
        <div className="calendar-week-grid" ref={hourGrid}>
          <div className="calendar-week-hours calendar-week-gutter" aria-hidden="true">
            {hours.map(({ hour, label }) => <span key={hour} data-hour={hour}>{label}</span>)}
          </div>
          {layout.map(({ day, key, timed }) => <div className="calendar-week-day" role="group"
            aria-label={dayFormat.format(day)} data-date={key} data-selected={key === selectedKey || undefined} key={key}>
            {onCreate && <SlotButtons day={day} selected={key === selectedKey} onCreate={onCreate} />}
            {timed.map(({ event, startMinute, endMinute, lane, lanes }) => {
              const label = eventLabel(event, day);
              const duration = endMinute - startMinute;
              const compact = duration < 35;
              return <button type="button" className="calendar-week-event" aria-haspopup="dialog" key={eventKey(event)}
                title={label} aria-label={label} data-color={colors?.get(sourceKey(event))}
                data-start-minute={startMinute} data-end-minute={endMinute} data-lane={lane} data-lanes={lanes}
                data-compact={compact || undefined} data-narrow={lanes > 1 && duration <= 60 || undefined} style={{
                  ...(colorFor && eventColorStyle(colorFor(event))),
                  top: `calc(${startMinute / minutesPerDay * 100}% + 1px)`,
                  height: `max(2px, calc(${(endMinute - startMinute) / minutesPerDay * 100}% - 1px))`,
                  insetInlineStart: `calc(${lane / lanes * 100}% + 2px)`, width: `calc(${100 / lanes}% - 3px)`,
                }} onClick={() => onSelectDay(day, event)}>
                <strong>{event.is_recurring && <Icon name="repeat" size={12} />}{event.title || "Untitled event"}</strong>
                {!compact && <span>{blockStartTime(event, day)}</span>}
              </button>;
            })}
          </div>)}
          <CurrentTime days={days} />
        </div>
      </div>
    </div>
  </section>;
}
