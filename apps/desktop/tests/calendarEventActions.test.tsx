import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { CalendarEventActions, type CalendarCallContext, type CalendarEditTarget } from "../src/CalendarEventActions";
import { WalletBadge, WalletProvider } from "../src/Wallet";
import { CallScreen, type CallProps } from "../src/CallScreen";
import { dayFormat } from "../src/calendarEvents";
import { initial } from "../src/session";
import { ToastProvider } from "../src/ui";
import { app, detail, employer, SETTINGS, settingsView } from "./fixtures";
import { ipc } from "./ipc";

const event = { provider: "outlook" as const, connection_id: "account-2", calendar_id: "cal/#", instance_id: "id?x", title: "Design review" };
const company = employer("work-2", "CoRuby");
const application = detail(app("role-2", "Northwind", "Engineer"));
const readPath = "/calendars/outlook/context?connection_id=account-2&calendar_id=cal%2F%23&instance_id=id%3Fx";
const writePath = "/calendars/outlook/context?connection_id=account-2";
const guest = { email: "sam@example.com", name: "Sam Rivera", screen: true, control: false };
const options = { answer_style: "paragraph" as const, response_length: "concise" as const,
  spoken_language: "es", store_transcript: false, guests: [guest] };
const standup: CalendarCallContext = { mode: "standup", employer_id: company.id, agenda: "Team updates", material_ids: ["plan"], ...options };
const legacyFollowingSetup = { call_context: standup, is_recurring: true, supports_series_setup: true, setup_scope: "following" };

it("checks interview minutes when a reminder discovers the event type", async () => {
  const onStart = vi.fn();
  const interview: CalendarCallContext = { mode: "interview", application_id: application.id };
  ipc.api("GET", /^\/usage\/wallet$/, () => ({ mode: "paid", estimated_minutes: 0 }));
  ipc.api("GET", /^\/calendars\/outlook\/context/, () => ({ call_context: interview }));
  const page = (reminder: boolean) => <WalletProvider accountScope="payer" refreshKey="calendar">
    <WalletBadge current={false} onOpen={() => {}} />
    {reminder && <CalendarEventActions event={event} onStart={onStart} showLabels startFromReminder />}
  </WalletProvider>;
  const view = render(page(false));
  await screen.findByRole("button", { name: "Session credits, 0 min left" });
  view.rerender(page(true));
  expect(await screen.findByRole("button", { name: "No minutes left" })).toBeDisabled();
  expect(onStart).not.toHaveBeenCalled();
});

function routes() {
  ipc.handle("get_settings", () => settingsView());
  ipc.handle("list_devices", () => ({ inputs: [], outputs: [] }));
  ipc.api("GET", /^\/applications$/, () => ({ applications: [application] }));
  ipc.api("GET", /^\/applications\/role-2$/, () => application);
  ipc.api("GET", /^\/interviews$/, () => ({ interviews: [] }));
  ipc.api("GET", /^\/resumes$/, () => ({ base: null, versions: [] }));
  ipc.api("GET", /^\/employers$/, () => ({ employers: [company] }));
  ipc.api("GET", /^\/employers\/work-2\/documents$/, () => ({ documents: [{ id: "plan", name: "Release plan", status: "ingested", approved_proposals: 2 }] }));
  ipc.api("POST", /^\/employers\/work-2\/packs$/, () => ({ status: "ready" }));
  ipc.api("GET", /^\/sessions\/live$/, () => ({ sessions: [] }));
  ipc.api("GET", /^\/seats$/, () => ({ seats: [] }));
  ipc.api("GET", /^\/call-languages$/, () => ({ items: [{ id: "en", name: "English" }, { id: "es", name: "Spanish" }] }));
  ipc.api("GET", /^\/profile\/call-preferences$/, () => ({ spoken_language: "en" }));
}

