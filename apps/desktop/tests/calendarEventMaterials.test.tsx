import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { CalendarEventDetails } from "../src/CalendarEventDetails";
import { notifyCalendarPreferencesChanged, type CalendarEvent } from "../src/calendarEvents";
import { MeetingPreparation } from "../src/MeetingPreparation";
import { ipc } from "./ipc";

const now = new Date();
const event: CalendarEvent = {
  provider: "google", connection_id: "work/account", calendar_id: "shared#calendar", instance_id: "meeting?2",
  calendar_name: "Product", account_label: "work@example.test", title: "Quarterly review",
  start: now.toISOString(), end: new Date(+now + 1800000).toISOString(), all_day: false,
};
const setup = { call_context: { mode: "meeting", employer_id: "acme" }, target_label: "Acme", supports_call_materials: true };
const summary = {
  imported: false, auto_import_materials: true, invitation_included: false, attachments: [], event_files_granted: true,
};
const loaded = { ...summary, imported: true, auto_import_materials: false, invitation_included: true,
  attachments: [{ name: "Budget.xlsx", status: "imported" }, { name: "Budget history.pdf", status: "unavailable", reason: "The file exceeds 8 MiB." }, { name: "Video.mov", status: "unsupported" }] };
const query = "?connection_id=work%2Faccount&calendar_id=shared%23calendar&instance_id=meeting%3F2";
const path = "/calendars/google/materials" + query;
const endpoint = /^\/calendars\/google\/materials$/;
const props = () => ({ onClose: vi.fn(), onEdit: vi.fn(), onStart: vi.fn(), onSaved: vi.fn() });

function details() {
  ipc.api("GET", /^\/calendars\/google\/context$/, () => setup);
  ipc.api("GET", /^\/calendars\/google\/event-details$/, () => ({ title: event.title, attendees: [] }));
}

it("syncs in the background, keeps Edit available, and shows attachments with the provider invitation", async () => {
  const user = userEvent.setup(), handlers = props();
  details();
  ipc.api("GET", endpoint, () => summary);
  let finish!: (value: typeof loaded) => void;
  ipc.api("POST", endpoint, () => new Promise<typeof loaded>(resolve => { finish = resolve; }));
  const scope = { accountScope: "17", profile: "work" };
  render(<CalendarEventDetails event={event} workspaceScope={scope} {...handlers} />);
  await waitFor(() => expect(ipc.apiCalls("POST")).toEqual([{ method: "POST", path, body: { automatic: true } }]));
  const start = screen.getByRole("button", { name: "Start session" });
  expect(start).toBeDisabled();
  expect(screen.getByRole("button", { name: "Edit setup" })).toBeEnabled();
  await user.click(start);
  expect(handlers.onStart).not.toHaveBeenCalled();
  await act(async () => finish(loaded));
  const invitation = screen.getByRole("region", { name: "Calendar invitation" });
  const files = within(invitation).getByRole("list", { name: "Invitation attachments" });
  expect(within(files).getAllByRole("listitem").map(li => li.textContent)).toEqual([
    "Budget.xlsxIncluded", "Budget history.pdfThe file exceeds 8 MiB.", "Video.movUnsupported format",
  ]);
  expect(within(files).getByText("Budget.xlsx")).toBeVisible();
  expect(screen.queryByText("Session materials")).toBeNull();
  expect(screen.queryByRole("switch")).toBeNull();
  expect(screen.queryByText(/Invitation included in this session|private to your CoRuby account/)).toBeNull();
  expect(ipc.calls.filter(call => call.cmd === "api_call").every(call => JSON.stringify(call.args.workspaceScope) === JSON.stringify(scope))).toBe(true);
  expect(start).toBeEnabled();
});

it("rechecks only the active account and drops a stale import after disabling it in Settings", async () => {
  details();
  const scope = { accountScope: "17", profile: null };
  let enabled = true, finish!: (value: typeof loaded) => void;
  ipc.api("GET", endpoint, () => ({ ...summary, sync_invitation_materials: enabled }));
  ipc.api("POST", endpoint, () => new Promise<typeof loaded>(resolve => { finish = resolve; }));
  render(<CalendarEventDetails event={event} workspaceScope={scope} {...props()} onAllowDetails={vi.fn()} />);
  await waitFor(() => expect(ipc.apiCalls("POST")).toHaveLength(1));
  const count = () => ipc.apiCalls("GET").filter(call => call.path === path).length;
  act(() => notifyCalendarPreferencesChanged("other"));
  expect(count()).toBe(1);
  enabled = false;
  act(() => notifyCalendarPreferencesChanged(scope.accountScope));
  await waitFor(() => expect(count()).toBe(2));
  await act(async () => finish(loaded));
  expect(ipc.apiCalls("POST")).toHaveLength(1);
  expect(screen.queryByRole("heading", { name: "Attachments" })).toBeNull();
  expect(screen.getByRole("button", { name: "Start session" })).toBeEnabled();
});

