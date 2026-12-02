import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { CalendarEventActions, type CalendarCallContext } from "../src/CalendarEventActions";
import { CallScreen, type CallProps } from "../src/CallScreen";
import { initial } from "../src/session";
import { ToastProvider } from "../src/ui";
import { app, employer, SETTINGS, settingsView } from "./fixtures";
import { ipc } from "./ipc";

const event = { provider: "outlook" as const, connection_id: "account-2", calendar_id: "cal/#", instance_id: "id?x", title: "Design review" };
const company = employer("work-2", "CoRuby");
const application = app("role-2", "Northwind", "Engineer");

it("opens this account's event, saves Work as a meeting without changing its notes, then enables explicit Start", async () => {
  let stored: CalendarCallContext | null = null;
  ipc.api("GET", /^\/calendars\/outlook\/context$/, () => ({ call_context: stored }));
  ipc.api("PUT", /^\/calendars\/outlook\/context$/, (_path, body) => {
    stored = (body as { call_context: CalendarCallContext }).call_context;
    return { saved: true };
  });
  ipc.api("GET", /^\/applications$/, () => ({ applications: [application] }));
  ipc.api("GET", /^\/employers$/, () => ({ employers: [company] }));
  const start = vi.fn(), saved = vi.fn();
  render(<CalendarEventActions event={event} onSaved={saved} onStart={start} />);
  expect(screen.queryByRole("button", { name: "Start call" })).toBeNull();
  expect(ipc.apiCalls()).toHaveLength(0);
  await userEvent.click(screen.getByRole("button", { name: "Add call context" }));
  const dialog = await screen.findByRole("dialog", { name: "Add call context" });
  const callType = await within(dialog).findByRole("radiogroup", { name: "Call type" });
  expect(within(callType).getAllByRole("radio")).toHaveLength(2);
  expect(within(callType).getByRole("radio", { name: "Interview" })).toBeChecked();
  await userEvent.click(within(callType).getByRole("radio", { name: "Work" }));
  const select = await within(dialog).findByRole("combobox", { name: "Company" });
  await waitFor(() => expect(select).toBeEnabled());
  await userEvent.click(select);
  await userEvent.click(screen.getByRole("option", { name: "CoRuby" }));
  await userEvent.click(within(dialog).getByRole("button", { name: "Save context" }));
  const context = { mode: "meeting", employer_id: company.id };
  expect(ipc.apiCalls("GET")[0].path).toBe("/calendars/outlook/context?connection_id=account-2&calendar_id=cal%2F%23&instance_id=id%3Fx");
  expect(ipc.apiCalls("PUT")).toEqual([{ method: "PUT", path: "/calendars/outlook/context?connection_id=account-2",
    body: { calendar_id: event.calendar_id, instance_id: event.instance_id, call_context: context } }]);
  expect(saved).toHaveBeenCalledOnce();
  expect(start).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Edit call context" })).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Start call" }));
  expect(start).toHaveBeenCalledWith(event.title, context);
});

it("displays a saved standup as Work and retains its mode when the company changes", async () => {
  const original = employer("work-original", "Old employer");
  const context = { mode: "standup" as const, employer_id: original.id };
  ipc.api("GET", /^\/calendars\/outlook\/context$/, () => ({ call_context: context }));
  ipc.api("GET", /^\/employers$/, () => ({ employers: [original, company] }));
  ipc.api("PUT", /^\/calendars\/outlook\/context$/, () => ({ saved: true }));
  render(<CalendarEventActions event={{ ...event, call_context: context }} />);
  await userEvent.click(screen.getByRole("button", { name: "Edit call context" }));
  const dialog = await screen.findByRole("dialog");
  const type = await within(dialog).findByRole("radiogroup", { name: "Call type" });
  expect(within(type).getByRole("radio", { name: "Work" })).toBeChecked();
  expect(within(type).getByRole("radio", { name: "Interview" })).not.toBeChecked();
  expect(within(dialog).getAllByRole("radio")).toHaveLength(2);
  const select = within(dialog).getByRole("combobox", { name: "Company" });
  await waitFor(() => expect(select).toBeEnabled());
  await userEvent.click(select);
  await userEvent.click(screen.getByRole("option", { name: company.name }));
  await userEvent.click(within(dialog).getByRole("button", { name: "Save context" }));
  expect(ipc.apiCalls("PUT")[0].body).toMatchObject({ call_context: { mode: "standup", employer_id: company.id } });
});