const callProps: CallProps = { session: initial, tokenSet: true, environment: "cloud", release: true,
  signedInAs: "me", settings: SETTINGS, careerOs: { connected: true, available: true }, locked: false,
  onCareerOsChanged() {}, onSettingsSaved() {}, onSettings() {}, onResumes() {}, onOpenLive: async () => {}, active: true };
const call = (props: Partial<CallProps>) => <ToastProvider><CallScreen {...callProps} {...props} /></ToastProvider>;
const edit = (context: CalendarCallContext | null, done = vi.fn()) => render(call({
  preset: { n: 1, target: "", calendarEdit: { ...event, context } }, onCalendarEditDone: done,
}));
const starts = () => ipc.calls.filter(c => c.cmd === "start_session");
const invites = () => ipc.apiCalls("POST").filter(c => c.path.endsWith("/seats"));

const appointment = {
  provider: "coruby" as const, connection_id: "owner", calendar_id: "local",
  instance_id: "abc76aa2-13d4-4736-982c-eb63e8fe51ba", title: "Architecture review",
  start: "2026-06-01T09:00:15-05:00", end: "2026-06-01T10:00:15-05:00", all_day: false,
};
const localPath = "/calendars/appointments/" + appointment.instance_id;
const scope = { accountScope: "27", profile: "work-profile" };

it.each([true, false])("saves a local appointment's timing and full call setup together (creating=%s)", async creating => {
  routes();
  const done = vi.fn();
  ipc.api("PUT", /^\/calendars\/appointments\/[^/]+$/, () => ({ saved: true }));
  const editor = { ...appointment, title: creating ? "" : appointment.title, creating,
    context: creating ? null : standup, setup_version: creating ? undefined : "saved-revision" };
  render(call({ preset: { n: 1, target: "", calendarEdit: editor }, onCalendarEditDone: done, calendarWorkspace: scope }));
  const title = screen.getByLabelText("Title");
  const save = screen.getByRole("button", { name: creating ? "Schedule session" : "Save changes" });
  if (creating) {
    expect(await screen.findByRole("heading", { name: "Schedule a session" })).toBeVisible();
    expect(save).toBeDisabled();
    await userEvent.click(screen.getByRole("combobox", { name: "Application" }));
    await userEvent.click(await screen.findByRole("option", { name: "Northwind · Engineer" }));
  } else {
    expect(title).toHaveValue(appointment.title);
    await userEvent.click(screen.getByText("Session context", { selector: "summary span" }));
    expect(screen.getByRole("radio", { name: "Work" })).toBeChecked();
  }
  fireEvent.change(title, { target: { value: "  Prepare for Friday  " } });
  const changeEnd = async (instant: string) => {
    const when = new Date(instant);
    await userEvent.click(screen.getByRole("button", { name: /^End,/ }));
    const picker = within(await screen.findByRole("dialog", { name: "Choose end" }));
    await userEvent.click(picker.getByRole("button", { name: dayFormat.format(when) }));
    const time = [when.getHours(), when.getMinutes()].map(n => String(n).padStart(2, "0")).join(":");
    fireEvent.change(picker.getByRole("textbox", { name: /^Time/ }), { target: { value: time } });
    await userEvent.click(picker.getByRole("button", { name: "Done" }));
  };
  await changeEnd(appointment.start);
  expect(save).toBeDisabled();
  expect(screen.getByText("Choose an end after the start.")).toBeVisible();
  await changeEnd(appointment.end);
  await waitFor(() => expect(save).toBeEnabled());
  await userEvent.click(save);
  await waitFor(() => expect(done).toHaveBeenCalledWith(true));
  expect(ipc.apiCalls("PUT")).toEqual([{ method: "PUT", path: localPath, body: {
    title: "Prepare for Friday", start: appointment.start, end: appointment.end, all_day: false,
    ...(creating ? {} : { expected_setup_version: "saved-revision" }),
    call_context: creating ? expect.objectContaining({ mode: "interview", application_id: application.id }) : standup,
  } }]);
  expect(ipc.calls.find(c => c.cmd === "api_call" && c.args.path === localPath)?.args.workspaceScope).toEqual(scope);
  expect(starts()).toHaveLength(0);
});

