import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { CallScreen, type CallProps } from "../src/CallScreen";
import { GuestPicker } from "../src/GuestPicker";
import { WalletProvider } from "../src/Wallet";
import { GuestInvites } from "../src/seats";
import { GuestInvitationProvider } from "../src/GuestInvitations";
import { guestCapabilities, guestScope, invitePlannedGuests, inviteProgress, recentGuests, rememberGuest } from "../src/guestStorage";
import { initial, reduce } from "../src/session";
import { ToastProvider } from "../src/ui";
import { app, detail, employer, interview, resume, SETTINGS, settingsView } from "./fixtures";
import { ipc } from "./ipc";

const role = detail(app("a1", "Northwind", "Backend"));
const scope = guestScope(SETTINGS, "alex@example.com");
const props = (over: Partial<CallProps> = {}): CallProps => ({ session: initial, tokenSet: true, environment: "cloud", release: true, signedInAs: "alex@example.com", settings: SETTINGS, careerOs: { connected: true, available: true }, locked: false, onCareerOsChanged() {}, onSettingsSaved() {}, onSettings() {}, onResumes() {}, onOpenLive: async () => {}, ...over });
function routes() {
  ipc.handle("get_settings", () => settingsView());
  ipc.handle("live_status", () => ({ running: false, session_id: null, levels: null, stats: null }));
  ipc.handle("list_devices", () => ({ inputs: [], outputs: [] }));
  ipc.api("GET", /^\/applications$/, () => ({ applications: [role] }));
  ipc.api("GET", /^\/applications\/a1$/, () => role);
  ipc.api("GET", /^\/interviews$/, () => ({ interviews: [interview("i1", "a1", "Northwind", 60)] }));
  ipc.api("GET", /^\/resumes$/, () => ({ base: resume("rb", "base", "Base"), versions: [] }));
  ipc.api("GET", /^\/documents$/, () => ({ documents: [], digest: null }));
  ipc.api("GET", /^\/employers$/, () => ({ employers: [] }));
  ipc.api("GET", /^\/sessions\/live$/, () => ({ sessions: [] }));
  ipc.api("GET", /^\/seats$/, () => ({ seats: [] }));
  ipc.api("GET", /^\/sessions\/s1\/seats$/, () => ({ seats: [], voice: true, screen: true }));
}
async function openSetupGroup(title: string) {
  const label = await screen.findByText(title, { selector: "summary > strong" });
  const summary = label.closest("summary")!;
  if (!summary.closest("details")!.open) await userEvent.click(summary);
}
const tree = (over: Partial<CallProps> = {}) => <ToastProvider><CallScreen {...props(over)} /></ToastProvider>;
const inviteMenu = (props: Parameters<typeof GuestInvites>[0]) => <GuestInvitationProvider enabled running={props.running}><GuestInvites {...props} /></GuestInvitationProvider>;
async function chooseGuest(email: string) {
  await openSetupGroup("Session preferences");
  await userEvent.click(screen.getByRole("button", { name: /Add assistants|Change assistants/ }));
  const picker = screen.getByRole("dialog", { name: "Add assistants" });
  await userEvent.type(within(picker).getByRole("textbox", { name: "Find assistant by name or email" }), email);
  await userEvent.click(within(picker).getByRole("checkbox", { name: new RegExp(email) }));
  return picker;
}

