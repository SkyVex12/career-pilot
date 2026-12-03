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
  imported: false, auto_import_materials: true, invitation_included: false, attachments: [], thread: null,
  event_files_granted: true, mail_threads_granted: true,
};
const loaded = { ...summary, imported: true, auto_import_materials: false, invitation_included: true,
  attachments: [{ name: "Budget.xlsx", status: "imported" }, { name: "Budget history.pdf", status: "unavailable", reason: "The file exceeds 8 MiB." }, { name: "Video.mov", status: "unsupported" }] };
const query = "?connection_id=work%2Faccount&calendar_id=shared%23calendar&instance_id=meeting%3F2";
const path = "/calendars/google/materials" + query;
const endpoint = /^\/calendars\/google\/materials$/;
const search = /^\/calendars\/google\/mail-threads\/search$/;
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
  const reveal = await screen.findByText("Call materials", { selector: "summary span" });
  expect(ipc.apiCalls().filter(call => call.path.includes("/materials"))).toHaveLength(0);
  await user.click(reveal);
  await user.click(await screen.findByRole("button", { name: "Import" }));
  expect(ipc.apiCalls("POST")).toEqual([{ method: "POST", path, body: {} }]);
  const start = screen.getByRole("button", { name: "Start call" });
  expect(start).toBeDisabled();
  await user.click(start);
  expect(handlers.onStart).not.toHaveBeenCalled();
  await act(async () => finish(loaded));
  const files = screen.getByRole("list", { name: "Invitation attachments" });
  expect(within(files).getAllByRole("listitem").map(li => li.textContent)).toEqual([
    "Budget.xlsxIncluded", "Budget history.pdfThe file exceeds 8 MiB.", "Video.movUnsupported format",
  ]);
  expect(start).toBeEnabled();
  await user.click(screen.getByRole("button", { name: "Remove call materials" }));
  expect(await screen.findByText("Automatic import is off for this event.")).toBeVisible();
  expect(screen.queryByText("Budget.xlsx")).toBeNull();
  expect(ipc.apiCalls("DELETE")).toEqual([{ method: "DELETE", path, body: null }]);
  expect(start).toBeEnabled();
});

it("does not send mailbox searches on typing and includes only the thread explicitly picked", async () => {
  const user = userEvent.setup();
  details();
  ipc.api("GET", endpoint, () => loaded);
  let finishOldSearch!: (items: { items: { id: string; subject: string }[] }) => void;
  const thread = { id: "thread&one", subject: "Q4 review", sender: "Ana", date: "2026-01-01T18:00:00Z" };
  ipc.api("POST", search, (_path, body) => (body as { query: string }).query === "old"
    ? new Promise(resolve => { finishOldSearch = resolve; })
    : { items: [thread, { ...thread, id: "other", subject: "Review draft" }] });
  ipc.api("POST", endpoint, (_path, body) => ({ ...loaded, thread: (body as { thread_id: string | null }).thread_id ? thread : null }));
  render(<CalendarEventDetails event={event} {...props()} />);
  await user.click(await screen.findByText("Call materials"));
  await user.click(await screen.findByRole("button", { name: "Choose email thread" }));
  const input = screen.getByRole("searchbox", { name: "Search work@example.test" });
  expect(input).toHaveFocus();
  const submit = screen.getByRole("button", { name: "Search" });
  expect(submit).toBeDisabled();
  await user.type(input, "old"); await user.click(submit);
  await user.clear(input); await user.type(input, "Q4 budget");
  expect(ipc.apiCalls("POST")).toHaveLength(1);
  await user.keyboard("{Enter}");
  expect(await screen.findByRole("button", { name: /Q4 review/ })).toBeVisible();
  await act(async () => finishOldSearch({ items: [{ id: "stale", subject: "Old thread" }] }));
  expect(screen.queryByText("Old thread")).toBeNull();
  await user.click(screen.getByRole("button", { name: /Q4 review/ }));
  expect(await screen.findByRole("button", { name: "Remove email thread" })).toBeVisible();
  expect(screen.getByRole("button", { name: "Change email thread" })).toHaveFocus();
  expect(screen.getByText("Q4 review")).toBeVisible();
  expect(ipc.apiCalls("POST").map(call => [call.path, call.body])).toEqual([
    ["/calendars/google/mail-threads/search" + query, { query: "old" }],
    ["/calendars/google/mail-threads/search" + query, { query: "Q4 budget" }],
    [path, { thread_id: thread.id }],
  ]);
  await user.click(screen.getByRole("button", { name: "Remove email thread" }));
  expect(screen.queryByText("Q4 review")).toBeNull();
  const writes = ipc.apiCalls("POST");
  expect(writes[writes.length - 1].body).toEqual({ thread_id: null });
});