it("rechecks a CoRuby appointment in its profile and starts with its saved setup and current title", async () => {
  const onStart = vi.fn();
  ipc.api("GET", /^\/calendars\/appointments\/[^/]+$/, () => ({
    title: "Renamed session", call_context: standup, setup_version: "fresh",
  }));
  render(<CalendarEventActions event={{ ...appointment, call_context: standup }} workspaceScope={scope} onStart={onStart} />);
  await userEvent.click(screen.getByRole("button", { name: "Start session" }));
  await waitFor(() => expect(onStart).toHaveBeenCalledWith("Renamed session", standup));
  expect(ipc.apiCalls().map(c => c.path)).toEqual([localPath]);
  expect(ipc.calls[0].args.workspaceScope).toEqual(scope);
});

it("pairs a newly discovered setup revision with the updated appointment times on Edit", async () => {
  const onEdit = vi.fn(), changed = { ...appointment,
    title: "Rescheduled", start: "2026-06-02T15:00:00Z", end: "2026-06-02T16:00:00Z",
    call_context: { ...standup, agenda: "New agenda" }, setup_version: "new-revision",
  };
  ipc.api("GET", /^\/calendars\/appointments\/[^/]+$/, () => changed);
  render(<CalendarEventActions event={{ ...appointment, call_context: standup, setup_version: "old" }} onEdit={onEdit} onStart={vi.fn()} />);
  await userEvent.click(screen.getByRole("button", { name: "Start session" }));
  await screen.findByText(/saved context changed/);
  await userEvent.click(screen.getByRole("button", { name: "Edit session context" }));
  expect(onEdit).toHaveBeenCalledWith(expect.objectContaining({ title: changed.title, start: changed.start, end: changed.end,
    setup_version: changed.setup_version, context: changed.call_context }));
});

it("opens Add immediately for the selected account and occurrence using the synced event", async () => {
  const onEdit = vi.fn(), onStart = vi.fn();
  render(<CalendarEventActions event={{ ...event, is_recurring: false, call_context: null, setup_version: "v1" }} onEdit={onEdit} onStart={onStart} />);
  expect(screen.queryByRole("button", { name: "Start session" })).toBeNull();
  expect(ipc.apiCalls()).toHaveLength(0);
  const add = screen.getByRole("button", { name: "Add session context" });
  expect(add).toHaveAttribute("title", "Add session context");
  expect(add.textContent).toBe("");
  await userEvent.tab();
  expect(add).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  expect(onEdit).toHaveBeenCalledWith({ ...event, context: null, setup_version: "v1" });
  expect(ipc.apiCalls("GET")).toHaveLength(0);
  expect(ipc.apiCalls("PUT")).toHaveLength(0);
  expect(onStart).not.toHaveBeenCalled();
});

describe.each([
  { scope: "occurrence", label: "This event" },
  { scope: "series", label: "Entire series" },
])("editing a recurring event with scope $scope", ({ scope, label }) => {
  it.each(["Save setup", "Remove context"])("applies the displayed scope on %s", async action => {
    routes();
    const user = userEvent.setup();
    const done = vi.fn();
    ipc.api("PUT", /^\/calendars\/outlook\/context$/, () => ({ saved: true }));
    function EditorFlow() {
      const [target, setTarget] = useState<CalendarEditTarget | null>(null);
      return target ? call({ preset: { n: 1, target: "", calendarEdit: target }, onCalendarEditDone: done })
        : <CalendarEventActions event={{ ...event, ...legacyFollowingSetup, setup_version: "series-revision" }} onEdit={setTarget} />;
    }
    render(<EditorFlow />);
    fireEvent.click(screen.getByRole("button", { name: "Edit session context" }));
    const choice = screen.getByRole("menuitem", { name: label });
    expect(ipc.apiCalls("GET")).toHaveLength(0);
    expect(screen.getAllByRole("menuitem").map(item => item.textContent)).toEqual(["This event", "Entire series"]);
    expect(screen.queryByRole("heading", { name: event.title })).toBeNull();
    await user.click(choice);
    expect(await screen.findByText(`Outlook Calendar · ${label}`)).toBeVisible();
    expect(screen.queryByRole("combobox", { name: "Apply to" })).toBeNull();
    const submit = screen.getByRole("button", { name: action });
    await waitFor(() => expect(submit).toBeEnabled());
    await user.click(submit);
    await waitFor(() => expect(done).toHaveBeenCalledWith(true));
    expect(ipc.apiCalls("PUT")).toEqual([{ method: "PUT", path: writePath, body: {
      calendar_id: event.calendar_id, instance_id: event.instance_id, scope, expected_setup_version: "series-revision",
      call_context: action === "Remove context" ? null : { ...standup, material_ids: [] },
    } }]);
    expect(starts()).toHaveLength(0);
    expect(invites()).toHaveLength(0);
  });
});