describe("the Call setup design", () => {

  it("offers only applications deliberately set up for real interviews", async () => {
    routes();
    const browsed = { ...app("viewed", "Birch", "Designer"), session_setup_eligible: false };
    const configured = { ...role, session_setup_eligible: true };
    ipc.api("GET", /^\/applications$/, () => ({ applications: [browsed, configured] }));
    ipc.api("GET", /^\/interviews$/, () => ({ interviews: [] }));
    render(tree());
    const picker = await screen.findByRole("combobox", { name: "Application" });
    await waitFor(() => expect(picker).toHaveValue("Northwind · Backend"));
    await userEvent.click(picker);
    expect(screen.getByRole("option", { name: /Northwind.*Backend/ })).toBeVisible();
    expect(screen.queryByRole("option", { name: /Birch/ })).toBeNull();
    expect(screen.getByRole("option", { name: /General interview/ })).toBeVisible();
    expect(ipc.apiCalls("PATCH")).toEqual([]);
  });

  it("prepares only the deliberately selected application and keeps preparation errors quiet", async () => {
    routes();
    const workspace = { accountScope: "account-one", profile: "delegate" };
    const other = detail(app("a2", "Lumen", "Design"));
    ipc.api("GET", /^\/applications$/, () => ({ applications: [role, other] }));
    ipc.api("GET", /^\/applications\/a2$/, () => other);
    ipc.api("PATCH", /^\/applications\/a2$/, () => { throw new Error("Background preparation unavailable"); });
    render(tree({ calendarWorkspace: workspace }));
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Application" })).toHaveValue("Northwind · Backend"));

    await act(async () => { await new Promise(resolve => setTimeout(resolve, 350)); });
    expect(ipc.apiCalls("PATCH")).toEqual([]);
    await userEvent.click(screen.getByRole("combobox", { name: "Application" }));
    await userEvent.click(screen.getByRole("option", { name: "Lumen · Design" }));
    await waitFor(() => expect(ipc.apiCalls("PATCH")).toEqual([
      { method: "PATCH", path: "/applications/a2", body: { prepare_for_session: true, preparation_context: "real" } },
    ]));
    expect(ipc.calls.find(call => call.args.method === "PATCH")?.args.workspaceScope).toEqual(workspace);
    expect(screen.queryByText(/Background preparation unavailable/)).toBeNull();
    expect(screen.getByRole("button", { name: "Start session" })).toBeEnabled();
  });

  it("prepares a preset interview once and only while session setup is visible", async () => {
    routes();
    ipc.api("PATCH", /^\/applications\/a1$/, () => role);
    const preset = { target: "interview:i1", n: 8 };
    const view = render(tree({ active: false, preset }));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 350)); });
    expect(ipc.apiCalls("PATCH")).toEqual([]);
    view.rerender(tree({ active: true, preset }));
    await waitFor(() => expect(ipc.apiCalls("PATCH")).toEqual([
      { method: "PATCH", path: "/applications/a1", body: { prepare_for_session: true, preparation_context: "real" } },
    ]));
    view.rerender(tree({ active: false, preset }));
    view.rerender(tree({ active: true, preset }));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 350)); });
    expect(ipc.apiCalls("PATCH")).toHaveLength(1);
    expect(ipc.calls.some(call => call.cmd === "start_session")).toBe(false);
  });

  it("blocks interviews with exhausted minutes and restores Start after a top-up", async () => {
    routes();
    let minutes = -1;
    ipc.api("GET", /^\/usage\/wallet$/, () => ({ mode: "legacy", estimated_minutes: minutes }));
    ipc.handle("start_session", () => {});
    const page = (over: Partial<CallProps> = {}) =>
      <WalletProvider accountScope="payer" refreshKey="start">{tree(over)}</WalletProvider>;
    const view = render(page());
    const blocked = await screen.findByRole("button", { name: "No minutes left" });
    expect(blocked).toBeDisabled();
    await userEvent.click(blocked);
    expect(ipc.calls.some(call => call.cmd === "start_session")).toBe(false);
    await userEvent.click(screen.getByRole("radio", { name: "Work" }));
    expect(screen.getByRole("button", { name: "Start session" })).toBeEnabled();
    const claimCalendarStart = vi.fn().mockReturnValueOnce(true);
    view.rerender(page({ claimCalendarStart, preset: {
      target: "job:a1", n: 42, calendarContext: { mode: "interview", application_id: "a1" },
    } }));
    await waitFor(() => expect(claimCalendarStart).toHaveBeenCalled());
    expect(screen.getByRole("button", { name: "No minutes left" })).toBeDisabled();
    expect(ipc.calls.some(call => call.cmd === "start_session")).toBe(false);
    minutes = 0.25;
    fireEvent.focus(window);
    await userEvent.click(await screen.findByRole("button", { name: "Start session" }));
    await waitFor(() => expect(ipc.calls.filter(call => call.cmd === "start_session")).toHaveLength(1));
  });

  it("changes call type with arrow keys while keeping each context draft", async () => {
    routes();
    render(tree());
    await screen.findByText("We build routing.");
    for (const name of ["Session context", "Audio setup"]) {
      expect(screen.getByRole("heading", { name }).children).toHaveLength(0);
    }
    const preferences = screen.getByText("Session preferences", { selector: "summary strong" }).closest("summary")!;
    expect([...preferences.querySelectorAll("svg")].map(icon => icon.dataset.icon)).toEqual(["chevronDown"]);
    const types = screen.getByRole("radiogroup", { name: "Session type" });
    const interview = within(types).getByRole("radio", { name: "Interview" });
    const work = within(types).getByRole("radio", { name: "Work" });
    act(() => interview.focus());
    await userEvent.keyboard("{ArrowRight}");
    expect(work).toHaveFocus();
    expect(work).toBeChecked();
    expect(interview).not.toBeChecked();
    expect(screen.getByRole("combobox", { name: "Company" })).toBeVisible();
    await openSetupGroup("Agenda");
    await userEvent.type(screen.getByRole("textbox", { name: "Agenda" }), "Plan the release");
    act(() => work.focus());
    await userEvent.keyboard("{ArrowLeft}");
    expect(interview).toBeChecked();
    expect(screen.getByRole("combobox", { name: "Application" })).toHaveValue("Northwind · Backend");
    await userEvent.keyboard("{ArrowRight}");
    await openSetupGroup("Agenda");
    expect(screen.getByRole("textbox", { name: "Agenda" })).toHaveValue("Plan the release");
    expect(ipc.calls.some(call => call.cmd === "start_session" || call.cmd === "set_mode")).toBe(false);
  });

  it("locks the call type while a call is starting", async () => {
    routes();
    let finish!: () => void;
    ipc.handle("start_session", () => new Promise<void>(resolve => { finish = resolve; }));
    render(tree());
    await screen.findByText("We build routing.");
    await userEvent.click(screen.getByRole("button", { name: "Start session" }));
    const work = screen.getByRole("radio", { name: "Work" });
    expect(work).toBeDisabled();
    await userEvent.click(work);
    expect(screen.getByRole("radio", { name: "Interview" })).toBeChecked();
    await act(async () => finish());
    expect(work).toBeEnabled();
  });

  it.each([
    ["Company context", "Work", /^\/employers$/],
    ["Applications", "Interview", /^\/applications$/],
  ] as const)("keeps %s failures concise with accessible details and a Settings action", async (label, mode, path) => {
    routes();
    const error = "Could not reach the server: the server URL needs a host.";
    ipc.api("GET", path, () => { throw error; });
    const onSettings = vi.fn();
    render(tree({ onSettings }));
    await userEvent.click(screen.getByRole("radio", { name: mode }));
    expect(await screen.findByText(label + " unavailable")).toBeVisible();
    expect(screen.getByText(error)).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Settings" }));
    expect(onSettings).toHaveBeenCalledOnce();
  });

  it("changes call output from live levels and discovers a newly connected headset", async () => {
    routes();
    let outputs: { id: string; name: string }[] = [];
    ipc.handle("list_devices", () => ({ inputs: [], outputs }));
    ipc.handle("live_status", () => ({ running: true, captures_audio: true, levels: null }));
    const onSettingsSaved = vi.fn();
    render(tree({ session: { ...initial, running: true, sessionId: "s1" }, onSettingsSaved }));
    const toggle = screen.getByRole("button", { name: "Audio settings" });
    expect([...toggle.querySelectorAll("svg")].map(icon => icon.dataset.icon)).toEqual(["chevronDown"]);
    await userEvent.click(toggle);
    const output = screen.getByRole("combobox", { name: "Session audio from" });
    await waitFor(() => expect(output).toBeEnabled());
    outputs = [{ id: "headset", name: "USB headset" }];
    fireEvent.focus(window);
    await userEvent.click(output);
    await userEvent.click(await screen.findByRole("option", { name: "USB headset" }));
    expect(output).toHaveTextContent("USB headset");
    await userEvent.click(screen.getByRole("switch", { name: "Echo cancellation" }));
    expect(ipc.calls.filter(call => call.cmd === "set_audio_preference").map(call => call.args.preference)).toEqual([
      { key: "output_device", value: "headset" }, { key: "echo_cancellation", value: false },
    ]);
    expect(onSettingsSaved).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("meter", { name: "Them level" })).toBeVisible();
    expect(ipc.calls.some(call => ["end_session", "start_session", "audio_check"].includes(call.cmd))).toBe(false);
  });

  it("announces audio progress and exposes full results without adding feedback rows", async () => {
    routes();
    let fail!: (error: string) => void;
    ipc.handle("audio_check", () => new Promise((_resolve, reject) => { fail = reject; }));
    render(tree());
    await screen.findByText("We build routing.");
    const feedback = document.querySelector(".device-test-stable .device-feedback")!;
    const meter = feedback.querySelector(".device-meter")!;
    expect(meter).not.toBeVisible();
    await userEvent.click(screen.getAllByRole("button", { name: "Test" })[0]);
    expect(await screen.findByRole("button", { name: "Microphone test: Speak now" })).toBeVisible();
    expect(feedback.querySelector("[aria-live=polite]")).toHaveTextContent("Speak now: say a sentence as you would on the session.");
    expect(document.querySelector(".device-test-stable .device-feedback")).toBe(feedback);
    expect(meter).toBeVisible();
    const error = "Microphone unavailable. Check the selected device and microphone permission before trying again.";
    await act(async () => fail(error));
    const result = await screen.findByRole("button", { name: "Microphone test: Check device" });
    expect(feedback.querySelector("[aria-live=polite]")).toHaveTextContent(error);
    act(() => result.focus());
    expect(await screen.findByRole("tooltip", { name: error })).toBeVisible();
    expect(document.querySelector(".device-test-stable .device-feedback")).toBe(feedback);
    expect(meter).not.toBeVisible();
    expect(screen.getAllByRole("button", { name: "Test" })).toHaveLength(2);
  });

  it("uses calendar context when returning to Call", async () => {
    routes();
    render(tree({ preset: { target: "job:a1", meetingTitle: "Team interview", mode: "interview", n: 1 } }));
    await screen.findByText("We build routing.");
    expect(screen.queryByText("Meeting preparation")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Start session" }));
    expect(ipc.calls.find(call => call.cmd === "start_session")?.args.request).toMatchObject({ job_id: "a1", meeting_title: "Team interview" });
  });

  it("offers audio pickers and device tests directly in session setup", async () => {
    routes();
    render(tree());
    await screen.findByText("We build routing.");
    expect(screen.getByRole("combobox", { name: "Microphone" })).toBeVisible();
    expect(screen.getAllByRole("button", { name: "Test" })).toHaveLength(2);
    expect(screen.getByRole("combobox", { name: "Session audio from" })).toBeVisible();
  });

  it.each([false, true])("uses the application's attached resume without changing its pairing (manual: %s)", async manual => {
    routes();
    let current = { ...role, resume: { version_id: "rt1", kind: "tailored" as const, label: "Backend version", status: "extracted" as const, manual } };
    ipc.api("GET", /^\/applications\/a1$/, () => current);
    ipc.api("PATCH", /^\/applications\/a1$/, (_path, body) => { current = { ...current, ...(body as object) }; return current; });
    const onApplications = vi.fn();
    render(tree({ onApplications }));
    expect(await screen.findByText(/Backend version/)).toBeVisible();
    expect(screen.queryByText(/(?:^|· )(?:Reading|Ready)$|Pack building/i)).toBeNull();
    expect(ipc.apiCalls("PATCH")).toHaveLength(0);
    expect(screen.queryByRole("combobox", { name: "Resume" })).not.toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "Round" })).not.toBeInTheDocument();
    expect(screen.queryByText("Upcoming")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("combobox", { name: "Application" }));
    await userEvent.click(screen.getByRole("option", { name: "New application…" }));
    expect(screen.getByRole("form", { name: "New application" })).toBeVisible();
    expect(onApplications).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(ipc.apiCalls("PATCH")).toEqual([]);
    await openSetupGroup("Job description");
    await userEvent.click(screen.getByRole("button", { name: "Edit" }));
    const editor = screen.getByRole("textbox", { name: "Job description" });
    await userEvent.clear(editor); await userEvent.type(editor, "Own reliable platform services.");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await openSetupGroup("Job description");
    expect(await screen.findByText("Own reliable platform services.")).toBeVisible();
    expect(ipc.apiCalls("PATCH").map(call => call.body)).toEqual([{ jd_text: "Own reliable platform services." }]);
    expect(screen.getByRole("combobox", { name: "Application" })).toHaveValue("Northwind · Backend");
    await userEvent.click(screen.getByRole("button", { name: "Start session" }));
    expect(ipc.calls.find(call => call.cmd === "start_session")?.args.request).toMatchObject({ job_id: "a1", interview_id: null });
  });

  it("preserves an explicit interview started from Interview prep without a round selector", async () => {
    routes();
    render(tree({ preset: { target: "interview:i1", n: 1 } }));
    await screen.findByText("We build routing.");
    expect(screen.getByRole("combobox", { name: "Application" })).toHaveValue("Northwind · Backend");
    expect(screen.queryByRole("combobox", { name: "Round" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Start session" }));
    expect(ipc.calls.find(call => call.cmd === "start_session")?.args.request).toMatchObject({ job_id: "a1", interview_id: "i1" });
  });

  it("uses the newly selected application's resume and clears an explicit interview target", async () => {
    routes();
    const other = { ...detail(app("a2", "Lumen", "Design")), resume: { version_id: "rt2", kind: "tailored" as const, label: "Lumen design", status: "extracting" as const, manual: true } };
    ipc.api("GET", /^\/applications$/, () => ({ applications: [role, other] }));
    ipc.api("GET", /^\/applications\/a2$/, () => other);
    render(tree({ preset: { target: "interview:i1", n: 1 } }));
    await screen.findByText("We build routing.");
    await userEvent.click(screen.getByRole("combobox", { name: "Application" }));
    await userEvent.click(screen.getByRole("option", { name: "Lumen · Design" }));
    expect(await screen.findByText(/Lumen design/)).toBeVisible();
    expect(screen.queryByText(/(?:^|· )(?:Reading|Ready)$|Pack building/i)).toBeNull();
    expect(screen.queryByText(/^Resume · Base/)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Start session" }));
    expect(ipc.calls.find(call => call.cmd === "start_session")?.args.request).toMatchObject({ job_id: "a2", interview_id: null });
  });

  it("offers the base resume editor when a general interview has no base resume", async () => {
    routes();
    ipc.api("GET", /^\/resumes$/, () => ({ base: null, versions: [resume("rt1", "tailored", "Role-specific")] }));
    const onResumes = vi.fn();
    render(tree({ onResumes }));
    await screen.findByText("We build routing.");
    await userEvent.click(screen.getByRole("combobox", { name: "Application" }));
    await userEvent.click(screen.getByRole("option", { name: "General interview · Base resume" }));
    expect(await screen.findByText("No resume attached")).toBeVisible();
    expect(screen.queryByRole("region", { name: "Job description preview" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Add resume" }));
    expect(onResumes).toHaveBeenCalledOnce();
    expect(screen.queryByText("Role-specific")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("combobox", { name: "Application" }));
    await userEvent.click(screen.getByRole("option", { name: "Northwind · Backend" }));
    await openSetupGroup("Job description");
    expect(await screen.findByText("We build routing.")).toBeVisible();
  });

  it.each(["application", "general"])("starts the %s interview with only its selected documents", async target => {
    routes();
    const roleDoc = { id: "doc-role", application_id: "a1", kind: "interview_document", label: "Team brief.docx", status: "ingested" };
    const generalDoc = { ...roleDoc, id: "doc-general", application_id: null, label: "Portfolio.doc" };
    const otherRoleDoc = { ...roleDoc, id: "doc-other-role", application_id: "a2", label: "Other team.doc" };
    ipc.api("GET", /^\/documents$/, () => ({ documents: [roleDoc, generalDoc, otherRoleDoc], digest: null }));
    render(tree());
    await screen.findByText("We build routing.");
    await openSetupGroup("Documents");
    await userEvent.click(screen.getByRole("button", { name: "Documents" }));
    await userEvent.click(await screen.findByRole("checkbox", { name: roleDoc.label }));
    await userEvent.click(screen.getByRole("checkbox", { name: generalDoc.label }));
    expect(screen.queryByRole("checkbox", { name: otherRoleDoc.label })).not.toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    if (target === "general") {
      await userEvent.click(screen.getByRole("combobox", { name: "Application" }));
      await userEvent.click(screen.getByRole("option", { name: "General interview · Base resume" }));
      await openSetupGroup("Documents");
      await userEvent.click(screen.getByRole("button", { name: "Documents" }));
      const generalChoice = await screen.findByRole("checkbox", { name: generalDoc.label });
      expect(screen.queryByRole("checkbox", { name: roleDoc.label })).not.toBeInTheDocument();
      expect(generalChoice).not.toBeChecked();
      await userEvent.click(generalChoice);
      await userEvent.keyboard("{Escape}");
    }
    await userEvent.click(screen.getByRole("button", { name: "Start session" }));
    expect(ipc.calls.find(call => call.cmd === "start_session")?.args.request).toMatchObject({
      mode: "interview",
      job_id: target === "general" ? null : "a1",
      material_ids: target === "general" ? [generalDoc.id] : [roleDoc.id, generalDoc.id],
    });
  });

  it("uses the calendar interview's own materials even when the manual draft has selected files", async () => {
    routes();
    const draft = { id: "draft-file", application_id: "a1", kind: "interview_document", label: "Draft.doc", status: "ingested" };
    ipc.api("GET", /^\/documents$/, () => ({ documents: [draft], digest: null }));
    const view = render(tree());
    await screen.findByText("We build routing.");
    await openSetupGroup("Documents");
    await userEvent.click(screen.getByRole("button", { name: "Documents" }));
    await userEvent.click(await screen.findByRole("checkbox", { name: draft.label }));
    await userEvent.keyboard("{Escape}");
    view.rerender(tree({
      claimCalendarStart: vi.fn().mockReturnValueOnce(true),
      preset: { target: "job:a1", n: 42, calendarContext: { mode: "interview", application_id: "a1", calendar_material_id: "event-files" } },
    }));
    await waitFor(() => expect(ipc.calls.find(call => call.cmd === "start_session")?.args.request).toMatchObject({
      job_id: "a1", calendar_material_id: "event-files", material_ids: [],
    }));
  });

  it("keeps base-resume interview names after returning from another tab and sends them without linking an application", async () => {
    routes();
    const view = render(tree());
    await screen.findByText("We build routing.");
    await userEvent.click(screen.getByRole("combobox", { name: "Application" }));
    await userEvent.click(screen.getByRole("option", { name: "General interview · Base resume" }));
    await openSetupGroup("Interview details");
    await userEvent.type(screen.getByRole("textbox", { name: "Role" }), " Staff engineer ");
    await userEvent.type(screen.getByRole("textbox", { name: "Company" }), " Northwind ");
    view.rerender(tree({ active: false }));
    view.rerender(tree({ active: true }));
    await waitFor(() => expect(ipc.apiCalls("GET").filter(call => call.path === "/applications").length).toBeGreaterThan(1));
    expect(screen.getByRole("combobox", { name: "Application" })).toHaveValue("General interview · Base resume");
    expect(screen.queryByText("Job description", { exact: true })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Start session" }));
    expect(ipc.calls.find(call => call.cmd === "start_session")?.args.request).toMatchObject({
      job_id: null, interview_id: null, interview_role: "Staff engineer", interview_company: "Northwind",
    });
  });
  it("sends selected guests once only after Start succeeds and the new host session exists", async () => {
    routes();
    let finish!: () => void;
    ipc.handle("start_session", () => new Promise<void>(resolve => { finish = resolve; }));
    ipc.api("POST", /^\/sessions\/s1\/seats$/, () => ({ status: "sent" }));
    const view = render(tree());
    await screen.findByText("We build routing.");
    const picker = await chooseGuest("dana@example.com");
    await userEvent.click(within(picker).getByRole("checkbox", { name: /Control my mouse and keyboard while I share a display/ }));
    expect(within(picker).getByRole("checkbox", { name: "View my shared screen" })).toBeChecked();
    await userEvent.keyboard("{Escape}");
    expect(recentGuests(scope)).toEqual([]);
    await userEvent.click(screen.getByRole("button", { name: "Start session" }));
    expect(ipc.apiCalls("POST")).toEqual([]);
    view.rerender(tree({ session: { ...initial, running: true, sessionId: "s1", connection: { state: "live", session_id: "s1", resumed: false } } }));
    expect(ipc.apiCalls("POST")).toEqual([]);
    await act(async () => { finish(); });
    await waitFor(() => expect(ipc.apiCalls("POST")).toHaveLength(1));
    expect(ipc.apiCalls("POST")[0]).toEqual({ method: "POST", path: "/sessions/s1/seats", body: {
      email: "dana@example.com", capabilities: ["view", "note", "voice", "device.view", "device.control"], control_on_share: true,
    } });
    await waitFor(() => expect(recentGuests(scope)).toEqual([{ email: "dana@example.com" }]));
    view.rerender(tree({ session: { ...initial, running: true, sessionId: "s1" } }));
    expect(ipc.apiCalls("POST")).toHaveLength(1);
  });

  it("does not invite or remember contacts when Start fails", async () => {
    routes();
    ipc.handle("start_session", () => { throw "Microphone unavailable"; });
    render(tree());
    await screen.findByText("We build routing.");
    await chooseGuest("dana@example.com");
    await userEvent.keyboard("{Escape}");
    await userEvent.click(screen.getByRole("button", { name: "Start session" }));
    expect(await screen.findByText("Microphone unavailable")).toBeVisible();
    expect(ipc.apiCalls("POST")).toEqual([]);
    expect(recentGuests(scope)).toEqual([]);
  });

  it("keeps session context, preferences and audio accessible in a 640px-wide setup window", async () => {
    const user = userEvent.setup();
    const width = 640;
    const originalMatchMedia = window.matchMedia;
    vi.stubGlobal("innerWidth", width);
    const media = vi.spyOn(window, "matchMedia").mockImplementation(query => {
      const original = originalMatchMedia(query);
      const maxWidth = query.match(/\(max-width:\s*(\d+)px\)/);
      return { ...original, matches: maxWidth ? width <= Number(maxWidth[1]) : original.matches };
    });
    try {
      routes();
      ipc.api("GET", /^\/call-languages$/, () => ({ items: [{ id: "en", name: "English" }, { id: "es", name: "Spanish" }] }));
      ipc.api("GET", /^\/profile\/call-preferences$/, () => ({ spoken_language: "en" }));
      render(tree());
      await openSetupGroup("Job description");
      expect(await screen.findByText("We build routing.")).toBeVisible();
      expect(screen.getByRole("combobox", { name: "Application" })).toHaveValue("Northwind · Backend");
      await user.click(screen.getByRole("radio", { name: "Work" }));
      expect(screen.getByRole("combobox", { name: "Company" })).toBeVisible();
      await openSetupGroup("Agenda");
      await user.type(screen.getByRole("textbox", { name: "Agenda" }), "Plan the launch");

      await openSetupGroup("Session preferences");
      const customize = screen.getByText("Session preferences", { selector: "summary > strong" }).closest("details")!;
      expect(customize).toHaveAttribute("open");
      const language = within(customize).getByRole("button", { name: "Language" });
      await user.click(language);
      await user.click(screen.getByRole("option", { name: "Español · Spanish" }));
      expect(language).toHaveTextContent("Spanish");
      await user.click(within(customize).getByRole("radio", { name: "Paragraphs" }));
      expect(within(customize).getByRole("button", { name: "Add assistants" })).toBeVisible();

      const audio = within(screen.getByRole("group", { name: "Audio devices" }));
      expect(audio.getAllByRole("button", { name: "Test" })[0]).toBeVisible();
      expect(audio.getByRole("combobox", { name: "Session audio from" })).toBeVisible();

      expect(screen.getByText("Transcript saving on · Get everyone’s consent")).toBeVisible();
      expect(screen.queryByRole("checkbox", { name: "Save transcript" })).not.toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Change transcript settings" }));
      const transcript = screen.getByRole("dialog", { name: "Transcript" });
      await user.click(within(transcript).getByRole("checkbox", { name: "Save transcript" }));
      await user.keyboard("{Escape}");
      await waitFor(() => expect(transcript).not.toBeInTheDocument());
      expect(screen.getByText("Transcript saving off · Get everyone’s consent")).toBeVisible();
      await user.click(screen.getByRole("button", { name: "Start session" }));
      expect(ipc.calls.find(call => call.cmd === "start_session")?.args.request).toMatchObject({
        mode: "meeting", agenda: "Plan the launch", spoken_language: "es", answer_style: "paragraph", store_transcript: false,
      });
    } finally {
      media.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("keeps an older saved invitation by request until the host explicitly grants control", async () => {
    const guest = { name: "Dana Singh", email: "dana@example.com", screen: true, control: true };
    const change = vi.fn();
    render(<GuestPicker scope={scope} selected={[guest]} onChange={change} />);
    await userEvent.click(screen.getByRole("button", { name: /Change assistants/ }));
    const picker = within(screen.getByRole("dialog", { name: "Add assistants" }));
    const grant = picker.getByRole("checkbox", { name: /Control my mouse and keyboard/ });
    expect(grant).not.toBeChecked();
    expect(picker.getByText(/after you approve a request/)).toBeVisible();
    expect(change).not.toHaveBeenCalled();
    await userEvent.click(grant);
    expect(change).toHaveBeenCalledWith([{ ...guest, control_on_share: true }]);
  });

  it("retains selected guests, caps the picker at two, and clears control when screen is removed", async () => {
    routes();
    rememberGuest(scope, { email: "dana@example.com", name: "Dana Singh" });
    rememberGuest(scope, { email: "lee@example.com", name: "Lee Park" });
    rememberGuest(scope, { email: "sam@example.com", name: "Sam Jones" });
    render(tree());
    await screen.findByText("We build routing.");
    await userEvent.click(screen.getByRole("button", { name: "Add assistants" }));
    const picker = screen.getByRole("dialog", { name: "Add assistants" });
    await userEvent.click(within(picker).getByRole("checkbox", { name: /Dana Singh/ }));
    await userEvent.click(within(picker).getByRole("checkbox", { name: /Control my mouse/ }));
    await userEvent.click(within(picker).getByRole("checkbox", { name: "View my shared screen" }));
    expect(within(picker).getByRole("checkbox", { name: /Control my mouse and keyboard/ })).not.toBeChecked();
    await userEvent.click(within(picker).getByRole("checkbox", { name: /Lee Park/ }));
    expect(within(picker).getByRole("checkbox", { name: /Sam Jones/ })).toBeDisabled();
    await userEvent.keyboard("{Escape}");
    const selection = screen.getByRole("button", { name: "Change assistants, 2 selected" });
    expect(selection).toHaveTextContent("2 assistants");
    await userEvent.click(selection);
    await userEvent.click(within(screen.getByRole("dialog", { name: "Add assistants" })).getByRole("checkbox", { name: /Dana Singh/ }));
    await userEvent.keyboard("{Escape}");
    expect(screen.getByRole("button", { name: "Change assistants, 1 selected" })).toHaveTextContent("1 assistant");
    expect(screen.queryByRole("button", { name: "Send" })).not.toBeInTheDocument();
  });

  it("starts Work using the company and agenda without fetching a document checklist", async () => {
    routes();
    ipc.api("GET", /^\/employers$/, () => ({ employers: [employer("e1", "Fernhill")] }));
    ipc.api("POST", /^\/employers\/e1\/packs$/, () => ({ status: "none" }));
    render(tree());
    await userEvent.click(screen.getByRole("radio", { name: "Work" }));
    await openSetupGroup("Agenda");
    await userEvent.type(screen.getByRole("textbox", { name: "Agenda" }), "Discuss routing decisions");
    expect(screen.queryByText("Focus on documents")).not.toBeInTheDocument();
    expect(screen.queryByText(/no pack yet|company context available at session start/i)).not.toBeInTheDocument();
    expect(ipc.apiCalls("GET").some(call => call.path === "/employers/e1/documents")).toBe(false);
    expect(screen.queryByRole("checkbox", { name: "Save transcript" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Change transcript settings" }));
    const transcript = screen.getByRole("dialog", { name: "Transcript" });
    await userEvent.click(within(transcript).getByRole("checkbox", { name: "Save transcript" }));
    await userEvent.keyboard("{Escape}");
    expect(screen.getByText("Transcript saving off · Get everyone’s consent")).toBeVisible();
    await userEvent.click(screen.getByRole("radio", { name: "Paragraphs" }));
    await userEvent.click(screen.getByRole("radio", { name: "Concise" }));
    await userEvent.click(screen.getByRole("button", { name: "Start session" }));
    expect(ipc.calls.find(c => c.cmd === "start_session")?.args.request).toMatchObject({ mode: "meeting", employer_id: "e1", agenda: "Discuss routing decisions", material_ids: [], answer_style: "paragraph", response_length: "concise", store_transcript: false });
  });
});

describe("guest contact privacy and delivery", () => {
  it("isolates recents by account, profile and environment and only learns server names", async () => {
    routes();
    ipc.api("GET", /^\/sessions\/s1\/seats$/, () => ({ voice: false, screen: false, seats: [{ email: "dana@example.com", name: "Dana Singh" }] }));
    ipc.api("POST", /^\/sessions\/s1\/seats$/, () => ({ status: "sent" }));
    await invitePlannedGuests("s1", scope, [{ email: "DANA@example.com", screen: true, control: true }]);
    expect(recentGuests(scope)).toEqual([{ email: "dana@example.com", name: "Dana Singh" }]);
    expect(recentGuests(guestScope({ ...SETTINGS, profile: "work" }, "alex@example.com"))).toEqual([]);
    expect(recentGuests(guestScope(SETTINGS, "other@example.com"))).toEqual([]);
    expect(guestCapabilities({ email: "dana@example.com", screen: true, control: true }, { screen: false, voice: false })).toEqual(["note"]);
  });
  it("keeps failed automatic invitations available for retry without remembering unsent people", async () => {
    routes();
    ipc.api("POST", /^\/sessions\/s1\/seats$/, () => { throw "Network unavailable"; });
    const guest = { email: "dana@example.com", screen: false, control: false };
    await invitePlannedGuests("s1", scope, [guest]);
    expect(inviteProgress("s1")).toMatchObject({ pending: 0, failures: [{ guest, error: "Network unavailable" }] });
    expect(recentGuests(scope)).toEqual([]);
    expect(inviteProgress("another-session")).toBeNull();
  });
  it("releases the workspace busy lock when the guest view replaces Join during connection", async () => {
    ipc.api("GET", /^\/seats$/, () => ({ seats: [{ seat_id: "seat2", session_id: "session2", host_name: "Dana Singh", mode: "meeting", title: null, status: "admitted", capabilities: ["view"], expires_at: null }] }));
    let finish!: () => void;
    ipc.handle("seat_join", () => new Promise<void>(resolve => { finish = resolve; }));
    const busy = vi.fn();
    const view = render(inviteMenu({ running: false, onBusyChange: busy }));
    await userEvent.click(await screen.findByRole("button", { name: "Assist a session 1" }));
    await userEvent.click(screen.getByRole("button", { name: "Assist" }));
    expect(busy).toHaveBeenLastCalledWith(true);
    view.unmount();
    expect(busy).toHaveBeenLastCalledWith(false);
    await act(async () => { finish(); });
  });
  it("reveals assistance invitations when polling finds one and hides the menu when it expires", async () => {
    vi.useFakeTimers();
    try {
      let seats: object[] = [];
      ipc.api("GET", /^\/seats$/, () => ({ seats: [...seats] }));
      const count = vi.fn();
      await act(async () => { render(inviteMenu({ running: false, onCountChange: count })); });
      expect(screen.queryByRole("button", { name: /Assist a session/ })).not.toBeInTheDocument();
      seats = [{ seat_id: "seat2", session_id: "session2", host_name: "Dana Singh", mode: "meeting", title: "Design review", status: "admitted", capabilities: ["view", "note"], expires_at: new Date(Date.now() + 6000).toISOString() }];
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      fireEvent.click(screen.getByRole("button", { name: "Assist a session 1" }));
      expect(screen.getByRole("dialog", { name: "Invitations to assist" })).toBeInTheDocument();
      expect(count).toHaveBeenLastCalledWith(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      expect(screen.queryByRole("button", { name: /Assist a session/ })).not.toBeInTheDocument();
      expect(screen.queryByRole("dialog", { name: "Invitations to assist" })).not.toBeInTheDocument();
      expect(count).toHaveBeenLastCalledWith(0);
    } finally { vi.useRealTimers(); }
  });
  it("assists the exact invitation from its dropdown", async () => {
    const seats = [{ seat_id: "seat2", session_id: "session2", host_name: "Dana Singh", mode: "meeting", title: "Design review", status: "admitted", capabilities: ["view", "note"], expires_at: null }];
    ipc.api("GET", /^\/seats$/, () => ({ seats }));
    render(inviteMenu({ running: false }));
    await userEvent.click(await screen.findByRole("button", { name: "Assist a session 1" }));
    expect(screen.getByRole("dialog", { name: "Invitations to assist" })).toBeVisible();
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "Invitations to assist" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Assist a session 1" }));
    await userEvent.click(screen.getByRole("button", { name: "Assist" }));
    expect(ipc.calls.find(c => c.cmd === "seat_join")?.args).toEqual({ request: { session_id: "session2", seat_id: "seat2" } });
  });
});
describe("workspace startup after a call", () => {
  it("returns to Start call after leaving the ended-call review", async () => {
    routes();
    ipc.api("GET", /^\/sessions\/s1$/, () => ({ id: "s1", status: "ready", mode: "interview", store_transcript: false, questions: 1, outputs: { summary: "The session is complete." }, notes: "" }));
    const live = { ...initial, running: true, sessionId: "s1" };
    const ended = { ...initial, sessionId: "s1", stopped: "ended" as const };
    const view = render(tree({ session: live }));
    // Moving between tabs must not disturb an active call.
    view.rerender(tree({ session: live, active: false }));
    view.rerender(tree({ session: live, active: true }));
    expect(await screen.findByRole("button", { name: "End session…" })).toBeInTheDocument();
    view.rerender(tree({ session: ended }));
    await screen.findByText("The session is complete.");
    view.rerender(tree({ session: ended, active: false }));
    view.rerender(tree({ session: ended, active: true }));
    expect(await screen.findByRole("button", { name: "Start session" })).toBeInTheDocument();
    expect(screen.queryByText("The session is complete.")).not.toBeInTheDocument();
    expect(ipc.calls.some(c => c.cmd === "end_session")).toBe(false);
  });
  it("returns to Start call when the call ended while another tab was open", async () => {
    routes();
    const view = render(tree({ session: { ...initial, running: true, sessionId: "s1" }, active: false }));
    const ended = { ...initial, sessionId: "s1", stopped: "ended" as const };
    view.rerender(tree({ session: ended, active: false }));
    view.rerender(tree({ session: ended, active: true }));
    expect(await screen.findByRole("button", { name: "Start session" })).toBeInTheDocument();
    expect(ipc.apiCalls().some(c => c.path === "/sessions/s1")).toBe(false);
  });

  it("opens Start call when a previous ended session is restored, without loading its review", async () => {
    routes();
    render(tree({ session: { ...initial, sessionId: "s1", stopped: "ended" } }));
    expect(await screen.findByRole("button", { name: "Start session" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "New session" })).not.toBeInTheDocument();
    expect(ipc.apiCalls().filter(c => c.path === "/sessions/s1")).toHaveLength(0);
  });
  it("waits for the stopped event when the native connection ends in an earlier render", async () => {
    routes();
    ipc.api("GET", /^\/sessions\/s1$/, () => ({ id: "s1", status: "ready", mode: "interview", store_transcript: false, questions: 1, outputs: { summary: "The split-event session is complete." }, notes: "" }));
    const live = reduce(initial, { type: "event", event: { kind: "connection", state: { state: "live", session_id: "s1", resumed: false } } });
    const disconnected = reduce(live, { type: "event", event: { kind: "connection", state: { state: "stopped", reason: "ended" } } });
    const view = render(tree({ session: live }));
    view.rerender(tree({ session: disconnected }));
    expect(disconnected.stopped).toBeNull();
    expect(await screen.findByRole("button", { name: "Start session" })).toBeInTheDocument();
    expect(ipc.apiCalls().filter(c => c.path === "/sessions/s1")).toHaveLength(0);

    // The native engine emits this separately, after the connection event above.
    view.rerender(tree({ session: reduce(disconnected, { type: "event", event: { kind: "stopped", reason: "ended" } }) }));
    expect(await screen.findByText("The split-event session is complete.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "New session" })).toBeInTheDocument();
  });
  it.each(["replaced", "no_minutes"] as const)("does not open review for separate %s stop events", async reason => {
    routes();
    const live = reduce(initial, { type: "event", event: { kind: "connection", state: { state: "live", session_id: "s1", resumed: false } } });
    const disconnected = reduce(live, { type: "event", event: { kind: "connection", state: { state: "stopped", reason } } });
    const view = render(tree({ session: live }));
    view.rerender(tree({ session: disconnected }));
    expect(await screen.findByRole("button", { name: "Start session" })).toBeInTheDocument();
    view.rerender(tree({ session: reduce(disconnected, { type: "event", event: { kind: "stopped", reason } }) }));
    expect(await screen.findByRole("button", { name: "Start session" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "New session" })).not.toBeInTheDocument();
    expect(ipc.apiCalls().filter(c => c.path === "/sessions/s1")).toHaveLength(0);
  });
  it("shows review for a call that ends now, but doesn't reopen it after New call or remount", async () => {
    routes();
    ipc.api("GET", /^\/sessions\/s1$/, () => ({ id: "s1", status: "ready", mode: "interview", store_transcript: false, questions: 1, outputs: { summary: "The session is complete." }, notes: "" }));
    const live = { ...initial, running: true, sessionId: "s1" };
    const ended = { ...initial, sessionId: "s1", stopped: "ended" as const };
    const view = render(tree({ session: live }));
    view.rerender(tree({ session: ended }));
    await screen.findByText("The session is complete.");
    await userEvent.click(screen.getByRole("button", { name: "New session" }));
    view.rerender(tree({ session: { ...ended } }));
    expect(await screen.findByRole("button", { name: "Start session" })).toBeInTheDocument();
    view.unmount();
    render(tree({ session: ended }));
    expect(await screen.findByRole("button", { name: "Start session" })).toBeInTheDocument();
    expect(screen.queryByText("The session is complete.")).not.toBeInTheDocument();
  });
});


describe("call status notifications", () => {
  const seat = { sessionId: "guest-call", seatId: "guest-seat", hostName: "Dana", mode: "meeting" as const, title: null, capabilities: [], hostConnected: true, sharing: false };
  const ended = { ...initial, sessionId: seat.sessionId, stopped: "ended" as const, seat };
  it("does not redisplay an ended guest snapshot on startup", async () => {
    routes();
    render(tree({ session: ended }));
    expect(await screen.findByRole("button", { name: "Start session" })).toBeVisible();
    expect(screen.queryByText("Dana's session ended")).not.toBeInTheDocument();
  });
  it("floats a new guest-ended notice once, supports dismissal, and resets for the next call", async () => {
    routes();
    const view = render(tree());
    view.rerender(tree({ session: ended }));
    const notice = await screen.findByText("Dana's session ended");
    expect(notice.closest(".ui-toast-viewport")).not.toBeNull();
    expect(notice.closest(".session-window")).toBeNull();
    fireEvent.click(within(notice.closest(".ui-toast") as HTMLElement).getByRole("button", { name: "Dismiss" }));
    view.rerender(tree({ session: { ...ended }, active: false }));
    view.rerender(tree({ session: { ...ended }, active: true }));
    expect(screen.queryByText("Dana's session ended")).not.toBeInTheDocument();
    view.rerender(tree({ session: initial }));
    view.rerender(tree({ session: { ...ended, sessionId: "next", seat: { ...seat, sessionId: "next", seatId: "next-seat" } } }));
    expect(await screen.findByText("Dana's session ended")).toBeVisible();
  });
  it("expires informational stop notices and suppresses a stale event on profile changes", async () => {
    vi.useFakeTimers();
    try {
      routes();
      const view = render(tree());
      view.rerender(tree({ session: ended }));
      expect(screen.getByText("Dana's session ended")).toBeVisible();
      await act(async () => vi.advanceTimersByTimeAsync(5100));
      expect(screen.queryByText("Dana's session ended")).not.toBeInTheDocument();
      view.rerender(tree({ session: ended, settings: { ...SETTINGS, profile: "other-profile" } }));
      expect(screen.queryByText("Dana's session ended")).not.toBeInTheDocument();
      view.unmount();
    } finally { vi.useRealTimers(); }
  });
});
