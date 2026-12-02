import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { CalendarWeek } from "../src/CalendarWeek";
import { dateKey, eventTime, type CalendarEvent } from "../src/calendarEvents";

const days = Array.from({ length: 7 }, (_, offset) => new Date(2026, 4, 31 + offset));
const fullDate = new Intl.DateTimeFormat(undefined, { dateStyle: "full" });
function event(instanceId: string, title: string): CalendarEvent {
  return {
    provider: "google", connection_id: "personal", account_label: "Personal",
    calendar_id: "primary", calendar_name: "Work", instance_id: instanceId, title,
    start: new Date(2026, 5, 1, 9).toISOString(), end: new Date(2026, 5, 1, 10).toISOString(),
    all_day: false,
  };
}

it("selects any day of a week that spans two months", () => {
  const onSelectDay = vi.fn();
  const data = { days, byDay: new Map<string, CalendarEvent[]>(), onSelectDay };
  const { rerender } = render(<CalendarWeek {...data} selectedKey={dateKey(days[0])} />);
  const week = within(screen.getByRole("region", { name: "Week calendar" }));
  const dayButtons = week.getAllByRole("button");
  expect(dayButtons.map(button => button.getAttribute("aria-label"))).toEqual(days.map(day => fullDate.format(day)));
  expect(dayButtons[0]).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(dayButtons[6]);
  expect(onSelectDay).toHaveBeenCalledWith(days[6]);
  rerender(<CalendarWeek {...data} selectedKey={dateKey(days[6])} />);
  expect(dayButtons[6]).toHaveAttribute("aria-pressed", "true");
  expect(dayButtons[0]).toHaveAttribute("aria-pressed", "false");
});

it("keeps overlapping events distinct and exposes every entry on a crowded day", async () => {
  const monday = days[1];
  const allDay = { ...event("day", "Team offsite"), all_day: true, start: dateKey(monday), end: dateKey(days[2]) };
  const first = event("same", "Overlapping design review");
  const other = { ...first, connection_id: "secondary", provider: "outlook" as const, account_label: "Operations" };
  const late = { ...event("late", "Overnight support"), end: new Date(2026, 5, 2, 1).toISOString() };
  const byDay = new Map([
    [dateKey(monday), [allDay, first, other, event("fourth", "Project review"), late]],
    [dateKey(days[2]), [late]],
  ]);
  const onSelectDay = vi.fn();
  render(<CalendarWeek days={days} byDay={byDay} selectedKey={dateKey(monday)} onSelectDay={onSelectDay} />);
  const list = within(screen.getByRole("region", { name: fullDate.format(monday) }));
  expect(list.getByText("All day")).toBeVisible();
  expect(list.getAllByText("Overlapping design review")).toHaveLength(2);
  expect(list.getAllByText(eventTime(first, monday))).toHaveLength(2);
  expect(list.getByText("Work · Operations")).toBeVisible();
  fireEvent.click(list.getByRole("button", { name: /Overlapping design review.*Operations/ }));
  expect(onSelectDay).toHaveBeenCalledWith(monday, other);
  const summary = list.getByText("Show 2 more events").closest("summary")!;
  expect(summary.parentElement).not.toHaveAttribute("open");
  expect(list.queryByText("Project review")).not.toBeInTheDocument();
  fireEvent.click(summary);
  expect(summary.parentElement).toHaveAttribute("open");
  expect(await list.findByText("Project review")).toBeVisible();
  expect(list.getByText("Overnight support")).toBeVisible();
  const tuesday = within(screen.getByRole("region", { name: fullDate.format(days[2]) }));
  expect(tuesday.getByText(eventTime(late, days[2]))).toBeVisible();
  expect(tuesday.queryByText("Team offsite")).not.toBeInTheDocument();
});

it("mounts overflow event buttons only while a busy day is expanded", async () => {
  const monday = days[1];
  const events = Array.from({ length: 200 }, (_, i) => event(String(i), `Meeting ${i + 1}`));
  const onSelectDay = vi.fn();
  render(<CalendarWeek days={days} byDay={new Map([[dateKey(monday), events]])}
    selectedKey={dateKey(monday)} onSelectDay={onSelectDay} />);
  const day = screen.getByRole("region", { name: fullDate.format(monday) });
  const summary = within(day).getByText("Show 197 more events").closest("summary")!;
  const buttons = () => day.querySelectorAll("li button");
  expect(buttons()).toHaveLength(3);
  fireEvent.click(summary);
  await waitFor(() => expect(buttons()).toHaveLength(200));
  fireEvent.click(buttons()[199]);
  expect(onSelectDay).toHaveBeenCalledWith(monday, events[199]);
  fireEvent.click(summary);
  await waitFor(() => expect(buttons()).toHaveLength(3));
  expect(summary.parentElement).not.toHaveAttribute("open");
});
