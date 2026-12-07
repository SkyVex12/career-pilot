import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { CalendarEventDetails } from "../src/CalendarEventDetails";
import * as api from "../src/api";
import { MeetingPreparation } from "../src/MeetingPreparation";
import type { CalendarCallContext } from "../src/CalendarEventActions";
import type { CalendarEvent } from "../src/calendarEvents";
import { ipc } from "./ipc";

const event: CalendarEvent = {
  provider: "google", connection_id: "account/a", calendar_id: "team#calendar", instance_id: "meeting?one",
  calendar_name: "Team", account_label: "Work account", title: "Synced event",
  start: "2026-06-01T14:00:00Z", end: "2026-06-01T15:00:00Z", all_day: false,
};
const apiEvent = /^\/calendars\/google\/event-details$/;
const apiSetup = /^\/calendars\/google\/context$/;
const query = "?connection_id=account%2Fa&calendar_id=team%23calendar&instance_id=meeting%3Fone";
const original = {
  title: "Quarterly planning", start: "2026-06-01", end: "2026-06-03", all_day: true,
  description: "Bring <strong>this</strong> plan.", location: "Atlas room", organizer: "Jordan", attendees: ["Ada", "Ali"],
  provider_url: "https://calendar.google.com/calendar/event?eid=abc", meeting_url: "https://meet.google.com/fictional-room?authuser=1#join",
};
const context: CalendarCallContext = {
  mode: "meeting", employer_id: "company-1", agenda: "Budget sign-off", material_ids: ["doc-1"],
  spoken_language: "es", answer_style: "paragraph", response_length: "concise", store_transcript: false,
  guests: [{ email: "assistant@example.test", name: "Riley", screen: true, control: false }],
};
const none = { call_context: null, target_label: null, material_labels: [] };
const saved = { call_context: context, target_label: "Acme Studio", material_labels: ["Budget brief"] };
const callbacks = () => ({ onClose: vi.fn(), onEdit: vi.fn(), onStart: vi.fn(), onSaved: vi.fn() });

it("opens the local call's setup and confirms before deleting its current version", async () => {
  const scope = { accountScope: "11", profile: null };
  const id = "8445c056-1cd8-47c1-b4f8-4e19cd049913";
  const path = "/calendars/appointments/" + id;
  const slot = { ...event, provider: "coruby" as const, calendar_id: "local", instance_id: id, title: "Planning session" };
  const props = callbacks();
  ipc.api("GET", /^\/calendars\/appointments\/[^/]+$/, () => ({ ...slot, ...saved, setup_version: "r/2" }));
  ipc.api("DELETE", /^\/calendars\/appointments\/[^/]+$/, () => null);
  render(<CalendarEventDetails event={slot} {...props} workspaceScope={scope} />);
  expect(await screen.findByRole("heading", { name: "Work at Acme Studio" })).toBeVisible();
  expect(screen.queryByRole("region", { name: "Calendar invitation" })).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Edit setup" }));
  expect(props.onEdit).toHaveBeenCalledWith(expect.objectContaining({ title: slot.title, start: slot.start,
    end: slot.end, instance_id: id, context, setup_version: "r/2" }));
  await userEvent.click(screen.getByRole("button", { name: "Delete calendar session" }));
  const confirm = screen.getByRole("button", { name: "Delete session" });
  expect(ipc.apiCalls("DELETE")).toHaveLength(0);
  await userEvent.click(confirm);
  await waitFor(() => expect(props.onClose).toHaveBeenCalledTimes(1));
  expect(props.onSaved).toHaveBeenCalledTimes(1);
  expect(ipc.apiCalls().map(c => c.path)).toEqual([path, path + "?expected_setup_version=r%2F2"]);
  expect(ipc.calls.filter(c => c.cmd === "api_call").every(c => (c.args.workspaceScope as typeof scope)?.accountScope === scope.accountScope)).toBe(true);
});

