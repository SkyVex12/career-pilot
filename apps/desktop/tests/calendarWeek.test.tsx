import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { CalendarWeek } from "../src/CalendarWeek";
import { dateKey, eventsByDay, sourceKey, type CalendarEvent } from "../src/calendarEvents";

const days = Array.from({ length: 7 }, (_, offset) => new Date(2026, 4, 31 + offset));
const fullDate = new Intl.DateTimeFormat(undefined, { dateStyle: "full" });
const monday = days[1], tuesday = days[2];

function at(day: Date, hour: number, minute = 0) {
  return new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour, minute).toISOString();
}

function event(instanceId: string, title: string, start = at(monday, 9), end = at(monday, 10)): CalendarEvent {
  return {
    provider: "google", connection_id: "personal", account_label: "Personal",
    calendar_id: "primary", calendar_name: "Work", instance_id: instanceId, title, start, end, all_day: false,
  };
}

function dayColumn(day: Date) {
  return within(screen.getByRole("region", { name: "Week calendar" })).getByRole("group", { name: fullDate.format(day) });
}

function expectMinutes(block: HTMLElement, start: number, end: number) {
  expect(block).toHaveAttribute("data-start-minute", String(start));
  expect(block).toHaveAttribute("data-end-minute", String(end));
  const top = Number.parseFloat(block.style.top.match(/[\d.]+(?=%)/)?.[0] ?? "");
  const height = Number.parseFloat(block.style.height.match(/[\d.]+(?=%)/)?.[0] ?? "");
  expect(top).toBeCloseTo(start / 1440 * 100, 3);
  expect(height).toBeCloseTo((end - start) / 1440 * 100, 3);
}

it("aligns seven dated time columns with selectable headers across a month boundary", () => {
  const onSelectDay = vi.fn();
  const data = { days, byDay: eventsByDay([], days), onSelectDay };
  const { rerender } = render(<CalendarWeek {...data} selectedKey={dateKey(days[0])} />);
  const week = within(screen.getByRole("region", { name: "Week calendar" }));
  const columns = days.map(dayColumn);
  expect(columns.map(column => column.dataset.date)).toEqual(days.map(dateKey));
  expect(Array.from(columns[0].parentElement!.children).filter(child => columns.includes(child as HTMLElement))).toEqual(columns);
  const hourLabels = columns[0].parentElement!.querySelectorAll<HTMLElement>("[data-hour]");
  expect(Array.from(hourLabels, label => Number(label.dataset.hour))).toEqual(Array.from({ length: 24 }, (_, hour) => hour));
  const headers = days.map(day => week.getByRole("button", { name: fullDate.format(day) }));
  expect(headers[0]).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(headers[6]);
  expect(onSelectDay).toHaveBeenCalledWith(days[6]);
  rerender(<CalendarWeek {...data} selectedKey={dateKey(days[6])} />);
  expect(headers[6]).toHaveAttribute("aria-pressed", "true");
  expect(headers[0]).toHaveAttribute("aria-pressed", "false");
});

it("places partial-hour events at their local time, splits overlaps and reuses the full column afterward", () => {
  const first = { ...event("same", "Design review", at(monday, 9, 15), at(monday, 10, 30)), is_recurring: true };
  const other = { ...first, provider: "outlook" as const, connection_id: "secondary", account_label: "Operations",
    start: at(monday, 9, 45), end: at(monday, 10, 15), is_recurring: false };
  const next = event("next", "Handoff", at(monday, 10, 30), at(monday, 11, 15));
  const onSelectDay = vi.fn();
  const colors = new Map([[sourceKey(first), 2], [sourceKey(other), 4]]);
  render(<CalendarWeek days={days} byDay={eventsByDay([first, other, next], days)} colors={colors}
    selectedKey={dateKey(monday)} onSelectDay={onSelectDay} />);
  const column = within(dayColumn(monday));
  const personal = column.getByRole("button", { name: /Design review.*Personal/ });
  const operations = column.getByRole("button", { name: /Design review.*Operations/ });
  const handoff = column.getByRole("button", { name: /Handoff/ });
  expect(personal).toHaveAccessibleName(/Design review · Recurring event/);
  expect(personal).toHaveAttribute("title", expect.stringContaining("Recurring event"));
  expect(personal.querySelector("svg")).toBeVisible();
  expect(operations).not.toHaveAccessibleName(/Recurring/);
  expect(handoff.querySelector("svg")).toBeNull();
  expectMinutes(personal, 555, 630);
  expectMinutes(operations, 585, 615);
  expectMinutes(handoff, 630, 675);
  expect(personal).toHaveAttribute("data-lanes", "2");
  expect(operations).toHaveAttribute("data-lanes", "2");
  expect([personal.dataset.lane, operations.dataset.lane].sort()).toEqual(["0", "1"]);
  expect(handoff).toHaveAttribute("data-lanes", "1");
  expect(handoff).toHaveAttribute("data-lane", "0");
  expect(personal.style.insetInlineStart).not.toBe(operations.style.insetInlineStart);
  expect(personal.style.width).toContain("50%");
  expect(operations.style.width).toContain("50%");
  expect(handoff.style.width).toContain("100%");
  expect(personal).toHaveAttribute("data-color", "2");
  expect(operations).toHaveAttribute("data-color", "4");
  fireEvent.click(operations);
  expect(onSelectDay).toHaveBeenCalledWith(monday, other);
});