it("saves the selected application as Interview after switching away from Work", async () => {
  const context = { mode: "meeting" as const, employer_id: company.id };
  ipc.api("GET", /^\/calendars\/outlook\/context$/, () => ({ call_context: context }));
  ipc.api("GET", /^\/employers$/, () => ({ employers: [company] }));
  ipc.api("GET", /^\/applications$/, () => ({ applications: [application] }));
  ipc.api("PUT", /^\/calendars\/outlook\/context$/, () => ({ saved: true }));
  render(<CalendarEventActions event={{ ...event, call_context: context }} />);
  await userEvent.click(screen.getByRole("button", { name: "Edit call context" }));
  const dialog = await screen.findByRole("dialog");
  await userEvent.click(await within(dialog).findByRole("radio", { name: "Interview" }));
  const select = within(dialog).getByRole("combobox", { name: "Application" });
  await waitFor(() => expect(select).toBeEnabled());
  await userEvent.click(select);
  await userEvent.click(screen.getByRole("option", { name: "Northwind · Engineer" }));
  await userEvent.click(within(dialog).getByRole("button", { name: "Save context" }));
  expect(ipc.apiCalls("PUT")[0].body).toMatchObject({ call_context: { mode: "interview", application_id: application.id } });
});

it("skips a native start when another device removed the saved context", async () => {
  ipc.api("GET", /^\/calendars\/outlook\/context$/, () => ({ call_context: null }));
  const start = vi.fn();
  render(<CalendarEventActions event={{ ...event, call_context: { mode: "meeting", employer_id: company.id } }} onStart={start} />);
  await userEvent.click(screen.getByRole("button", { name: "Start call" }));
  expect(await screen.findByRole("button", { name: "Add call context" })).toBeVisible();
  expect(start).not.toHaveBeenCalled();
});

it("retains saved context after a rejected edit, and removing it hides Start", async () => {
  const context = { mode: "interview" as const, application_id: application.id };
  ipc.api("GET", /^\/calendars\/outlook\/context$/, () => ({ call_context: context }));
  ipc.api("GET", /^\/applications$/, () => ({ applications: [application] }));
  let reject = true;
  ipc.api("PUT", /^\/calendars\/outlook\/context$/, () => {
    if (reject) throw "Server unavailable";
    return { saved: true };
  });
  const start = vi.fn();
  render(<CalendarEventActions event={{ ...event, call_context: context }} onStart={start} />);
  await userEvent.click(screen.getByRole("button", { name: "Edit call context" }));
  const remove = await screen.findByRole("button", { name: "Remove context" });
  await userEvent.click(remove);
  expect(await screen.findByText(/Couldn’t save this context/)).toBeVisible();
  reject = false;
  await userEvent.click(remove);
  expect(await screen.findByRole("button", { name: "Add call context" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "Start call" })).toBeNull();
  expect(start).not.toHaveBeenCalled();
});

it.each<CalendarCallContext>([
  { mode: "interview", application_id: "role-2" },
  { mode: "meeting", employer_id: "work-2" },
  { mode: "standup", employer_id: "work-2" },
])("uses the normal native call start once with the saved $mode context", async context => {
  ipc.handle("get_settings", () => settingsView());
  ipc.handle("list_devices", () => ({ inputs: [], outputs: [] }));
  ipc.api("GET", /^\/applications$/, () => ({ applications: [application] }));
  ipc.api("GET", /^\/interviews$/, () => ({ interviews: [] }));
  ipc.api("GET", /^\/resumes$/, () => ({ base: null, versions: [] }));
  ipc.api("GET", /^\/employers$/, () => ({ employers: [company] }));
  ipc.api("GET", /^\/sessions\/live$/, () => ({ sessions: [] }));
  ipc.api("GET", /^\/seats$/, () => ({ seats: [] }));
  let finish!: () => void;
  ipc.handle("start_session", () => new Promise<void>(resolve => { finish = resolve; }));
  const claim = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
  const props: CallProps = { session: initial, tokenSet: true, environment: "cloud", release: true, signedInAs: "me", settings: SETTINGS,
    careerOs: { connected: true, available: true }, locked: false, onCareerOsChanged() {}, onSettingsSaved() {}, onSettings() {}, onResumes() {},
    onOpenLive: async () => {}, claimCalendarStart: claim, active: true,
    preset: { n: 41, target: context.mode === "interview" ? "job:role-2" : "", mode: context.mode, calendarContext: context, meetingTitle: event.title } };
  const view = render(<ToastProvider><CallScreen {...props} /></ToastProvider>);
  await waitFor(() => expect(ipc.calls.filter(c => c.cmd === "start_session")).toHaveLength(1));
  expect(ipc.calls.find(c => c.cmd === "start_session")?.args.request).toMatchObject({
    mode: context.mode, job_id: context.mode === "interview" ? "role-2" : null, employer_id: context.mode === "interview" ? null : "work-2",
    meeting_title: event.title, no_call: false, agenda: null, material_ids: [],
  });
  expect(claim).toHaveBeenCalledWith(41);
  view.rerender(<ToastProvider><CallScreen {...props} active={false} /></ToastProvider>);
  await act(async () => finish());
  view.rerender(<ToastProvider><CallScreen {...props} /></ToastProvider>);
  expect(ipc.calls.filter(c => c.cmd === "start_session")).toHaveLength(1);
});