it("opens recurring setup immediately while the original invitation and saved setup are still loading", () => {
  const props = callbacks();
  ipc.api("GET", apiEvent, () => new Promise(() => {}));
  ipc.api("GET", apiSetup, () => new Promise(() => {}));
  const synced = { ...event, is_recurring: true, supports_series_setup: true, setup_version: "synced", call_context: null };
  render(<CalendarEventDetails event={synced} {...props} />);
  const configure = screen.getByRole("button", { name: "Set up session" });
  fireEvent.click(configure);
  expect(configure).not.toHaveAttribute("aria-busy");
  fireEvent.click(screen.getByRole("menuitem", { name: "Entire series" }));
  expect(props.onEdit).toHaveBeenCalledWith(expect.objectContaining({ instance_id: event.instance_id,
    context: null, supports_series_setup: true, scope: "series", setup_version: "synced" }));
  expect(ipc.apiCalls("GET").map(call => call.path).sort()).toEqual([
    "/calendars/google/context" + query, "/calendars/google/event-details" + query,
  ]);
});

it("immediately opens the latest single-event setup when the synced event used to repeat", async () => {
  const props = callbacks();
  ipc.api("GET", apiEvent, () => ({ ...original, is_recurring: false }));
  ipc.api("GET", apiSetup, () => ({ ...saved, supports_series_setup: false, is_recurring: false, setup_version: "fresh" }));
  const synced = { ...event, is_recurring: true, supports_series_setup: true, setup_version: "synced", call_context: null };
  render(<CalendarEventDetails event={synced} {...props} />);
  await screen.findByRole("heading", { name: "Work at Acme Studio" });
  const configure = screen.getByRole("button", { name: "Edit setup" });
  fireEvent.click(configure);
  expect(screen.queryByRole("menu")).toBeNull();
  expect(props.onEdit).toHaveBeenCalledWith(expect.objectContaining({ instance_id: event.instance_id, context, setup_version: "fresh" }));
  expect(ipc.apiCalls("GET")).toHaveLength(2);
});

it.each([
  { snapshot: true, fresh: null, visible: true },
  { snapshot: undefined, fresh: true, visible: true },
  { snapshot: true, fresh: false, visible: false },
  { snapshot: undefined, fresh: undefined, visible: false },
])("shows series membership beside the time (snapshot $snapshot, invitation $fresh)", async ({ snapshot, fresh, visible }) => {
  ipc.api("GET", apiEvent, () => ({ ...original, is_recurring: fresh }));
  ipc.api("GET", apiSetup, () => none);
  render(<CalendarEventDetails event={{ ...event, is_recurring: snapshot }} {...callbacks()} />);
  const dialog = await screen.findByRole("dialog", { name: original.title });
  const marker = within(dialog).queryByText("Recurring event");
  if (visible) {
    expect(marker).toBeVisible();
    expect(dialog).toHaveAccessibleDescription(/All day.*Recurring event/);
  } else {
    expect(marker).toBeNull();
    expect(dialog).not.toHaveAccessibleDescription(/Recurring event/);
  }
});

