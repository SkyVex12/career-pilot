import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { MeetingPreparation } from "../src/MeetingPreparation";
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

it("schedules a CoRuby call from a day or a half-hour slot without a connected provider", async () => {
  const onCreate = vi.fn();
  ipc.api("GET", /^\/calendars\/events$/, () => ({ items: [] }));
  render(<SyncedCalendar refreshKey={0} onRefresh={vi.fn()} refreshing={false} onCreate={onCreate} />);
  const user = userEvent.setup();
  const day = localDay(), label = new Intl.DateTimeFormat(undefined, { dateStyle: "full" }).format(day);
  const expected = (hour: number, minute: number) => {
    const start = localDay(0, hour);
    start.setMinutes(minute);
    return { start: start.toISOString(), end: new Date(start.getTime() + 30 * 60000).toISOString() };
  };
  await user.click(screen.getByRole("button", { name: "Schedule a session" }));
  expect(onCreate).toHaveBeenLastCalledWith(expected(9, 0));
  await user.dblClick(screen.getByRole("button", { name: label + ", 0 events" }));
  expect(onCreate).toHaveBeenCalledTimes(2);
  await user.click(screen.getByRole("button", { name: "Week" }));
  const choices = within(screen.getByRole("group", { name: label }));
  const halfHour = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
  const slot = (hour: number, minute: number) => choices.getByRole("button", {
    name: "Schedule a session on " + label + " at " + halfHour.format(new Date(expected(hour, minute).start)),
  });
  await user.click(slot(13, 30));
  expect(onCreate).toHaveBeenLastCalledWith(expected(13, 30));
  await user.keyboard("{ArrowDown}{Enter}");
  expect(onCreate).toHaveBeenLastCalledWith(expected(14, 0));
  expect(ipc.apiCalls("POST")).toHaveLength(0);
});

it("combines selected accounts in the day agenda and respects exclusive end dates", async () => {
  ipc.api("GET", /^\/calendars\/events$/, () => ({ items: [
    { ...event, start: localDay(0, 10).toISOString(), end: localDay(0, 11).toISOString(), all_day: false, is_recurring: true },
    { ...event, connection_id: "second", account_label: "Personal account", calendar_name: "Family", title: "School break",
      start: plainDate(localDay()), end: plainDate(localDay(1)), all_day: true },
    { ...event, instance_id: "overnight", title: "Overnight support", start: localDay(-1, 21).toISOString(),
      end: localDay().toISOString(), all_day: false },
  ] }));
  render(<SyncedCalendar refreshKey={0} onRefresh={vi.fn()} refreshing={false} />);
  const agenda = within(screen.getByRole("region", { name: "Day agenda" }));
  expect(await agenda.findByText("Design review")).toBeVisible();
  const monthName = new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric" }).format(localDay());
  const month = within(screen.getByRole("group", { name: monthName }));
  const recurringChip = month.getByRole("button", { name: /Design review · Recurring event/ });
  expect(recurringChip).toHaveAttribute("title", expect.stringContaining("Recurring event"));
  expect(recurringChip.querySelector("svg")).toBeVisible();
  expect(agenda.getByRole("button", { name: "Design review · Recurring event" })).toHaveAttribute("title", "Recurring event");
  expect(month.getByRole("button", { name: /School break/ })).not.toHaveAccessibleName(/Recurring/);
  expect(agenda.getByRole("button", { name: "School break" }).querySelector("svg")).toBeNull();
  expect(agenda.getByText("Family · Personal account")).toBeVisible();
  expect(agenda.getByText("All day")).toBeVisible();
  expect(agenda.queryByText("Overnight support")).not.toBeInTheDocument();
  fireEvent.keyDown(document.querySelector('[aria-current="date"]')!, { key: "ArrowRight" });
  expect(agenda.queryByText("School break")).not.toBeInTheDocument();
  expect(agenda.getByText("No synced events for this day.")).toBeVisible();
});