it("starts a call inherited from a previously saved following rule", async () => {
  ipc.api("GET", /^\/calendars\/outlook\/context$/, () => legacyFollowingSetup);
  const onStart = vi.fn();
  render(<CalendarEventActions event={{ ...event, is_recurring: true, call_context: standup }} onStart={onStart} />);
  await userEvent.click(screen.getByRole("button", { name: "Start session" }));
  await waitFor(() => expect(onStart).toHaveBeenCalledWith(event.title, standup));
  expect(ipc.apiCalls("PUT")).toHaveLength(0);
});

const materialsRoute = /^\/calendars\/outlook\/materials$/;
const materialId = "8e65ef46-3e74-420b-9b95-8bd18f614707";

it.each([true, false])("starts with the occurrence's private material reference (cached: %s)", async cached => {
  const setup: CalendarCallContext = { mode: "meeting", employer_id: null };
  const onStart = vi.fn();
  ipc.api("GET", /^\/calendars\/outlook\/context$/, () => ({
    call_context: setup, supports_call_materials: true,
    calendar_material_id: cached ? materialId : null, auto_import_materials: !cached,
  }));
  ipc.api("POST", materialsRoute, () => ({ calendar_material_id: materialId }));
  render(<CalendarEventActions event={{ ...event, call_context: setup }} onStart={onStart} />);
  await userEvent.click(screen.getByRole("button", { name: "Start session" }));
  await waitFor(() => expect(onStart).toHaveBeenCalledWith(event.title, { ...setup, calendar_material_id: materialId }));
  const posts = ipc.apiCalls("POST");
  expect(posts).toHaveLength(1);
  expect(posts[0]).toMatchObject({ path: readPath.replace("/context?", "/materials?"), body: { automatic: true } });
});

it.each(["Start with guests", "Start privately"])("lets the host choose %s for this launch", async choice => {
  ipc.api("GET", /^\/calendars\/outlook\/context$/, () => ({
    call_context: standup, supports_call_materials: true, calendar_material_id: materialId,
  }));
  ipc.api("POST", materialsRoute, () => ({ calendar_material_id: materialId }));
  const onStart = vi.fn();
  render(<CalendarEventActions event={{ ...event, call_context: standup }} onStart={onStart} />);
  await userEvent.click(screen.getByRole("button", { name: "Start session" }));
  const button = await screen.findByRole("button", { name: choice });
  expect(onStart).not.toHaveBeenCalled();
  await userEvent.click(button);
  await waitFor(() => expect(onStart).toHaveBeenCalledWith(event.title,
    choice === "Start privately" ? { ...standup, guests: [], calendar_material_id: materialId } : standup));
  expect(ipc.apiCalls("PUT")).toHaveLength(0);
  expect(ipc.apiCalls("POST").map(call => call.body)).toEqual(choice === "Start privately" ? [{ automatic: true }] : []);
});