it("shows the original invitation with a one-line work setup and starts with the complete saved context", async () => {
  const user = userEvent.setup();
  const props = callbacks();
  ipc.api("GET", apiEvent, () => original);
  ipc.api("GET", apiSetup, () => saved);
  render(<CalendarEventDetails event={event} {...props} />);
  const dialog = await screen.findByRole("dialog", { name: "Quarterly planning" });
  const date = new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" });
  expect(dialog).toHaveAccessibleDescription(`Team · Work account ${date.format(new Date(2026, 5, 1))} – ${date.format(new Date(2026, 5, 2))} · All day`);
  expect(ipc.apiCalls().map(call => call.path).sort()).toEqual([
    "/calendars/google/context" + query, "/calendars/google/event-details" + query,
  ]);
  const invite = within(within(dialog).getByRole("region", { name: "Calendar invitation" }));
  for (const value of [original.description, "Atlas room", "Jordan", "Ada", "Ali"]) {
    expect(invite.getByText(value)).toBeVisible();
  }
  expect(invite.getByText("Atlas room").closest("a")).toBeNull();
  const heading = within(dialog).getByRole("heading", { name: original.title });
  const source = within(heading).getByRole("link", { name: "Open in Google Calendar" });
  expect(source).toHaveAttribute("title", "Open in Google Calendar");
  expect(source).toHaveAttribute("href", original.provider_url);
  expect(source).toHaveAttribute("target", "_blank");
  expect(source).toHaveAttribute("rel", "noopener noreferrer");
  expect(source.textContent).toBe("");
  expect(source.querySelector("img")).toHaveAttribute("alt", "");
  const clipboard = vi.spyOn(navigator.clipboard, "writeText");
  const meetingField = within(invite.getByText("Meeting link", { selector: "dt" }).parentElement!);
  const copy = meetingField.getByRole("button", { name: "Copy meeting link" });
  expect(copy).toHaveAttribute("title", "Copy meeting link");
  expect(copy.textContent).toBe("");
  const copyGlyph = copy.innerHTML;
  act(() => copy.focus());
  await user.keyboard("{Enter}");
  expect(clipboard).toHaveBeenCalledWith(original.meeting_url);
  expect(copy).toHaveFocus();
  expect(copy.innerHTML).not.toBe(copyGlyph);
  expect(copy).toHaveClass("event-detail-copied");
  expect(copy.textContent).toBe("");
  expect(invite.getByRole("status")).toHaveClass("ui-visually-hidden");
  expect(invite.getByRole("status")).toHaveTextContent("Meeting link copied.");
  const meetingLink = meetingField.getByRole("link", { name: original.meeting_url });
  expect(meetingLink.textContent).toBe(original.meeting_url);
  expect(meetingLink).toHaveAttribute("title", original.meeting_url);
  expect(meetingLink).toHaveAttribute("href", original.meeting_url);
  expect(meetingLink).toHaveAttribute("target", "_blank");
  expect(meetingLink).toHaveAttribute("rel", "noopener noreferrer");
  const opens = () => ipc.calls.filter(c => c.cmd === "open_calendar_meeting_url");
  expect(opens()).toHaveLength(0);
  act(() => meetingLink.focus());
  await user.keyboard("{Enter}");
  expect(opens()).toEqual([{ cmd: "open_calendar_meeting_url", args: { url: original.meeting_url } }]);
  expect(props.onStart).not.toHaveBeenCalled();
  const [setupRegion, invitationRegion] = within(dialog).getAllByRole("region");
  expect(setupRegion).toHaveAccessibleName("CoRuby session setup");
  expect(invitationRegion).toHaveAccessibleName("Calendar invitation");
  const setup = within(setupRegion);
  expect(setup.getByRole("button", { name: "Edit setup" })).toHaveTextContent("Edit setup");
  const start = setup.getByRole("button", { name: "Start session" });
  expect(start).toHaveTextContent("Start session");
  expect(start).toHaveClass("ui-btn-primary");
  expect(setup.getByRole("heading", { name: "Work at Acme Studio" })).toBeVisible();
  expect(setupRegion).not.toHaveTextContent(/Budget sign-off|Budget brief|Riley|Focused documents|Answer format/);
  await user.click(start);
  expect(props.onStart).toHaveBeenCalledWith("Quarterly planning", context);
  expect(props.onClose).toHaveBeenCalledTimes(1);
});

it.each([
  { context: { mode: "standup", employer_id: "company-1" }, target: "Studio · East", heading: "Work at Studio · East" },
  { context: { mode: "meeting", employer_id: null }, target: null, heading: "Work" },
  { context: { mode: "interview", application_id: "app-1" }, target: "Acme · Engineer", heading: "Interview at Acme · Engineer" },
  { context: { mode: "interview", application_id: null }, target: null, heading: "Interview" },
])("summarizes the recurring setup as $heading", async ({ context, target, heading }) => {
  ipc.api("GET", apiEvent, () => original);
  ipc.api("GET", apiSetup, () => ({ call_context: context, target_label: target, is_recurring: true, setup_scope: "series" }));
  render(<CalendarEventDetails event={event} {...callbacks()} />);
  const setup = within(screen.getByRole("region", { name: "CoRuby session setup" }));
  expect(await setup.findByRole("heading", { name: heading })).toBeVisible();
  expect(setup.queryByText("Applies to")).toBeNull();
});

