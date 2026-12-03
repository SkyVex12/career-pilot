import type { CalendarCallContext } from "./CalendarEventActions";

export const calendarChangedEvent = "copilot:calendar-changed";
export const calendarPreferencesChangedEvent = "copilot:calendar-preferences-changed";
export function notifyCalendarPreferencesChanged(accountScope: string) {
  window.dispatchEvent(new CustomEvent(calendarPreferencesChangedEvent, { detail: { accountScope } }));
}

export function notifyCalendarChanged(focusDate?: string) {
  window.dispatchEvent(new CustomEvent(calendarChangedEvent, { detail: { focusDate } }));
}

export type CalendarEvent = {
  has_attachments?: boolean;
  provider: "google" | "outlook" | "coruby";
  connection_id: string;
  account_label: string;
  calendar_id: string;
  calendar_name: string;
  instance_id: string;
  title: string;
  start: string;
  end: string;
  all_day: boolean;
  is_recurring?: boolean | null;
  supports_series_setup?: boolean;
  setup_version?: string;
  call_context?: CalendarCallContext | null;
};

export const monthFormat = new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric" });
export const dayFormat = new Intl.DateTimeFormat(undefined, { weekday: "long", month: "long", day: "numeric", year: "numeric" });
export const weekdayFormat = new Intl.DateTimeFormat(undefined, { weekday: "short" });
const timeFormat = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

export type CalendarSlot = { start: string; end: string };

export function calendarSlot(day: Date, minute = 9 * 60): CalendarSlot {
  const start = new Date(day.getFullYear(), day.getMonth(), day.getDate(), 0, minute);
  return { start: start.toISOString(), end: new Date(start.getTime() + 30 * 60000).toISOString() };
}

export function eventSource(event: CalendarEvent) {
  if (event.provider === "coruby") return "CoRuby calendar";
  const account = event.account_label || (event.provider === "google" ? "Google" : "Outlook");
  return [event.calendar_name, account].filter(Boolean).join(" · ");
}

export function dateKey(date: Date) {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

export function offsetDay(date: Date, days: number) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
}

export function eventTime(event: CalendarEvent, day: Date) {
  if (event.all_day) return "All day";
  const start = new Date(event.start), end = new Date(event.end);
  const startDay = dateKey(start), endDay = dateKey(end), selected = dateKey(day);
  if (startDay < selected && endDay > selected) return "Continues all day";
  if (startDay < selected) return `Until ${timeFormat.format(end)}`;
  if (endDay > selected) return `From ${timeFormat.format(start)}`;
  return `${timeFormat.format(start)} – ${timeFormat.format(end)}`;
}

export function eventLabel(event: CalendarEvent, day?: Date) {
  const parts = [event.title || "Untitled event"];
  if (event.is_recurring) parts.push("Recurring event");
  if (day) {
    parts.push(eventTime(event, day), dayFormat.format(day), eventSource(event));
  }
  return parts.filter(Boolean).join(" · ");
}

export function eventKey(event: CalendarEvent) {
  return JSON.stringify([event.connection_id, event.calendar_id, event.instance_id]);
}

export function sourceKey(event: CalendarEvent) {
  return JSON.stringify([event.connection_id, event.calendar_id]);
}

export function eventsByDay(events: CalendarEvent[], days: Date[]) {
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