it("requests independent Google grants on the event’s connected account and refreshes the same picker", async () => {
  const user = userEvent.setup();
  details();
  let pending = false, files = false, mail = false;
  const account = { provider: "google", available: true, connected: true, status: "active",
    calendars: [{ id: event.calendar_id, name: event.calendar_name }], selected_calendars: [event.calendar_id],
    last_sync_at: now.toISOString(), next_sync_at: new Date(+now + 300000).toISOString() };
  ipc.api("GET", /^\/calendars$/, () => ({ items: [
    { ...account, connection_id: "other", authorization_pending: false, event_files_granted: true, mail_threads_granted: true },
    { ...account, connection_id: event.connection_id, authorization_pending: pending, event_files_granted: files, mail_threads_granted: mail },
  ] }));
  ipc.api("GET", /^\/meeting-preparation$/, () => ({ connections: [], items: [] }));
  ipc.api("GET", /^\/calendars\/events$/, () => ({ items: [event] }));
  ipc.api("GET", endpoint, () => ({ ...summary, event_files_granted: files, mail_threads_granted: mail }));
  ipc.api("POST", /^\/calendars\/google\/connect$/, () => {
    pending = true;
    return { connection_id: event.connection_id, authorization_url: "https://accounts.google.com/o/oauth2/v2/auth" };
  });
  render(<MeetingPreparation standalone />);
  await user.click(await within(screen.getByRole("region", { name: "Day agenda" })).findByRole("button", { name: event.title }));
  await user.click(await screen.findByText("Call materials"));
  await user.click(await screen.findByRole("button", { name: "Allow Drive files" }));
  expect(await screen.findByText("Waiting for file access…")).toBeVisible();
  pending = false; files = true;
  await act(async () => { fireEvent.focus(window); });
  await waitFor(() => expect(screen.queryByRole("button", { name: "Allow Drive files" })).toBeNull());
  await user.click(screen.getByRole("button", { name: "Choose email thread" }));
  expect(screen.queryByRole("searchbox")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Allow email access" }));
  expect(await screen.findByText("Waiting for Gmail sign-in…")).toBeVisible();
  pending = false;
  await act(async () => { fireEvent.focus(window); });
  expect(await screen.findByText(/Google didn’t grant email access/)).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Allow email access" }));
  await screen.findByText("Waiting for Gmail sign-in…");
  pending = false; mail = true;
  await act(async () => { fireEvent.focus(window); });
  expect(await screen.findByRole("searchbox", { name: "Search work@example.test" })).toBeVisible();
  expect(ipc.apiCalls("POST").map(call => call.path)).toEqual([
    "/calendars/google/connect?connection_id=work%2Faccount&event_files=true",
    "/calendars/google/connect?connection_id=work%2Faccount&mail_threads=true",
    "/calendars/google/connect?connection_id=work%2Faccount&mail_threads=true",
  ]);
});

it("keeps the last saved selection and restores call actions when a materials update fails", async () => {
  const user = userEvent.setup();
  details();
  const warning = "Restore email access to use the selected thread in this call.";
  ipc.api("GET", endpoint, () => ({ ...loaded, thread: { id: "selected", subject: "Roadmap notes" }, thread_warning: warning }));
  ipc.api("POST", endpoint, () => { throw Error("provider offline"); });
  render(<CalendarEventDetails event={event} {...props()} />);
  await user.click(await screen.findByText("Call materials"));
  await user.click(await screen.findByRole("button", { name: "Remove email thread" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Couldn’t update call materials.");
  expect(screen.getByText("Roadmap notes")).toBeVisible();
  expect(screen.getByText(warning)).toBeVisible();
  expect(screen.getByRole("button", { name: "Start call" })).toBeEnabled();
});

it("allows opting out before the first call and importing explicitly later", async () => {
  const user = userEvent.setup();
  details();
  ipc.api("GET", endpoint, () => summary);
  ipc.api("DELETE", endpoint, () => ({ ...summary, auto_import_materials: false }));
  ipc.api("POST", endpoint, () => loaded);
  render(<CalendarEventDetails event={event} {...props()} />);
  await user.click(await screen.findByText("Call materials"));
  await user.click(await screen.findByRole("button", { name: "Turn off automatic import for this event" }));
  expect(await screen.findByText("Automatic import is off for this event.")).toBeVisible();
  expect(ipc.apiCalls("POST")).toHaveLength(0);
  expect(ipc.apiCalls("DELETE")).toEqual([{ method: "DELETE", path, body: null }]);
  expect(screen.getByText("Calls using imported materials are private to your CoRuby account.")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Import" }));
  expect(await screen.findByText("Invitation included in this call.")).toBeVisible();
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
  await user.click(await screen.findByText("Call materials"));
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