it("opens embedded description and location links and copies the whole meeting URL", async () => {
  const user = userEvent.setup();
  const meetingUrl = "https://teams.microsoft.com/l/meetup-join/" + "a".repeat(180) + "?context=%7B%22Tid%22%3A%22test%22%7D#join";
  const safeLink = "https://nam12.safelinks.protection.outlook.com/?url=" + encodeURIComponent(meetingUrl) + "&data=original%2Fvalue";
  const notes = "http://docs.example.test/Weekly_(notes)";
  const directions = "https://office.example.test/map?floor=3&room=Atlas#north";
  const shortHost = "www.example.test/schedule";
  const description = `Read (${notes}), then join ${safeLink}.
Questions? mailto:team@example.test or file:///public/notes.txt

Schedule: ${shortHost}. Contact user@www.example.test or refer to sub.www.example.test.`;
  ipc.api("GET", /^\/calendars\/outlook\/event-details$/, () => ({
    ...original, description, location: "Atlas room · " + directions, provider_url: null, meeting_url: meetingUrl,
  }));
  ipc.api("GET", /^\/calendars\/outlook\/context$/, () => none);
  render(<CalendarEventDetails event={{ ...event, provider: "outlook" }} {...callbacks()} />);
  const dialog = await screen.findByRole("dialog", { name: original.title });
  const invite = within(within(dialog).getByRole("region", { name: "Calendar invitation" }));
  const invitationUrls = [notes, safeLink, "https://" + shortHost, directions];
  const destinations = [...invitationUrls, meetingUrl];
  const labels = [notes, safeLink, shortHost, directions, meetingUrl];
  expect(invite.getByRole("heading", { name: "Details" })).toBeVisible();
  expect(invite.getAllByRole("link")).toHaveLength(labels.length);
  const links = labels.map(label => invite.getByRole("link", { name: label }));
  expect(links.map(link => link.textContent)).toEqual(labels);
  expect(links.map(link => link.getAttribute("href"))).toEqual(destinations);
  expect(links.map(link => link.title)).toEqual(destinations);
  expect(links[0].closest("p")?.textContent).toBe(description);
  expect(links[3].closest("dd")).toHaveTextContent("Atlas room ·");
  for (const link of links) {
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
    await user.click(link);
  }
  expect(ipc.calls.filter(call => call.cmd === "open_calendar_invitation_url").map(call => call.args.url))
    .toEqual(invitationUrls);
  expect(ipc.calls.filter(call => call.cmd === "open_calendar_meeting_url").map(call => call.args.url)).toEqual([meetingUrl]);
  const clipboard = vi.spyOn(navigator.clipboard, "writeText");
  await user.click(invite.getByRole("button", { name: "Copy meeting link" }));
  expect(clipboard).toHaveBeenCalledWith(meetingUrl);
});

it("uses the full provider destination behind short description and location labels", async () => {
  const documentUrl = "https://docs.example.test/report?document=" + "d".repeat(220);
  const venue = "https://venue.example.test/directions?reservation=" + "r".repeat(510);
  const plain = "Read the agenda, then session reception. Displayed as text: https://example.test/incomplete";
  ipc.api("GET", apiEvent, () => ({
    ...original, provider_url: null, meeting_url: null, description: plain, location: "Atlas boardroom",
    description_runs: [{ text: "Read " }, { text: "the agenda", href: documentUrl }, { text: ", then " },
      { text: "session reception", href: "tel:+15555550100" }, { text: ". Displayed as text: https://example.test/incomplete" }],
    location_runs: [{ text: "Atlas boardroom", href: venue }],
  }));
  ipc.api("GET", apiSetup, () => none);
  render(<CalendarEventDetails event={event} {...callbacks()} />);
  const dialog = await screen.findByRole("dialog", { name: original.title });
  const invite = within(within(dialog).getByRole("region", { name: "Calendar invitation" }));
  expect(invite.getAllByRole("link")).toHaveLength(2);
  const agenda = invite.getByRole("link", { name: "the agenda" });
  expect(agenda).toHaveAttribute("href", documentUrl);
  expect(agenda).toHaveAttribute("title", documentUrl);
  expect(agenda.closest("p")).toHaveTextContent(plain);
  const location = invite.getByRole("link", { name: "Atlas boardroom" });
  expect(location).toHaveAttribute("href", venue);
  expect(location).toHaveAttribute("title", venue);
});