it("marks one upcoming timed meeting and advances at its start, local midnight, and foreground", async () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date(2026, 11, 3, 22, 59));
    const timed = (provider: string, title: string, day: number, hour: number) => ({
      ...event, provider, title, instance_id: title, all_day: false,
      start: localDay(day, hour).toISOString(), end: localDay(day, hour + 1).toISOString(),
    });
    const items = [
      timed("outlook", "Past", 0, 19), timed("google", "Second", 0, 23),
      timed("coruby", "First", 0, 23), timed("outlook", "Tomorrow", 1, 1),
      { ...event, instance_id: "all-day", title: "All day today", all_day: true, start: plainDate(localDay()), end: plainDate(localDay(1)) },
    ];
    ipc.api("GET", /^\/calendars\/events$/, () => ({ items }));
    await act(async () => { render(<SyncedCalendar refreshKey={0} onRefresh={vi.fn()} refreshing={false} />); });
    const badge = () => screen.queryByText("Up next");
    expect(badge()?.closest("li")).toHaveTextContent("First");
    expect(screen.getAllByText("Up next")).toHaveLength(1);
    await act(async () => { vi.advanceTimersByTime(60_000); });
    expect(badge()).toBeNull();
    await act(async () => { vi.advanceTimersByTime(3_600_000); });
    expect(badge()?.closest("li")).toHaveTextContent("Tomorrow");
    vi.setSystemTime(new Date(2026, 11, 4, 1, 1));
    act(() => fireEvent.focus(window));
    expect(badge()).toBeNull();
  } finally { vi.useRealTimers(); }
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
  const dateNavigation = within(screen.getByRole("group", { name: "Date navigation" }));
  expect(dateNavigation.getAllByRole("button")).toEqual(["Previous month", "Today", "Next month"].map(name =>
    dateNavigation.getByRole("button", { name }),
  ));
  expect(dateNavigation.queryByRole("button", { name: "Refresh calendar" })).toBeNull();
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

function outlookEvents() {
  const primary = { ...event, provider: "outlook", connection_id: "office", account_label: "Office",
    start: localDay(0, 10).toISOString(), end: localDay(0, 11).toISOString(), all_day: false };
  const shared = { ...primary, calendar_id: "shared", calendar_name: "Team calendar", instance_id: "standup", title: "Team standup" };
  return { primary, shared };
}

it("shows newly selected shared Outlook events during cooldown without refreshing either account again", async () => {
  const next = new Date(Date.now() + 300_000).toISOString();
  let lastSync: string | null = null;
  let selected = ["primary"];
  const personalLastSync = new Date(Date.now() - 600_000).toISOString();
  let personalNextSync: string | null = next;
  let finishSelection!: () => void;
  const account = {
    provider: "outlook", connected: true, available: true, status: "active",
    calendars: [{ id: "primary", name: "My calendar" }, { id: "shared", name: "Team calendar" }],
  };
  ipc.api("GET", /^\/calendars$/, () => ({ items: [
    { ...account, connection_id: "office", account_label: "Office", selected_calendars: selected,
      last_sync_at: lastSync, next_sync_at: lastSync ? next : null },
    { ...account, connection_id: "personal", account_label: "Personal", selected_calendars: ["primary"],
      last_sync_at: personalLastSync, next_sync_at: personalNextSync },
  ] }));
  ipc.api("GET", /^\/meeting-preparation$/, () => ({ connections: [], items: [] }));
  ipc.api("POST", /^\/calendars\/outlook\/sync$/, () => {
    lastSync = new Date().toISOString();
    return { next_sync_at: next };
  });
  const { primary, shared } = outlookEvents();
  ipc.api("GET", /^\/calendars\/events$/, () => ({ items: selected.includes("shared") ? [primary, shared] : [primary] }));
  ipc.api("PATCH", /^\/calendars\/outlook\/selection$/, () => new Promise(resolve => {
    finishSelection = () => {
      selected = ["primary", "shared"];
      resolve({ selected_calendars: selected, selection_synced: true });
    };
  }));

  render(<MeetingPreparation standalone />);
  const agenda = within(screen.getByRole("region", { name: "Day agenda" }));
  expect(await agenda.findByText(primary.title)).toBeVisible();
  await waitFor(() => expect(ipc.apiCalls("POST")).toHaveLength(1));
  await waitFor(() => expect(screen.getByRole("button", { name: "Refresh calendar" })).toBeEnabled());
  const eventReads = () => ipc.apiCalls("GET").filter(call => call.path === "/calendars/events").length;
  const before = eventReads();
  fireEvent.click(screen.getByRole("button", { name: "Manage Outlook Calendar · Office" }));
  const manager = within(screen.getByRole("dialog", { name: "Manage Outlook Calendar" }));
  fireEvent.click(manager.getByRole("checkbox", { name: "Team calendar" }));
  await waitFor(() => expect(ipc.apiCalls("PATCH")).toEqual([{
    method: "PATCH", path: "/calendars/outlook/selection?connection_id=office", body: { calendar_ids: ["primary", "shared"] },
  }]));
  fireEvent.click(manager.getByRole("button", { name: "Close" }));
  expect(agenda.getByText(primary.title)).toBeVisible();
  expect(agenda.queryByText(shared.title)).toBeNull();
  // The other account becoming due must not turn this selection change into a full refresh.
  personalNextSync = null;
  await act(async () => { finishSelection(); });
  expect(await agenda.findByText(shared.title)).toBeVisible();
  expect(agenda.getByText("Team calendar · Office")).toBeVisible();
  expect(agenda.getByText(primary.title)).toBeVisible();
  expect(eventReads()).toBeGreaterThan(before);
  expect(ipc.apiCalls("POST").map(call => call.path)).toEqual(["/calendars/outlook/sync?connection_id=office"]);
});