it("can start without materials after an import fails without changing the saved setup", async () => {
  const setup: CalendarCallContext = { mode: "interview", application_id: null };
  ipc.api("GET", /^\/calendars\/outlook\/context$/, () => ({
    call_context: setup, supports_call_materials: true, auto_import_materials: true,
  }));
  ipc.api("POST", materialsRoute, () => { throw Error("Provider offline"); });
  const onStart = vi.fn();
  render(<CalendarEventActions event={{ ...event, call_context: setup }} onStart={onStart} />);
  await userEvent.click(screen.getByRole("button", { name: "Start session" }));
  const button = await screen.findByRole("button", { name: "Start without materials" });
  expect(onStart).not.toHaveBeenCalled();
  await userEvent.click(button);
  await waitFor(() => expect(onStart).toHaveBeenCalledWith(event.title, setup));
  expect(ipc.apiCalls("POST")).toHaveLength(1);
});

it.each([
  { is_recurring: false, supports_series_setup: true },
  { is_recurring: true, supports_series_setup: false },
  { is_recurring: true },
  {},
])("opens an occurrence-only edit directly when series editing is unavailable: %j", metadata => {
  const onEdit = vi.fn();
  render(<CalendarEventActions event={{ ...event, ...metadata, call_context: standup }} onEdit={onEdit} />);
  const editButton = screen.getByRole("button", { name: "Edit session context" });
  expect(editButton).not.toHaveAttribute("aria-haspopup");
  fireEvent.click(editButton);
  expect(onEdit).toHaveBeenCalledWith({ ...event, context: standup });
  expect(screen.queryByRole("menu")).toBeNull();
  expect(ipc.apiCalls()).toHaveLength(0);
});

it("edits an older standup with automatic document context and preserves its session settings", async () => {
  routes();
  ipc.api("PUT", /^\/calendars\/outlook\/context$/, () => ({ saved: true }));
  const done = vi.fn();
  edit(standup, done);
  expect(await screen.findByRole("heading", { name: event.title })).toBeVisible();
  expect(screen.getByText("Outlook Calendar · This event")).toBeVisible();
  expect(screen.queryByRole("combobox", { name: "Apply to" })).toBeNull();
  expect(screen.getByRole("radio", { name: "Work" })).toBeChecked();
  await userEvent.click(screen.getByText("Session preferences", { selector: "summary span" }));
  expect(screen.getByRole("radio", { name: "Paragraphs" })).toBeChecked();
  expect(screen.getByRole("radio", { name: "Concise" })).toBeChecked();
  expect(screen.getByText("Transcript saving off · Get everyone’s consent")).toBeVisible();
  expect(screen.getByRole("button", { name: "Change assistants, 1 selected" })).toBeVisible();
  for (const name of ["Remove context", "Cancel", "Save setup"]) {
    expect(screen.getByRole("button", { name })).toBeVisible();
  }
  expect(screen.queryByRole("button", { name: "Start session" })).toBeNull();
  await userEvent.click(screen.getByText("Agenda", { selector: "summary strong" }));
  const agenda = screen.getByRole("textbox", { name: "Agenda" });
  expect(agenda).toHaveValue("Team updates");
  await userEvent.clear(agenda);
  await userEvent.type(agenda, "Review open work");
  expect(screen.queryByText(/^Focus on documents/)).not.toBeInTheDocument();
  expect(screen.queryByRole("checkbox", { name: /Release plan/ })).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("radio", { name: "Detailed" }));
  await userEvent.click(screen.getByRole("button", { name: "Save setup" }));
  await waitFor(() => expect(done).toHaveBeenCalledWith(true));
  expect(ipc.apiCalls("PUT")).toEqual([{ method: "PUT", path: writePath,
    body: { calendar_id: event.calendar_id, instance_id: event.instance_id,
      call_context: { ...standup, material_ids: [], agenda: "Review open work", response_length: "detailed" } } }]);
  expect(starts()).toHaveLength(0);
  expect(invites()).toHaveLength(0);
  expect(ipc.calls.some(c => c.cmd === "set_answer_style" || c.cmd === "set_response_length")).toBe(false);
  expect(ipc.apiCalls("POST").some(c => c.path.endsWith("/packs"))).toBe(false);
});