it("shows the actual Outlook Safe Link when a provider supplies a URL as its display text", async () => {
  const user = userEvent.setup();
  const shownByProvider = "https://teams.microsoft.com/l/meetup-join/123?context=team";
  const destination = "https://nam12.safelinks.protection.outlook.com/?url=" + encodeURIComponent(shownByProvider) + "&data=opaque";
  ipc.api("GET", /^\/calendars\/outlook\/event-details$/, () => ({
    ...original, meeting_url: null, provider_url: null,
    location: shownByProvider, location_runs: [{ text: shownByProvider, href: destination }],
  }));
  ipc.api("GET", /^\/calendars\/outlook\/context$/, () => none);
  render(<CalendarEventDetails event={{ ...event, provider: "outlook" }} {...callbacks()} />);
  const link = await screen.findByRole("link", { name: destination });
  expect(link.textContent).toBe(destination);
  expect(link).toHaveAttribute("href", destination);
  expect(link).toHaveAttribute("title", destination);
  await user.click(link);
  expect(ipc.calls.filter(call => call.cmd === "open_calendar_invitation_url").map(call => call.args.url)).toEqual([destination]);
});

it("offers call setup above an unconfigured invitation and opens the editor for that event", async () => {
  const props = callbacks();
  ipc.api("GET", apiEvent, () => original);
  ipc.api("GET", apiSetup, () => ({ ...none, setup_version: "unconfigured-v1" }));
  render(<CalendarEventDetails event={event} {...props} />);
  const dialog = await screen.findByRole("dialog", { name: original.title });
  const panel = within(within(dialog).getByRole("region", { name: "CoRuby session setup" }));
  const setUp = panel.getByRole("button", { name: "Set up session" });
  expect(setUp).toHaveTextContent("Set up session");
  expect(panel.queryByRole("button", { name: "Start session" })).toBeNull();
  await userEvent.click(setUp);
  expect(props.onEdit).toHaveBeenCalledWith({
    provider: event.provider, connection_id: event.connection_id, calendar_id: event.calendar_id,
    instance_id: event.instance_id, title: original.title, context: null, setup_version: "unconfigured-v1",
    start: event.start, end: event.end, all_day: event.all_day,
  });
  expect(props.onStart).not.toHaveBeenCalled();
});

it("preserves browser navigation, and handles a desktop open failure with a copy or retry", async () => {
  const user = userEvent.setup();
  ipc.api("GET", apiEvent, () => original);
  ipc.api("GET", apiSetup, () => none);
  render(<CalendarEventDetails event={event} {...callbacks()} />);
  const link = await screen.findByRole("link", { name: original.meeting_url });
  expect(link).toHaveAttribute("title", original.meeting_url);
  const native = vi.spyOn(api, "inTauri", "get").mockReturnValue(false);
  const browserClick = vi.fn((e: MouseEvent) => { expect(e.defaultPrevented).toBe(false); e.preventDefault(); });
  window.addEventListener("click", browserClick, { once: true });
  try {
    await user.click(link);
    expect(browserClick).toHaveBeenCalledTimes(1);
    expect(ipc.calls.some(c => c.cmd === "open_calendar_meeting_url")).toBe(false);
  } finally {
    window.removeEventListener("click", browserClick);
    native.mockRestore();
  }

  const systemOpen = vi.fn().mockRejectedValueOnce(new Error("Browser unavailable")).mockResolvedValue(undefined);
  ipc.handle("open_calendar_meeting_url", systemOpen);
  const pluginClick = vi.fn();
  window.addEventListener("click", pluginClick);
  try {
    const click = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
    fireEvent(link, click);
    expect(click.defaultPrevented).toBe(true);
    expect(pluginClick).not.toHaveBeenCalled();
    expect(await screen.findByText(/Couldn’t open the meeting/)).toBeVisible();
  } finally { window.removeEventListener("click", pluginClick); }
  await user.click(screen.getByRole("button", { name: "Copy meeting link" }));
  expect(await screen.findByText("Meeting link copied.")).toHaveClass("ui-visually-hidden");
  expect(systemOpen).toHaveBeenCalledTimes(1);
  await user.click(link);
  expect(systemOpen).toHaveBeenCalledTimes(2);
  expect(screen.queryByText(/Couldn’t open the meeting/)).toBeNull();
});

