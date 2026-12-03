import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { CalendarEventDetails } from "../src/CalendarEventDetails";
import type { CalendarEvent } from "../src/calendarEvents";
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

it("imports the selected occurrence on demand, shows each file outcome and can opt out", async () => {
  const user = userEvent.setup(), handlers = props();
  details();
  ipc.api("GET", endpoint, () => summary);
  let finish!: (value: typeof loaded) => void;
  ipc.api("POST", endpoint, () => new Promise<typeof loaded>(resolve => { finish = resolve; }));
  ipc.api("DELETE", endpoint, () => ({ ...summary, auto_import_materials: false }));
  render(<CalendarEventDetails event={event} {...handlers} />);
  const reveal = await screen.findByText("Session materials", { selector: "summary span" });
  expect(ipc.apiCalls().filter(call => call.path.includes("/materials"))).toHaveLength(0);
  await user.click(reveal);
  await user.click(await screen.findByRole("button", { name: "Import" }));
  expect(ipc.apiCalls("POST")).toEqual([{ method: "POST", path, body: {} }]);
  const start = screen.getByRole("button", { name: "Start session" });
  expect(start).toBeDisabled();
  await user.click(start);
  expect(handlers.onStart).not.toHaveBeenCalled();
  await act(async () => finish(loaded));
  const files = screen.getByRole("list", { name: "Invitation attachments" });
  expect(within(files).getAllByRole("listitem").map(li => li.textContent)).toEqual([
    "Budget.xlsxIncluded", "Budget history.pdfThe file exceeds 8 MiB.", "Video.movUnsupported format",
  ]);
  expect(start).toBeEnabled();
  await user.click(screen.getByRole("button", { name: "Remove session materials" }));
  expect(await screen.findByText("Automatic import is off for this event.")).toBeVisible();
  expect(screen.queryByText("Budget.xlsx")).toBeNull();
  expect(ipc.apiCalls("DELETE")).toEqual([{ method: "DELETE", path, body: null }]);
  expect(start).toBeEnabled();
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
  ipc.api("POST", /^\/calendars\/google\/connect$/, () => {
    pending = true;
    return { connection_id: event.connection_id, authorization_url: "https://accounts.google.com/o/oauth2/v2/auth" };
  });
  render(<MeetingPreparation standalone />);
  await user.click(await within(screen.getByRole("region", { name: "Day agenda" })).findByRole("button", { name: event.title }));
  await user.click(await screen.findByText("Session materials"));
  await user.click(await screen.findByRole("button", { name: "Allow Drive files" }));
  expect(await screen.findByText("Waiting for file access…")).toBeVisible();
  pending = false;
  await act(async () => { fireEvent.focus(window); });
  expect(await screen.findByText(/Google didn’t grant access to invitation files/)).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Allow Drive files" }));
  await screen.findByText("Waiting for file access…");
  pending = false; files = true;
  await act(async () => { fireEvent.focus(window); });
  await waitFor(() => expect(screen.queryByRole("button", { name: "Allow Drive files" })).toBeNull());
  expect(ipc.apiCalls("POST").map(call => call.path)).toEqual([
    "/calendars/google/connect?connection_id=work%2Faccount&event_files=true",
    "/calendars/google/connect?connection_id=work%2Faccount&event_files=true",
  ]);
});

it("keeps the last imported files and restores call actions when a refresh fails", async () => {
  const user = userEvent.setup();
  details();
  const warning = "Some invitation files could not be read.";
  ipc.api("GET", endpoint, () => ({ ...loaded, attachment_warning: warning }));
  ipc.api("POST", endpoint, () => { throw Error("provider offline"); });
  render(<CalendarEventDetails event={event} {...props()} />);
  await user.click(await screen.findByText("Session materials"));
  await user.click(await screen.findByRole("button", { name: "Refresh session materials" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Couldn’t update session materials.");
  expect(screen.getByText("Budget.xlsx")).toBeVisible();
  expect(screen.getByText(warning)).toBeVisible();
  expect(screen.getByRole("button", { name: "Start session" })).toBeEnabled();
});

it("allows opting out before the first call and importing explicitly later", async () => {
  const user = userEvent.setup();
  details();
  ipc.api("GET", endpoint, () => summary);
  ipc.api("DELETE", endpoint, () => ({ ...summary, auto_import_materials: false }));
  ipc.api("POST", endpoint, () => loaded);
  render(<CalendarEventDetails event={event} {...props()} />);
  await user.click(await screen.findByText("Session materials"));
  await user.click(await screen.findByRole("button", { name: "Turn off automatic import for this event" }));
  expect(await screen.findByText("Automatic import is off for this event.")).toBeVisible();
  expect(ipc.apiCalls("POST")).toHaveLength(0);
  expect(ipc.apiCalls("DELETE")).toEqual([{ method: "DELETE", path, body: null }]);
  expect(screen.getByText("Sessions using imported materials are private to your CoRuby account.")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Import" }));
  expect(await screen.findByText("Invitation included in this session.")).toBeVisible();
  expect(ipc.apiCalls("POST")).toEqual([{ method: "POST", path, body: {} }]);
});

it.each(["invitation", "event_files"] as const)("updates Outlook invitation and files together after a %s grant", async kind => {
  const user = userEvent.setup();
  const handlers = props(), allow = vi.fn();
  const outlook = { ...event, provider: "outlook" as const };
  let granted = false;
  ipc.api("GET", /^\/calendars\/outlook\/context$/, () => setup);
  ipc.api("GET", /^\/calendars\/outlook\/event-details$/, () => ({
    title: event.title, attendees: [], description: granted ? "Finance team agenda" : null, needs_detail_consent: !granted,
  }));
  ipc.api("GET", /^\/calendars\/outlook\/materials$/, () => ({ ...summary, event_files_granted: granted }));
  const { rerender } = render(<CalendarEventDetails event={outlook} {...handlers} onAllowDetails={allow} />);
  await user.click(await screen.findByText("Session materials"));
  const files = await screen.findByRole("button", { name: "Allow Outlook attachments" });
  const invitation = screen.getByRole("button", { name: "Allow invitation details" });
  await user.click(kind === "invitation" ? invitation : files);
  expect(allow).toHaveBeenCalledTimes(1);
  granted = true;
  rerender(<CalendarEventDetails event={outlook} {...handlers} onAllowDetails={allow} invitationAccess={{ [kind]: { status: "granted", revision: 1 } }} />);
  expect(await screen.findByText("Finance team agenda")).toBeVisible();
  await waitFor(() => expect(screen.queryByRole("button", { name: "Allow Outlook attachments" })).toBeNull());
  expect(screen.queryByRole("button", { name: "Allow invitation details" })).toBeNull();
});