it("clips overnight events to local midnight and keeps all-day dates out of the timed columns", () => {
  const overnight = event("shift", "Overnight support", at(monday, 23, 15), at(tuesday, 1, 30));
  const midnight = event("midnight", "Evening shift", at(tuesday, 22), at(days[3], 0));
  const offsite = { ...event("offsite", "Team offsite"), all_day: true, is_recurring: true, start: dateKey(monday), end: dateKey(days[3]) };
  const onSelectDay = vi.fn();
  render(<CalendarWeek days={days} byDay={eventsByDay([overnight, midnight, offsite], days)}
    selectedKey={dateKey(monday)} onSelectDay={onSelectDay} />);
  const first = within(dayColumn(monday));
  const second = within(dayColumn(tuesday));
  expectMinutes(first.getByRole("button", { name: /Overnight support/ }), 1395, 1440);
  const continuation = second.getByRole("button", { name: /Overnight support/ });
  expectMinutes(continuation, 0, 90);
  fireEvent.click(continuation);
  expect(onSelectDay).toHaveBeenCalledWith(tuesday, overnight);
  expectMinutes(second.getByRole("button", { name: /Evening shift/ }), 1320, 1440);
  expect(within(dayColumn(days[3])).queryByRole("button", { name: /Evening shift/ })).toBeNull();
  expect(first.queryByRole("button", { name: /Team offsite/ })).toBeNull();
  expect(second.queryByRole("button", { name: /Team offsite/ })).toBeNull();
  const allDay = screen.getByRole("group", { name: "All-day events" });
  const allDayOccurrences = within(allDay).getAllByRole("button", { name: /Team offsite · Recurring event/ });
  expect(allDayOccurrences).toHaveLength(2);
  expect(allDayOccurrences[0].querySelector("svg")).toBeVisible();
  const tuesdayCell = allDay.querySelector<HTMLElement>(`[data-date="${dateKey(tuesday)}"]`)!;
  fireEvent.click(within(tuesdayCell).getByRole("button", { name: /Team offsite/ }));
  expect(onSelectDay).toHaveBeenCalledWith(tuesday, offsite);
});

it("keeps a crowded time slot bounded and opens the complete agenda for the same day", () => {
  const events = Array.from({ length: 200 }, (_, index) => event(String(index), `Meeting ${index + 1}`));
  const allDay = Array.from({ length: 5 }, (_, index) => ({
    ...event(`offsite-${index}`, `Offsite ${index + 1}`), all_day: true, start: dateKey(monday), end: dateKey(tuesday),
  }));
  const onSelectDay = vi.fn();
  render(<CalendarWeek days={days} byDay={eventsByDay([...events, ...allDay], days)}
    selectedKey={dateKey(monday)} onSelectDay={onSelectDay} />);
  const column = within(dayColumn(monday));
  expect(column.getAllByRole("button", { name: /Meeting \d+/ })).toHaveLength(2);
  const band = within(screen.getByRole("group", { name: "All-day events" }));
  expect(band.getAllByRole("button", { name: /Offsite \d+/ })).toHaveLength(2);
  const more = screen.getByRole("button", { name: `Show 201 more events for ${fullDate.format(monday)}` });
  fireEvent.click(more);
  expect(onSelectDay).toHaveBeenCalledWith(monday);
});