it("keeps clipboard failure visible, allows a keyboard retry, and resets the checkmark for another event", async () => {
  const user = userEvent.setup();
  const clipboard = vi.spyOn(navigator.clipboard, "writeText").mockRejectedValueOnce(Error("Clipboard unavailable"));
  const otherUrl = "https://conference.internal/room?meeting=2";
  ipc.api("GET", apiEvent, path => path.includes("instance_id=second") ? { ...original, meeting_url: otherUrl } : original);
  ipc.api("GET", apiSetup, () => none);
  const props = callbacks();
  const { rerender } = render(<CalendarEventDetails event={event} {...props} />);
  const copy = await screen.findByRole("button", { name: "Copy meeting link" });
  const glyph = copy.innerHTML;
  await user.click(copy);
  const status = await screen.findByText("Try copying the meeting link again.");
  expect(status).toBeVisible();
  expect(status).not.toHaveClass("ui-visually-hidden");
  expect(copy).toHaveFocus();
  expect(copy.innerHTML).toBe(glyph);
  await user.keyboard(" ");
  expect(copy).toHaveFocus();
  expect(await screen.findByText("Meeting link copied.")).toHaveClass("ui-visually-hidden");
  expect(copy.innerHTML).not.toBe(glyph);
  rerender(<CalendarEventDetails event={{ ...event, instance_id: "second" }} {...props} />);
  const nextMeeting = await screen.findByTitle(otherUrl);
  expect(nextMeeting).toHaveAccessibleName(otherUrl);
  expect(nextMeeting).toHaveAttribute("href", otherUrl);
  const nextCopy = screen.getByRole("button", { name: "Copy meeting link" });
  expect(nextCopy.innerHTML).toBe(glyph);
  expect(screen.queryByText("Meeting link copied.")).toBeNull();
  await user.click(nextCopy);
  expect(clipboard.mock.calls.map(([value]) => value)).toEqual([original.meeting_url, original.meeting_url, otherUrl]);
});

it("retries the two sources independently, keeping the synced title and cached setup available offline", async () => {
  const user = userEvent.setup();
  let eventReads = 0, setupReads = 0;
  ipc.api("GET", apiEvent, () => { if (++eventReads === 1) throw Error("offline"); return original; });
  ipc.api("GET", apiSetup, () => { if (++setupReads === 1) throw Error("offline"); return none; });
  render(<CalendarEventDetails event={{ ...event, call_context: context }} {...callbacks()} />);
  const dialog = screen.getByRole("dialog", { name: "Synced event" });
  expect(await within(dialog).findByText("Showing the last synced setup.")).toBeVisible();
  expect(within(dialog).getByRole("heading", { name: "Work" })).toBeVisible();
  const retrySetup = within(dialog).getByRole("button", { name: "Retry saved setup" });
  const retryInvitation = within(dialog).getByRole("button", { name: "Retry invitation" });
  for (const button of [retrySetup, retryInvitation]) {
    expect(button).toHaveAttribute("title", button.getAttribute("aria-label"));
    expect(button.textContent).toBe("");
    expect(button.querySelector("svg")).toBeTruthy();
  }
  await user.click(retrySetup);
  expect(await within(dialog).findByText("No session context saved for this event.")).toBeVisible();
  expect(eventReads).toBe(1);
  expect(within(dialog).queryByRole("button", { name: "Start session" })).toBeNull();
  await user.click(retryInvitation);
  expect(await screen.findByRole("dialog", { name: original.title })).toBeVisible();
  expect(setupReads).toBe(2);
});

it("ignores older responses after switching accounts and closes without starting or saving", async () => {
  const user = userEvent.setup();
  let previousInvitation!: (value: typeof original) => void, previousSetup!: (value: typeof saved) => void;
  ipc.api("GET", apiEvent, path => path.includes("account%2Fa")
    ? new Promise(resolve => { previousInvitation = resolve; }) : { ...original, title: "Current event" });
  ipc.api("GET", apiSetup, path => path.includes("account%2Fa")
    ? new Promise(resolve => { previousSetup = resolve; }) : none);
  const props = callbacks();
  const { rerender, unmount } = render(<CalendarEventDetails event={event} {...props} />);
  await waitFor(() => expect(ipc.apiCalls("GET")).toHaveLength(2));
  rerender(<CalendarEventDetails event={{ ...event, connection_id: "second" }} {...props} />);
  expect(await screen.findByRole("dialog", { name: "Current event" })).toBeVisible();
  await act(async () => { previousSetup(saved); previousInvitation(original); });
  expect(screen.getByRole("dialog", { name: "Current event" })).toBeVisible();
  expect(screen.queryByRole("heading", { name: "Work at Acme Studio" })).toBeNull();
  await user.keyboard("{Escape}");
  expect(props.onClose).toHaveBeenCalledTimes(1);
  unmount();
  expect(props.onStart).not.toHaveBeenCalled();
  expect(props.onSaved).not.toHaveBeenCalled();
});

