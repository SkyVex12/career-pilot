import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it } from "vitest";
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
  render(<SyncedCalendar refreshKey={0} />);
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
  const { rerender } = render(<SyncedCalendar refreshKey={0} />);
  await screen.findByText("No synced events for this day.");
  fireEvent.click(screen.getByRole("button", { name: "Next month" }));
  const title = new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric" }).format(next);
  expect(screen.getByRole("heading", { name: title })).toBeVisible();
  refreshed = true;
  rerender(<SyncedCalendar refreshKey={1} />);
  const date = new Intl.DateTimeFormat(undefined, { weekday: "long", month: "long", day: "numeric", year: "numeric" }).format(next);
  fireEvent.click(await screen.findByRole("button", { name: date + ", 1 event" }));
  expect(within(screen.getByRole("region", { name: "Day agenda" })).getByText("Synced planning day")).toBeVisible();
});