it("keeps a shared-calendar selection after consent is declined and imports it when the same account grants access", async () => {
  const { primary, shared } = outlookEvents();
  const authorizationUrl = "https://login.microsoftonline.com/common/oauth2/v2.0/authorize";
  const next = new Date(Date.now() + 300_000).toISOString();
  let selected = ["primary"];
  let pending = false, granted = false, imported = false;
  ipc.api("GET", /^\/calendars$/, () => ({ items: [{
    provider: "outlook", connected: true, available: true, status: "active", connection_id: "office", account_label: "Office",
    calendars: [{ id: "primary", name: "My calendar" }, { id: "shared", name: "Team calendar" }], selected_calendars: selected,
    last_sync_at: new Date().toISOString(), next_sync_at: next, authorization_pending: pending, shared_calendars_granted: granted,
  }] }));
  ipc.api("GET", /^\/meeting-preparation$/, () => ({ connections: [], items: [] }));
  ipc.api("GET", /^\/calendars\/events$/, () => ({ items: imported ? [primary, shared] : [primary] }));
  ipc.api("POST", /^\/calendars\/outlook\/selection\/retry$/, () => {
    imported = granted;
    return { selected_calendars: selected, selection_synced: true };
  });
  ipc.api("PATCH", /^\/calendars\/outlook\/selection$/, () => {
    selected = ["primary", "shared"];
    return { selected_calendars: selected, selection_synced: true, outlook_shared_consent_required: true,
      sync_warning: "Calendar selection saved. Allow access to load events from shared Outlook calendars." };
  });
  ipc.api("POST", /^\/calendars\/outlook\/connect$/, () => {
    pending = true;
    return { connection_id: "office", authorization_url: authorizationUrl };
  });

  render(<MeetingPreparation standalone />);
  const agenda = within(screen.getByRole("region", { name: "Day agenda" }));
  expect(await agenda.findByText(primary.title)).toBeVisible();
  fireEvent.click(await screen.findByRole("button", { name: "Manage Outlook Calendar · Office" }));
  const manager = within(screen.getByRole("dialog", { name: "Manage Outlook Calendar" }));
  const sharedCheckbox = manager.getByRole("checkbox", { name: "Team calendar" });
  await waitFor(() => expect(sharedCheckbox).toBeEnabled());
  expect(manager.queryByRole("button", { name: "Allow access" })).toBeNull();
  fireEvent.click(sharedCheckbox);
  expect(await manager.findByText(/selection saved.*shared Outlook/i)).toBeVisible();
  expect(sharedCheckbox).toBeChecked();

  const respondToConsent = async (approve: boolean) => {
    await act(async () => { fireEvent.click(manager.getByRole("button", { name: "Allow access" })); });
    expect(manager.getByText("Waiting for sign-in")).toBeVisible();
    await act(async () => {
      pending = false;
      granted = approve;
      window.dispatchEvent(new Event("focus"));
    });
  };
  await respondToConsent(false);
  expect(await manager.findByText(/didn’t grant shared-calendar access/i)).toBeVisible();
  expect(sharedCheckbox).toBeChecked();
  expect(ipc.apiCalls("PATCH")).toHaveLength(1);
  expect(agenda.queryByText(shared.title)).toBeNull();

  await respondToConsent(true);
  const retry = "/calendars/outlook/selection/retry?connection_id=office";
  await waitFor(() => expect(ipc.apiCalls("POST").map(call => call.path)).toContain(retry));
  expect(ipc.apiCalls("PATCH")).toEqual([{
    method: "PATCH", path: "/calendars/outlook/selection?connection_id=office", body: { calendar_ids: ["primary", "shared"] },
  }]);
  const connect = "/calendars/outlook/connect?connection_id=office&shared_calendars=true";
  expect(ipc.apiCalls("POST").map(call => call.path)).toEqual([connect, connect, retry]);
  expect(ipc.calls.filter(call => call.cmd === "open_calendar_authorization").map(call => call.args.url))
    .toEqual([authorizationUrl, authorizationUrl]);
  expect(sharedCheckbox).toBeChecked();
  fireEvent.click(manager.getByRole("button", { name: "Close" }));
  expect(await agenda.findByText(shared.title)).toBeVisible();
  expect(agenda.getByText(primary.title)).toBeVisible();
});