it.each([true, false])("saves the native interview setup with an explicit base resume or specific application (general=%s)", async general => {
  routes();
  ipc.api("PUT", /^\/calendars\/outlook\/context$/, () => ({ saved: true }));
  edit({ mode: "interview", application_id: null });
  await waitFor(() => expect(screen.getByRole("button", { name: "Save setup" })).toBeEnabled());
  if (!general) {
    await userEvent.click(screen.getByRole("combobox", { name: "Application" }));
    await userEvent.click(screen.getByRole("option", { name: "Northwind · Engineer" }));
  }
  await userEvent.click(screen.getByRole("button", { name: "Save setup" }));
  expect(ipc.apiCalls("PUT")[0].body).toMatchObject({ call_context: { mode: "interview", application_id: general ? null : application.id } });
  expect(starts()).toHaveLength(0);
});

it("can cancel without saving and remove only this event after retrying a rejected edit", async () => {
  routes();
  let reject = true;
  ipc.api("PUT", /^\/calendars\/outlook\/context$/, () => { if (reject) throw "Server unavailable"; return { saved: true }; });
  const done = vi.fn();
  const first = edit(standup, done);
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(done).toHaveBeenCalledWith(false);
  expect(ipc.apiCalls("PUT")).toHaveLength(0);
  first.unmount();
  done.mockClear();
  edit(standup, done);
  await userEvent.click(screen.getByRole("button", { name: "Remove context" }));
  expect(await screen.findByText(/Couldn’t save this event’s session context/)).toBeVisible();
  expect(done).not.toHaveBeenCalled();
  reject = false;
  await userEvent.click(screen.getByRole("button", { name: "Remove context" }));
  await waitFor(() => expect(done).toHaveBeenCalledWith(true));
  expect(ipc.apiCalls("PUT")[1]).toMatchObject({ path: writePath,
    body: { calendar_id: event.calendar_id, instance_id: event.instance_id, call_context: null } });
  expect(starts()).toHaveLength(0);
  expect(invites()).toHaveLength(0);
});

it("keeps the unsaved agenda and asks to reopen the event if its setup revision changed", async () => {
  routes();
  const done = vi.fn();
  ipc.api("PUT", /^\/calendars\/outlook\/context$/, () => { throw "Session setup changed (HTTP 409)"; });
  render(call({ preset: { n: 1, target: "", calendarEdit: { ...event, context: standup, setup_version: "revision-before-edit" } },
    onCalendarEditDone: done }));
  const draft = "Confirm the revised launch checklist";
  await userEvent.click(await screen.findByText("Agenda", { selector: "summary strong" }));
  const agenda = await screen.findByRole("textbox", { name: "Agenda" });
  fireEvent.change(agenda, { target: { value: draft } });
  const save = screen.getByRole("button", { name: "Save setup" });
  await waitFor(() => expect(save).toBeEnabled());
  await userEvent.click(save);
  expect(await screen.findByText(/Reopen this event to review the latest setup before saving/)).toBeVisible();
  expect(agenda).toHaveValue(draft);
  expect(save).toBeEnabled();
  expect(done).not.toHaveBeenCalled();
  expect(ipc.apiCalls("PUT")).toHaveLength(1);
  expect(ipc.apiCalls("PUT")[0]).toMatchObject({ path: writePath, body: {
    expected_setup_version: "revision-before-edit", call_context: { agenda: draft },
  } });
});