it.each(["google", "outlook"] as const)("keeps %s invitations compatible with responses without a detail-consent request", async provider => {
  ipc.api("GET", /^\/calendars\/(google|outlook)\/event-details$/, () => original);
  ipc.api("GET", /^\/calendars\/(google|outlook)\/context$/, () => none);
  render(<CalendarEventDetails event={{ ...event, provider }} {...callbacks()} onAllowDetails={vi.fn()} />);
  const dialog = await screen.findByRole("dialog", { name: original.title });
  expect(within(dialog).getByText(original.description)).toBeVisible();
  expect(within(dialog).queryByRole("button", { name: "Allow invitation details" })).toBeNull();
  expect(ipc.apiCalls("POST")).toHaveLength(0);
});

it("rechecks the original Outlook invitation only after that account grants access, preserving its saved setup", async () => {
  const user = userEvent.setup();
  const now = new Date();
  const meeting = { ...event, provider: "outlook", start: now.toISOString(), end: new Date(+now + 3600000).toISOString(),
    account_label: "Northwind", calendar_name: "Invitations", call_context: context };
  let pending = false, granted = false;
  const account = { provider: "outlook", account_label: "Northwind", available: true, connected: true,
    status: "active", calendars: [{ id: meeting.calendar_id, name: "Invitations" }], selected_calendars: [meeting.calendar_id],
    last_sync_at: now.toISOString(), next_sync_at: new Date(+now + 300000).toISOString() };
  ipc.api("GET", /^\/calendars$/, () => ({ items: [
    { ...account, connection_id: "another", event_details_granted: true, authorization_pending: false },
    { ...account, connection_id: meeting.connection_id, event_details_granted: granted || null, authorization_pending: pending },
  ] }));
  ipc.api("GET", /^\/meeting-preparation$/, () => ({ connections: [], items: [] }));
  ipc.api("GET", /^\/calendars\/events$/, () => ({ items: [meeting] }));
  ipc.api("GET", /^\/calendars\/outlook\/event-details$/, () => ({
    ...original, title: meeting.title, description: granted ? "Newly available agenda" : null,
    needs_detail_consent: !granted, provider_url: null, meeting_url: null,
  }));
  ipc.api("GET", /^\/calendars\/outlook\/context$/, () => saved);
  ipc.api("POST", /^\/calendars\/outlook\/connect$/, () => {
    pending = true;
    return { connection_id: meeting.connection_id, authorization_url: "https://login.microsoftonline.com/authorize" };
  });
  render(<MeetingPreparation standalone />);
  await user.click(await within(screen.getByRole("region", { name: "Day agenda" })).findByRole("button", { name: meeting.title }));
  const dialog = await screen.findByRole("dialog", { name: meeting.title });
  const allow = await within(dialog).findByRole("button", { name: "Allow invitation details" });
  expect(allow).toHaveAttribute("title", "Allow invitation details");
  expect(allow).toHaveAccessibleDescription("Allow CoRuby to read the description when you open an Outlook invitation.");
  expect(allow.textContent).toBe("");
  expect(allow.querySelector("svg")).toBeTruthy();
  const invitationReads = () => ipc.apiCalls("GET").filter(c => c.path.includes("/event-details"));
  const setupReads = () => ipc.apiCalls("GET").filter(c => c.path.includes("/outlook/context"));
  expect(ipc.apiCalls("POST")).toHaveLength(0);
  await user.click(allow);
  expect(await within(dialog).findByText(/Waiting for Microsoft/)).toBeVisible();
  await waitFor(() => expect(ipc.calls.filter(c => c.cmd === "open_calendar_authorization")).toHaveLength(1));
  expect(ipc.apiCalls("POST").map(c => c.path)).toEqual(["/calendars/outlook/connect?connection_id=account%2Fa&event_details=true"]);
  expect(allow).toBeDisabled();
  expect(invitationReads()).toHaveLength(1);

  pending = false;
  await act(async () => { fireEvent.focus(window); });
  expect(await within(dialog).findByText(/Microsoft didn’t grant invitation details/)).toBeVisible();
  expect(invitationReads()).toHaveLength(1);
  expect(allow).toBeEnabled();
  expect(within(dialog).getByRole("heading", { name: "Work at Acme Studio" })).toBeVisible();

  await user.click(allow);
  await waitFor(() => expect(ipc.calls.filter(c => c.cmd === "open_calendar_authorization")).toHaveLength(2));
  pending = false; granted = true;
  await act(async () => { fireEvent.focus(window); });
  expect(await within(dialog).findByText("Newly available agenda")).toBeVisible();
  expect(within(dialog).queryByRole("button", { name: "Allow invitation details" })).toBeNull();
  expect(screen.getByRole("dialog", { name: meeting.title })).toBe(dialog);
  expect(within(dialog).getByRole("heading", { name: "Work at Acme Studio" })).toBeVisible();
  expect(invitationReads().map(c => c.path)).toEqual(Array(2).fill("/calendars/outlook/event-details" + query));
  expect(setupReads()).toHaveLength(1);
  expect(ipc.apiCalls("PATCH")).toHaveLength(0);
  expect(ipc.apiCalls("PUT")).toHaveLength(0);
});

