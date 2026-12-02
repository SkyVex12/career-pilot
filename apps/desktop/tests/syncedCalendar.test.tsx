import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { SyncedCalendar } from "../src/SyncedCalendar";
import { ipc } from "./ipc";

function localDay(offset = 0, hour = 0) {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset, hour);
}
function plainDate(date: Date) {
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("-");
}
const event = {
  provider: "google", calendar_id: "primary", calendar_name: "Work", connection_id: "first",
  account_label: "Work account", instance_id: "review", title: "Design review",
};

it("combines selected accounts in the day agenda and respects exclusive end dates", async () => {
  ipc.api("GET", /^\/calendars\/events$/, () => ({ items: [
    { ...event, start: localDay(0, 10).toISOString(), end: localDay(0, 11).toISOString(), all_day: false },
    { ...event, connection_id: "second", account_label: "Personal account", calendar_name: "Family", title: "School break",
      start: plainDate(localDay()), end: plainDate(localDay(1)), all_day: true },
    { ...event, instance_id: "overnight", title: "Overnight support", start: localDay(-1, 21).toISOString(),
      end: localDay().toISOString(), all_day: false },
  ] }));
  render(<SyncedCalendar refreshKey={0} onRefresh={vi.fn()} refreshing={false} />);
  const agenda = within(screen.getByRole("region", { name: "Day agenda" }));
  expect(await agenda.findByText("Design review")).toBeVisible();
  expect(agenda.getByText("Family · Personal account")).toBeVisible();
  expect(agenda.getByText("All day")).toBeVisible();
  expect(agenda.queryByText("Overnight support")).not.toBeInTheDocument();
  fireEvent.keyDown(document.querySelector('[aria-current="date"]')!, { key: "ArrowRight" });
  expect(agenda.queryByText("School break")).not.toBeInTheDocument();
  expect(agenda.getByText("No synced events for this day.")).toBeVisible();
});

it("refreshes the events after sync while retaining the selected month", async () => {
  let refreshed = false;
  const next = localDay();
  next.setDate(1);
  next.setMonth(next.getMonth() + 1);
  ipc.api("GET", /^\/calendars\/events$/, () => ({ items: refreshed ? [{
    ...event, title: "Synced planning day", all_day: true, start: plainDate(next),
    end: plainDate(new Date(next.getFullYear(), next.getMonth(), 2)),
  }] : [] }));
  const onRefresh = vi.fn();
  const { rerender } = render(<SyncedCalendar refreshKey={0} onRefresh={onRefresh} refreshing={false} />);
  await screen.findByText("No synced events for this day.");
  fireEvent.click(screen.getByRole("button", { name: "Next month" }));
  const title = new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric" }).format(next);
  expect(screen.getByRole("heading", { name: title })).toBeVisible();
  const refresh = screen.getByRole("button", { name: "Refresh calendar" });
  const today = screen.getByRole("button", { name: "Today" });
  const buttons = Array.from(screen.getAllByRole("button"));
  expect(buttons[buttons.indexOf(today) - 1]).toBe(refresh);
  fireEvent.click(refresh);
  expect(onRefresh).toHaveBeenCalledTimes(1);
  rerender(<SyncedCalendar refreshKey={0} onRefresh={onRefresh} refreshing />);
  expect(refresh).toBeDisabled();
  fireEvent.click(refresh);
  expect(onRefresh).toHaveBeenCalledTimes(1);
  refreshed = true;
  rerender(<SyncedCalendar refreshKey={1} onRefresh={onRefresh} refreshing={false} />);
  const date = new Intl.DateTimeFormat(undefined, { weekday: "long", month: "long", day: "numeric", year: "numeric" }).format(next);
  fireEvent.click(await screen.findByRole("button", { name: date + ", 1 event" }));
  expect(within(screen.getByRole("region", { name: "Day agenda" })).getByText("Synced planning day")).toBeVisible();
});

it("keeps the selected date across views and focuses the exact agenda entry opened from a crowded week", async () => {
  // Pick a day inside the current month so the month cell always exists, including on month boundaries.
  const day = localDay();
  day.setDate(day.getDate() === 15 ? 16 : 15);
  const at = (hour: number) => new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour).toISOString();
  const work = { ...event, instance_id: "overlap", title: "Parallel review", start: at(9), end: at(10), all_day: false };
  const personal = { ...work, connection_id: "second", account_label: "Personal account" };
  const third = { ...work, instance_id: "lunch", title: "Lunch", start: at(12), end: at(13) };
  const fourth = { ...work, instance_id: "wrap", title: "Wrap-up", start: at(16), end: at(17) };
  ipc.api("GET", /^\/calendars\/events$/, () => ({ items: [work, personal, third, fourth] }));
  render(<SyncedCalendar refreshKey={0} onRefresh={vi.fn()} refreshing={false} />);
  const date = new Intl.DateTimeFormat(undefined, { weekday: "long", month: "long", day: "numeric", year: "numeric" });
  const label = date.format(day);
  const dayCell = await screen.findByRole("button", { name: label + ", 4 events" });
  expect(dayCell).toHaveTextContent("+2 more");
  fireEvent.click(within(dayCell).getByText(/\+2/));
  const agenda = within(screen.getByRole("region", { name: "Day agenda" }));
  expect(agenda.getByRole("heading", { name: label })).toHaveFocus();
  expect(agenda.getAllByRole("listitem")).toHaveLength(4);

  fireEvent.click(screen.getByRole("button", { name: "Week" }));
  expect(agenda.getByRole("heading", { name: label })).toBeVisible();
  const week = within(screen.getByRole("region", { name: "Week calendar" }));
  expect(week.getByRole("button", { name: label })).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(screen.getByRole("button", { name: "Next week" }));
  const next = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 7);
  expect(agenda.getByRole("heading", { name: date.format(next) })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Previous week" }));
  expect(agenda.getByRole("heading", { name: label })).toBeVisible();

  fireEvent.click(week.getByRole("button", { name: /Parallel review.*Personal account/ }));
  const personalRow = agenda.getByText("Work · Personal account").closest("li");
  expect(personalRow).toHaveFocus();
  expect(personalRow).toHaveTextContent("Parallel review");
  fireEvent.click(screen.getByRole("button", { name: "Month" }));
  expect(screen.getByRole("button", { name: label + ", 4 events" })).toHaveAttribute("aria-pressed", "true");
});