it("requests file access for the event’s Google account and refreshes the open event after consent", async () => {
  const user = userEvent.setup();
  details();
  let pending = false, files = false;
  const account = { provider: "google", available: true, connected: true, status: "active",
    calendars: [{ id: event.calendar_id, name: event.calendar_name }], selected_calendars: [event.calendar_id],
    last_sync_at: now.toISOString(), next_sync_at: new Date(+now + 300000).toISOString() };
  ipc.api("GET", /^\/calendars$/, () => ({ items: [
    { ...account, connection_id: "other", authorization_pending: false, event_files_granted: true },
    { ...account, connection_id: event.connection_id, authorization_pending: pending, event_files_granted: files },
  ] }));
  ipc.api("GET", /^\/meeting-preparation$/, () => ({ connections: [], items: [] }));
  ipc.api("GET", /^\/calendars\/events$/, () => ({ items: [event] }));
  ipc.api("GET", endpoint, () => ({ ...summary, event_files_granted: files }));
  ipc.api("POST", endpoint, () => files ? loaded : { ...loaded, event_files_granted: false, attachments: [] });
  ipc.api("POST", /^\/calendars\/google\/connect$/, () => {
    pending = true;
    return { connection_id: event.connection_id, authorization_url: "https://accounts.google.com/o/oauth2/v2/auth" };
  });
  render(<MeetingPreparation standalone />);
  await user.click(await within(screen.getByRole("region", { name: "Day agenda" })).findByRole("button", { name: event.title }));
  await user.click(await screen.findByRole("button", { name: "Allow Drive files" }));
  expect(await screen.findByText("Waiting for file access…")).toBeVisible();
  pending = false;
  await act(async () => { fireEvent.focus(window); });
  expect(await screen.findByText(/Google didn’t grant access to invitation files/)).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Allow Drive files" }));
  await screen.findByText("Waiting for file access…");
  pending = false; files = true;
  await act(async () => { fireEvent.focus(window); });
  await waitFor(() => expect(ipc.apiCalls("POST").map(call => call.path)).toEqual([
    path,
    "/calendars/google/connect?connection_id=work%2Faccount&event_files=true",
    "/calendars/google/connect?connection_id=work%2Faccount&event_files=true",
    path,
  ]));
  expect(await screen.findByText("Budget.xlsx")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Allow Drive files" })).toBeNull();
});

it("keeps the last imported files and restores call actions when a refresh fails", async () => {
  const user = userEvent.setup();
  details();
  const warning = "Some invitation files could not be read.";
  ipc.api("GET", endpoint, () => ({ ...loaded, attachment_warning: warning }));
  let offline = true;
  ipc.api("POST", endpoint, () => {
    if (offline) throw Error("provider offline");
    return loaded;
  });
  render(<CalendarEventDetails event={event} {...props()} />);
  expect(await screen.findByRole("alert")).toHaveTextContent("Couldn’t sync session materials.");
  expect(screen.getByText("Budget.xlsx")).toBeVisible();
  expect(screen.getByText(warning)).toBeVisible();
  expect(screen.getByRole("button", { name: "Start session" })).toBeEnabled();
  offline = false;
  await user.click(screen.getByRole("button", { name: "Retry material sync" }));
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  expect(ipc.apiCalls("POST")).toHaveLength(2);
});

it.each([true, false])("keeps an opted-out event quiet, with account sync %s", async enabled => {
  details();
  ipc.api("GET", endpoint, () => ({ ...summary, auto_import_materials: false, event_files_granted: false, sync_invitation_materials: enabled }));
  render(<CalendarEventDetails event={event} {...props()} onAllowDetails={vi.fn()} />);
  await waitFor(() => expect(ipc.apiCalls("GET").some(request => request.path === path)).toBe(true));
  expect(await screen.findByRole("button", { name: "Start session" })).toBeEnabled();
  expect(ipc.apiCalls("POST")).toHaveLength(0);
  expect(screen.queryByRole("heading", { name: "Attachments" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Allow Drive files" })).toBeNull();
});

it("omits the attachments row when the synced event has no files", async () => {
  details();
  ipc.api("GET", endpoint, () => ({ ...summary, event_files_granted: false }));
  ipc.api("POST", endpoint, () => ({ ...loaded, attachments: [], event_files_granted: false }));
  render(<CalendarEventDetails event={{ ...event, has_attachments: false }} {...props()} onAllowDetails={vi.fn()} />);
  await waitFor(() => expect(ipc.apiCalls("POST")).toHaveLength(1));
  expect(screen.queryByRole("heading", { name: "Attachments" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Allow Drive files" })).toBeNull();
});

it.each(["invitation", "event_files"] as const)("updates Outlook invitation and files together after a %s grant", async kind => {
  const user = userEvent.setup();
  const handlers = props(), allow = vi.fn();
  const outlook = { ...event, provider: "outlook" as const };
  let granted = false;
  ipc.api("GET", /^\/calendars\/outlook\/context$/, () => setup);
  ipc.api("GET", /^\/calendars\/outlook\/event-details$/, () => ({
    title: event.title, attendees: [], description: granted ? "Finance team agenda" : null, needs_detail_consent: !granted && kind === "invitation",
  }));
  ipc.api("GET", /^\/calendars\/outlook\/materials$/, () => ({ ...summary, event_files_granted: granted }));
  ipc.api("POST", /^\/calendars\/outlook\/materials$/, () => granted ? loaded : { ...summary, event_files_granted: false });
  const { rerender } = render(<CalendarEventDetails event={outlook} {...handlers} onAllowDetails={allow} />);
  await user.click(await screen.findByRole("button", { name: kind === "invitation" ? "Allow invitation details" : "Allow Outlook attachments" }));
  expect(allow).toHaveBeenCalledTimes(1);
  granted = true;
  rerender(<CalendarEventDetails event={outlook} {...handlers} onAllowDetails={allow} invitationAccess={{ [kind]: { status: "granted", revision: 1 } }} />);
  expect(await screen.findByText("Finance team agenda")).toBeVisible();
  await waitFor(() => expect(screen.queryByRole("button", { name: "Allow Outlook attachments" })).toBeNull());
  expect(screen.queryByRole("button", { name: "Allow invitation details" })).toBeNull();
  expect(await screen.findByText("Budget.xlsx")).toBeVisible();
  expect(ipc.apiCalls("POST").map(call => call.body)).toEqual([{ automatic: true }, { automatic: true }]);
});