it.each([
  "https://video.internal/room",
  "https://meetinghost/room",
  "https://10.2.3.4:8443/room",
  "https://[fd00::2]/room",
  "https://us02web.zoom.us/j/123456789?pwd=meeting",
])("displays, opens and copies the original meeting URL at %s", async meeting_url => {
  const user = userEvent.setup();
  ipc.api("GET", apiEvent, () => ({ ...original, meeting_url }));
  ipc.api("GET", apiSetup, () => none);
  render(<CalendarEventDetails event={event} {...callbacks()} />);
  const link = await screen.findByRole("link", { name: meeting_url });
  expect(link.textContent).toBe(meeting_url);
  expect(link).toHaveAttribute("title", meeting_url);
  expect(link).toHaveAttribute("href", meeting_url);
  const clipboard = vi.spyOn(navigator.clipboard, "writeText");
  await user.click(screen.getByRole("button", { name: "Copy meeting link" }));
  expect(clipboard).toHaveBeenCalledWith(meeting_url);
  expect(ipc.calls.filter(c => c.cmd === "open_calendar_meeting_url")).toHaveLength(0);
  await user.click(link);
  expect(ipc.calls.filter(c => c.cmd === "open_calendar_meeting_url")).toEqual([
    { cmd: "open_calendar_meeting_url", args: { url: meeting_url } },
  ]);
});

it.each([
  ["https://www.google.com/url?continue=elsewhere", "http://meeting.example.test/room"],
  ["https://calendar.google.com.elsewhere.test/calendar/event", "https://name:pass@example.test/room"],
  ...["https:meeting.internal/room", "https:///no-authority", "https://", "https://meeting.internal/space here",
    "https://meeting.internal/room\\extra", "https://meeting.internal:70000/room",
    "https://@meet.google.com/room", "https://meet.google.com/room\u0000", "javascript:alert(1)"].map(url => ["", url]),
])("restricts provider navigation and meeting clipboard URLs", async (provider_url, meeting_url) => {
  ipc.api("GET", apiEvent, () => ({ ...original, provider_url, meeting_url }));
  ipc.api("GET", apiSetup, () => none);
  render(<CalendarEventDetails event={event} {...callbacks()} />);
  const dialog = await screen.findByRole("dialog", { name: original.title });
  expect(within(dialog).queryByRole("link")).toBeNull();
  expect(within(dialog).queryByRole("button", { name: "Copy meeting link" })).toBeNull();
  expect(ipc.calls.some(c => c.cmd === "open_calendar_meeting_url")).toBe(false);
});