it("opens the exact original event from Month and Week, restoring focus and preserving the day agenda", async () => {
  // Pick a day inside the current month so the month cell always exists, including on month boundaries.
  const day = localDay();
  day.setDate(day.getDate() === 15 ? 16 : 15);
  const at = (hour: number, minute = 0) => new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour, minute).toISOString();
  const work = { ...event, calendar_id: "cal/#", instance_id: "overlap?", title: "Parallel review", start: at(9), end: at(10), all_day: false };
  const personal = { ...work, provider: "outlook", connection_id: "second", account_label: "Personal account" };
  const third = { ...work, instance_id: "team", title: "Team planning", start: at(9, 15) };
  const fourth = { ...work, instance_id: "wrap", title: "Wrap-up", start: at(9, 30) };
  ipc.api("GET", /^\/calendars\/events$/, () => ({ items: [work, personal, third, fourth] }));
  ipc.api("GET", /^\/calendars\/outlook\/event-details$/, () => ({
    title: "Updated personal review", description: "Decide on the new schedule.", attendees: [],
  }));
  ipc.api("GET", /^\/calendars\/outlook\/context$/, () => ({ call_context: null, target_label: null, material_labels: [] }));
  const openPersonal = async (button: HTMLElement) => {
    await userEvent.click(button);
    const details = await screen.findByRole("dialog", { name: "Updated personal review" });
    expect(within(details).getByText("Decide on the new schedule.")).toBeVisible();
    const query = "?connection_id=second&calendar_id=cal%2F%23&instance_id=overlap%3F";
    const reads = ipc.apiCalls("GET").filter(call => call.path !== "/calendars/events").slice(-2);
    expect(reads.map(call => call.path).sort()).toEqual([
      "/calendars/outlook/context" + query, "/calendars/outlook/event-details" + query,
    ]);
    await userEvent.click(within(details).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(button).toHaveFocus());
  };
  render(<SyncedCalendar refreshKey={0} onRefresh={vi.fn()} refreshing={false} />);
  const date = new Intl.DateTimeFormat(undefined, { weekday: "long", month: "long", day: "numeric", year: "numeric" });
  const label = date.format(day);
  const dayCell = await screen.findByRole("button", { name: label + ", 4 events" });
  const monthCell = within(dayCell.parentElement!);
  const personalChip = monthCell.getByRole("button", { name: /Parallel review.*Personal account/ });
  expect(personalChip).toHaveAttribute("aria-haspopup", "dialog");
  expect(dayCell).not.toContainElement(personalChip);
  expect(ipc.apiCalls("GET").map(c => c.path)).toEqual(["/calendars/events"]);
  await openPersonal(personalChip);
  expect(personalChip).toHaveAttribute("tabindex", "0");
  await userEvent.click(monthCell.getByRole("button", { name: `Show 2 more events for ${label}` }));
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

  const selectedColumn = within(week.getByRole("group", { name: label }));
  expect(selectedColumn.getAllByRole("button", { name: /Parallel review/ })).toHaveLength(2);
  expect(selectedColumn.queryByRole("button", { name: /Wrap-up/ })).toBeNull();
  fireEvent.click(week.getByRole("button", { name: `Show 2 more events for ${label}` }));
  expect(agenda.getByRole("heading", { name: label })).toHaveFocus();
  expect(agenda.getAllByRole("listitem")).toHaveLength(4);
  expect(agenda.getByText("Wrap-up")).toBeVisible();
  await openPersonal(selectedColumn.getByRole("button", { name: /Parallel review.*Personal account/ }));
  fireEvent.click(screen.getByRole("button", { name: "Month" }));
  expect(screen.getByRole("button", { name: label + ", 4 events" })).toHaveAttribute("aria-pressed", "true");
});
