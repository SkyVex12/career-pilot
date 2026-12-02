import { eventKey, offsetDay, type CalendarEvent } from "./calendarEvents";

export const minutesPerDay = 24 * 60;

type TimedSlot = {
  event: CalendarEvent;
  startMinute: number;
  endMinute: number;
  lane: number;
  lanes: number;
};

function clockMinute(date: Date) {
  return date.getHours() * 60 + date.getMinutes() + date.getSeconds() / 60;
}

export function layoutWeekDay(day: Date, events: readonly CalendarEvent[]) {
  const startOfDay = offsetDay(day, 0).getTime(), nextDay = offsetDay(day, 1).getTime();
  const allDay: CalendarEvent[] = [];
  const segments: TimedSlot[] = [];
  for (const event of events) {
    if (event.all_day) { allDay.push(event); continue; }
    const start = new Date(event.start), end = new Date(event.end);
    const from = Math.max(start.getTime(), startOfDay), until = Math.min(end.getTime(), nextDay);
    if (!(from < until)) continue;
    const startMinute = from === startOfDay ? 0 : clockMinute(start);
    let endMinute = until === nextDay ? minutesPerDay : clockMinute(end);
    // At the autumn clock change a later instant can have the same or an earlier wall time.
    if (endMinute <= startMinute) endMinute = Math.min(minutesPerDay, startMinute + (until - from) / 60000);
    segments.push({ event, startMinute, endMinute, lane: 0, lanes: 1 });
  }
  segments.sort((a, b) => a.startMinute - b.startMinute || b.endMinute - a.endMinute || eventKey(a.event).localeCompare(eventKey(b.event)));

  // Two lanes keep simultaneous appointments legible in a seven-column desktop window.
  // The day's agenda includes every additional appointment, even in a dense shared calendar.
  const timed: TimedSlot[] = [];
  let groupStart = 0, groupEnd = -1, laneCount = 1, hidden = 0;
  const laneEnds = [-1, -1];
  const finishGroup = () => {
    for (let i = groupStart; i < timed.length; i++) timed[i].lanes = laneCount;
  };
  for (const slot of segments) {
    if (slot.startMinute >= groupEnd) {
      finishGroup();
      groupStart = timed.length;
      laneEnds.fill(-1);
      laneCount = 1;
    }
    groupEnd = Math.max(groupEnd, slot.endMinute);
    const lane = laneEnds.findIndex(end => end <= slot.startMinute);
    if (lane === -1) { hidden++; continue; }
    slot.lane = lane;
    laneCount = Math.max(laneCount, lane + 1);
    laneEnds[lane] = slot.endMinute;
    timed.push(slot);
  }
  finishGroup();
  return { allDay: allDay.slice(0, 2), timed, hidden: hidden + Math.max(0, allDay.length - 2) };
}