it("rechecks the complete setup before starting, including changed guest permissions and removal", async () => {
  let fresh: CalendarCallContext | null = { ...standup, guests: [{ ...guest, control: true }] };
  ipc.api("GET", /^\/calendars\/outlook\/context$/, () => ({ call_context: fresh, setup_version: "v2" }));
  const onStart = vi.fn(), onEdit = vi.fn();
  render(<CalendarEventActions event={{ ...event, call_context: standup, setup_version: "v1" }} onStart={onStart} onEdit={onEdit} />);
  const editAction = screen.getByRole("button", { name: "Edit session context" });
  const startAction = screen.getByRole("button", { name: "Start session" });
  expect(editAction).toHaveAttribute("title", "Edit session context");
  expect(startAction).toHaveAttribute("title", "Start session");
  expect(startAction.textContent).toBe("");
  expect(startAction).toHaveClass("calendar-start-call");
  await userEvent.tab();
  expect(editAction).toHaveFocus();
  await userEvent.tab();
  expect(startAction).toHaveFocus();
  await userEvent.keyboard(" ");
  expect(await screen.findByText(/saved context changed/)).toBeVisible();
  expect(onStart).not.toHaveBeenCalled();
  fireEvent.click(editAction);
  expect(onEdit).toHaveBeenCalledWith({ ...event, context: fresh, setup_version: "v2" });
  expect(ipc.apiCalls("GET")).toHaveLength(1);
  await userEvent.click(screen.getByRole("button", { name: "Start session" }));
  expect(onStart).toHaveBeenCalledWith(event.title, fresh);
  fresh = null;
  await userEvent.click(screen.getByRole("button", { name: "Start session" }));
  expect(await screen.findByRole("button", { name: "Add session context" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "Start session" })).toBeNull();
  expect(onStart).toHaveBeenCalledTimes(1);
});

it.each<CalendarCallContext>([
  { mode: "interview", application_id: application.id, calendar_material_id: materialId },
  { mode: "interview", application_id: null },
  { mode: "meeting", employer_id: null },
  standup,
])("uses the saved $mode setup for exactly one native launch", async context => {
  routes();
  ipc.api("GET", /^\/sessions\/live-session\/seats$/, () => ({ voice: false, screen: true, seats: [] }));
  ipc.api("POST", /^\/sessions\/live-session\/seats$/, () => ({ status: "sent" }));
  let finish!: () => void;
  ipc.handle("start_session", () => new Promise<void>(resolve => { finish = resolve; }));
  const claim = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
  const props = { claimCalendarStart: claim,
    preset: { n: 41, target: "", mode: context.mode, calendarContext: context, meetingTitle: event.title } };
  const view = render(call(props));
  await waitFor(() => expect(starts()).toHaveLength(1));
  expect(starts()[0].args.request).toMatchObject({
    mode: context.mode, job_id: context.mode === "interview" ? context.application_id : null,
    employer_id: context.mode === "interview" ? null : context.employer_id,
    meeting_title: event.title, no_call: false, agenda: context.agenda ?? null, material_ids: [],
    ...(context.calendar_material_id && { calendar_material_id: context.calendar_material_id }),
    ...(context.spoken_language && { spoken_language: context.spoken_language }),
    ...(context.answer_style && { answer_style: context.answer_style }),
    ...(context.response_length && { response_length: context.response_length }),
    ...(context.store_transcript !== undefined && { store_transcript: context.store_transcript }),
  });
  expect(claim).toHaveBeenCalledWith(41);
  expect(invites()).toHaveLength(0);
  await act(async () => finish());
  view.rerender(call({ ...props, session: { ...initial, running: true, sessionId: "live-session" } }));
  if (context.guests?.length) {
    await waitFor(() => expect(invites()).toHaveLength(1));
    expect(invites()[0].body).toMatchObject({ email: guest.email, capabilities: ["view", "note", "device.view"] });
  } else expect(invites()).toHaveLength(0);
  if (context.answer_style && context.response_length) {
    expect(screen.getByRole("radio", { name: "Paragraphs" })).toBeChecked();
    expect(screen.getByRole("radio", { name: "Concise" })).toBeChecked();
    await userEvent.click(screen.getByRole("radio", { name: "Bullets" }));
    await waitFor(() => expect(ipc.calls.filter(c => c.cmd === "set_answer_style").slice(-1)[0]?.args)
      .toEqual({ style: "bullets", responseLength: "concise" }));
  }
  expect(starts()).toHaveLength(1);
});
