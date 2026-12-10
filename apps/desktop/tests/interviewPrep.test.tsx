import { mockWindows } from "@tauri-apps/api/mocks";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import { describe, expect, it, vi } from "vitest";
import { api, type ApplicationDetail } from "../src/api";
import { Applications, CatalogProvider } from "../src/Applications";
import { SessionResumeEditor } from "../src/Resumes";
import { Shell } from "../src/Shell";
import { initial } from "../src/session";
import { ToastProvider } from "../src/ui";
import { app, detail, interview, resume } from "./fixtures";
import { dragTrackerCard } from "./dragTrackerCard";
import { ipc } from "./ipc";

function routes() {
  let application: ApplicationDetail = {
    ...detail(app("a1", "Northwind", "Backend engineer")), note: "Discuss the routing project.",
    resume: { version_id: "rt", kind: "tailored", label: "Northwind backend.pdf", status: "extracted", manual: false },
    versions: [{ id: "rb", kind: "base", label: "Alex general.pdf", status: "extracted" }, { id: "rt", kind: "tailored", label: "Northwind backend.pdf", status: "extracted" }],
  };
  ipc.api("GET", /^\/applications$/, () => ({ applications: [application] }));
  ipc.api("GET", /^\/applications\/a1$/, () => application);
  ipc.api("GET", /^\/interviews$/, () => ({ interviews: [interview("i1", "a1", "Northwind", 60)] }));
  ipc.api("GET", /^\/career-os\/connection$/, () => ({ connected: false, available: false }));
  ipc.api("GET", /^\/resumes$/, () => ({ base: resume("rb", "base", "Alex general.pdf"), versions: [] }));
  ipc.api("PATCH", /^\/applications\/a1$/, (_path, body) => {
    const values = body as Partial<ApplicationDetail> & { resume_version_id?: string };
    application = { ...application, ...values };
    if (values.resume_version_id) {
      const automatic = values.resume_version_id === "auto";
      const chosen = automatic ? application.versions.find(v => v.kind === "tailored") ?? application.versions[0] : application.versions.find(v => v.id === values.resume_version_id)!;
      application = { ...application, resume: { version_id: chosen.id, kind: chosen.kind, label: chosen.label, status: chosen.status, manual: !automatic } };
    }
    return application;
  });
  return { get: () => application, set: (next: ApplicationDetail) => { application = next; } };
}
const wrap = (props: React.ComponentProps<typeof Applications> = {}) => render(<ToastProvider><Applications {...props} /></ToastProvider>);

const roleMock = "Start mock interview for Backend engineer at Northwind";
const generalMock = "Start general mock interview";
async function openApplication() {
  await userEvent.click(await screen.findByRole("button", { name: /^Northwind Backend engineer/ }));
  return within(await screen.findByRole("region", { name: "Application" }));
}

describe("Interview prep workspace", () => {
  it("shows local application cards while the interview schedule is pending and keeps them if it fails", async () => {
    routes();
    let failSchedule!: (reason: Error) => void;
    ipc.api("GET", /^\/interviews$/, () => new Promise((_resolve, reject) => { failSchedule = reject; }));
    wrap();
    const card = await screen.findByRole("button", { name: /^Northwind Backend engineer/ });
    expect(card).toBeVisible();
    await act(async () => { failSchedule(new Error("Interview schedule offline")); });
    expect(await screen.findByText(/Interview schedule offline/)).toBeVisible();
    expect(card).toBeVisible();
  });

  const interviewSession = {
    id: "mock-1", status: "answering", setup: { topic: "General interview preparation" },
    questions: [{ id: "q1", text: "Which project are you proudest of?", kind: "experience", attempts: [], assistance: [], saved_for_later: false }],
    current_question_id: "q1", elapsed_seconds: 0, sources: [], spoken_language: "en",
    voice_available: false, speech_available: false,
  };
  function mockInterviewRoutes(withRole: boolean) {
    routes();
    if (!withRole) {
      ipc.api("GET", /^\/applications$/, () => ({ applications: [] }));
      ipc.api("GET", /^\/interviews$/, () => ({ interviews: [] }));
    }
    ipc.api("GET", /^\/ask\/context-options$/, () => ({ options: [] }));
    ipc.api("GET", /^\/practice\/context$/, () => ({ sources: [], notice: "" }));
    ipc.api("GET", /^\/practice\/sessions$/, () => ({ sessions: [] }));
    ipc.api("POST", /^\/practice\/sessions$/, (_path, body) => ({ ...interviewSession, setup: body }));
    ipc.api("POST", /^\/practice\/sessions\/mock-1\/actions$/, () => ({ ...interviewSession, status: "paused" }));
  }

  it("uses distinct accessible controls and glyphs for a live interview, mock practice, and Agents", async () => {
    mockWindows("main");
    routes();
    render(<ToastProvider><Shell tab="applications" onTab={vi.fn()} session={initial} profiles={{ profiles: [], here: null, current: null }}
      onSwitchProfile={vi.fn()} profileError={null} version={null} showDebug={false}>
      <Applications onStartInterview={vi.fn()} />
    </Shell></ToastProvider>);
    const mock = await screen.findByRole("button", { name: roleMock });
    const live = screen.getByRole("button", { name: "Start interview for Backend engineer at Northwind" });
    const agents = within(screen.getByRole("navigation", { name: "Main" })).getByRole("button", { name: "Agents" });
    const glyphs = [live, mock, agents].map(button => button.querySelector("svg")!);
    expect(glyphs.map(glyph => glyph.dataset.icon)).toEqual(["video", "practiceTarget", "bot"]);
    expect(new Set(glyphs.map(glyph => glyph.innerHTML)).size).toBe(3);
    for (const glyph of glyphs) expect(glyph).toHaveAttribute("aria-hidden", "true");
    expect(mock).toHaveAccessibleDescription(/practice with a simulated interviewer/i);
    expect(live).toHaveAccessibleDescription(/open session setup/i);
    const general = screen.getByRole("button", { name: generalMock });
    expect(general.querySelector("svg")).toHaveAttribute("data-icon", "practiceTarget");
    expect(general.getAttribute("aria-describedby")).toBe(mock.getAttribute("aria-describedby"));
    const actionPopovers = () => [...document.querySelectorAll('[role="tooltip"]')].filter(node => node.textContent?.includes("simulated interviewer"));
    expect(actionPopovers()).toHaveLength(0);
    act(() => mock.focus());
    expect(screen.getByRole("tooltip")).toHaveTextContent(/practice with a simulated interviewer/i);
    await userEvent.keyboard("{Escape}");
    expect(actionPopovers()).toHaveLength(0);
    expect(mock).toHaveFocus();
    expect(mock).toHaveAccessibleDescription(/practice with a simulated interviewer/i);
  });

  it("starts the current interview action from an already focused tracker shortcut", async () => {
    routes();
    const first = vi.fn(), current = vi.fn();
    const view = wrap({ onStartInterview: first });
    const shortcut = await screen.findByRole("button", { name: "Start interview for Backend engineer at Northwind" });
    act(() => shortcut.focus());
    view.rerender(<ToastProvider><Applications onStartInterview={current} /></ToastProvider>);
    expect(shortcut).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(current).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "a1" })));
    expect(first).not.toHaveBeenCalled();
  });

  it.each([
    { entry: "general", application: null, topic: "General interview preparation" },
    { entry: "role", application: "a1", topic: "Interview for Backend engineer" },
  ])("starts a $entry mock interview from its entry button with one click", async ({ application, topic }) => {
    mockInterviewRoutes(application !== null);
    render(<StrictMode><ToastProvider><CatalogProvider enabled><Applications /></CatalogProvider></ToastProvider></StrictMode>);
    const launch = await screen.findByRole("button", { name: application ? roleMock : generalMock });
    expect(launch).toHaveAccessibleDescription(/transcript/i);
    await userEvent.hover(launch);
    expect(await screen.findByRole("tooltip")).toHaveTextContent(/audio is discarded after transcription/i);
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("tooltip")).toBeNull();
    await userEvent.click(launch);

    expect(await screen.findByRole("region", { name: "Mock interview" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Start mock interview" })).not.toBeInTheDocument();
    const creates = ipc.apiCalls("POST").filter(call => call.path === "/practice/sessions");
    expect(creates).toHaveLength(1);
    expect(creates[0].body).toMatchObject({
      application_id: application, topic, interview_type: "behavioral", duration_minutes: 15, retain_audio: false,
    });
    await waitFor(() => expect(ipc.calls).toContainEqual({ cmd: "show_overlay", args: { show: true, followWorkspace: true } }));
  });

  it.each([true, false])("disables the mock interview entry during a real call (selected application: %s)", async withRole => {
    mockInterviewRoutes(withRole);
    wrap({ running: true });
    const launch = await screen.findByRole("button", { name: withRole ? roleMock : generalMock });
    expect(launch).toBeDisabled();
    expect(launch).toHaveAccessibleDescription(/finish the current session to start a mock interview/i);
    await userEvent.hover(launch);
    expect(screen.getByRole("tooltip")).toHaveTextContent(/finish the current session to start a mock interview/i);
    await userEvent.click(launch);
    expect(ipc.apiCalls("POST")).toHaveLength(0);
  });

  it("opens a completed mock interview from its application in session history", async () => {
    mockInterviewRoutes(true);
    const onReviewMock = vi.fn();
    ipc.api("POST", /^\/practice\/sessions\/mock-1\/actions$/, () => ({ ...interviewSession, status: "finished" }));
    wrap({ onReviewMock });
    await screen.findByRole("button", { name: roleMock });
    expect(screen.queryByRole("button", { name: /interview history/i })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: roleMock }));
    await userEvent.click(await screen.findByRole("button", { name: "End interview" }));
    await waitFor(() => expect(onReviewMock).toHaveBeenCalledExactlyOnceWith("mock-1"));
    expect(screen.queryByRole("combobox", { name: /history/i })).toBeNull();
    expect(ipc.apiCalls("GET").some(call => call.path === "/practice/sessions")).toBe(false);
  });

  it("keeps the application, resume and job description together without nested tabs", async () => {
    routes(); wrap();
    const application = await openApplication();
    expect(application.getByRole("heading", { name: "Backend engineer" })).toBeVisible();
    expect(screen.getByRole("dialog", { name: "Application details" })).toBeVisible();
    expect(screen.queryByRole("tab")).not.toBeInTheDocument();
    expect(application.getByRole("heading", { name: "Resume" })).toBeInTheDocument();
    expect(application.getByText("Northwind backend.pdf")).toBeInTheDocument();
    expect(application.getByRole("heading", { name: "Job description" })).toBeInTheDocument();
    expect(application.getByText("We build routing.")).toBeInTheDocument();
    expect(application.queryByRole("textbox")).not.toBeInTheDocument();
    expect(application.getByRole("button", { name: "Edit notes" })).toBeInTheDocument();
    expect(application.queryByRole("region", { name: "Interviews" })).not.toBeInTheDocument();
    await userEvent.click(application.getByRole("button", { name: "Application actions" }));
    expect(await screen.findByRole("menuitem", { name: /Delete application/ })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: /Schedule interview/ })).not.toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await userEvent.click(application.getByRole("button", { name: "Close application details" }));
    expect(within(screen.getByRole("group", { name: "Application board" })).queryByText("Northwind backend.pdf")).toBeNull();
    await userEvent.click(screen.getByRole("radio", { name: "List" }));
    expect(within(screen.getByRole("list", { name: "All applications" })).getByText("Northwind backend.pdf")).toBeVisible();
  });
  it("opens on the board, moves existing applications by stage, and retains the searchable list", async () => {
    const state = routes();
    state.set({ ...state.get(), career_os: { application_id: "external-1", pulled_at: "", content_hash: null } });
    wrap();
    const application = await screen.findByRole("button", { name: "Northwind Backend engineer" });
    expect(screen.getByRole("radio", { name: "Board" })).toBeChecked();
    expect(within(screen.getByRole("region", { name: "Applied" })).queryByText("From HubRuby")).toBeNull();
    expect(screen.getByRole("region", { name: "Offer" })).not.toContainElement(application);
    expect(screen.queryByRole("combobox", { name: /Stage for/ })).toBeNull();
    const applied = screen.getByRole("region", { name: "Applied" });
    expect(within(applied).getByRole("heading")).toHaveTextContent("Applied1");
    dragTrackerCard(application, screen.getByRole("region", { name: "Offer" }));
    const offer = within(screen.getByRole("region", { name: "Offer" }));
    expect(await offer.findByRole("button", { name: "Northwind Backend engineer" })).toBeVisible();
    expect(offer.getByRole("heading")).toHaveTextContent("Offer1");
    expect(within(applied).getByRole("heading")).toHaveTextContent("Applied0");
    expect(ipc.apiCalls("PATCH").map(({ path, body }) => ({ path, body }))).toEqual([{ path: "/applications/a1", body: { stage: "offer" } }]);
    await userEvent.click(screen.getByRole("radio", { name: "List" }));
    expect(within(screen.getByRole("list", { name: "All applications" })).getByText("Offer")).toBeVisible();
    await userEvent.type(screen.getByRole("searchbox"), "No match");
    expect(screen.getByRole("heading", { name: "No applications match" })).toBeVisible();
  });

  it("keeps a card in its original stage after a failed move and allows retry", async () => {
    routes(); wrap();
    const failure = () => { throw new Error("Save failed"); };
    ipc.api("PATCH", /^\/applications\/a1$/, failure);
    const card = await screen.findByRole("button", { name: "Northwind Backend engineer" });
    dragTrackerCard(card, screen.getByRole("region", { name: "Interview" }));
    expect(await screen.findByText(/Could not change the stage/)).toBeVisible();
    expect(within(screen.getByRole("region", { name: "Applied" })).getByRole("button", { name: "Northwind Backend engineer" })).toBeEnabled();
  });

  it("changes the paired resume inside the application and refreshes its summary", async () => {
    routes(); wrap(); await openApplication();
    await userEvent.click(await screen.findByRole("button", { name: "Change resume" }));
    const menu = within(screen.getByRole("menu", { name: "Choose resume" }));
    expect(menu.getByRole("menuitemradio", { name: "Automatic" })).toBeChecked();
    await userEvent.click(menu.getByRole("menuitemradio", { name: /Alex general.pdf/ }));
    await waitFor(() => expect(ipc.apiCalls("PATCH")[0].body).toEqual({ resume_version_id: "rb" }));
    expect(within(screen.getByRole("region", { name: "Resume" })).getByText("Alex general.pdf")).toBeInTheDocument();
  });
  it("keeps one attached résumé identity at rest and lets keyboard users return to its row", async () => {
    routes(); wrap(); await openApplication();
    const section = within(screen.getByRole("region", { name: "Resume" }));
    const trigger = section.getByRole("button", { name: "Change resume" });
    expect(section.getAllByText("Northwind backend.pdf")).toHaveLength(1);
    expect(screen.queryByRole("textbox", { name: "Resume text" })).toBeNull();
    trigger.focus();
    await userEvent.keyboard("{ArrowDown}");
    const menu = within(screen.getByRole("menu", { name: "Choose resume" }));
    await waitFor(() => expect(menu.getByRole("menuitemradio", { name: "Automatic" })).toHaveFocus());
    await userEvent.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}{Enter}");
    expect(screen.getByRole("menu", { name: "Resume actions" })).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.getByRole("menuitem", { name: "Actions for Northwind backend.pdf" })).toHaveFocus());
    await userEvent.keyboard("{Escape}");
    expect(trigger).toHaveFocus();
    expect(screen.getByRole("dialog", { name: "Application details" })).toBeVisible();
    await userEvent.click(trigger);
    // A pointer can switch menus between paints; the next Escape must go to the new menu.
    fireEvent.click(screen.getByRole("menuitem", { name: "Actions for Northwind backend.pdf" }));
    const back = within(screen.getByRole("menu", { name: "Resume actions" })).getByRole("menuitem", { name: "Northwind backend.pdf" });
    expect(back).toHaveFocus();
    fireEvent.keyDown(back, { key: "Escape" });
    expect(screen.getByRole("menuitem", { name: "Actions for Northwind backend.pdf" })).toHaveFocus();
    await userEvent.click(section.getByRole("heading", { name: "Resume" }));
    expect(screen.queryByRole("menu", { name: "Choose resume" })).toBeNull();
    expect(ipc.apiCalls("PATCH")).toHaveLength(0);
  });

  it("renames only the selected tailored version and returns focus to the compact row", async () => {
    const state = routes();
    const scope = { accountScope: "account", profile: "owner" };
    ipc.api("PATCH", /^\/resumes\/rt$/, (_path, body) => {
      const label = (body as {label: string}).label;
      const existing = state.get();
      state.set({ ...existing, resume: { ...existing.resume!, label }, versions: existing.versions.map(v => v.id === "rt" ? { ...v, label } : v) });
      return resume("rt", "tailored", label);
    });
    wrap({ workspaceScope: scope, hubRubyConnection: { available: false, connected: false } }); await openApplication();
    const trigger = screen.getByRole("button", { name: "Change resume" });
    await userEvent.click(trigger);
    expect(screen.queryByRole("menuitem", { name: "Actions for Alex general.pdf" })).toBeNull();
    await userEvent.click(screen.getByRole("menuitem", { name: "Actions for Northwind backend.pdf" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Rename…" }));
    const rename = within(screen.getByRole("dialog", { name: "Rename resume" }));
    await userEvent.clear(rename.getByRole("textbox"));
    await userEvent.type(rename.getByRole("textbox"), "Updated CV");
    await userEvent.click(rename.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(await within(screen.getByRole("region", { name: "Resume" })).findByText("Updated CV")).toBeVisible();
    const change = ipc.calls.find(call => call.args.method === "PATCH");
    expect(change?.args).toMatchObject({ path: "/resumes/rt", body: { label: "Updated CV" }, workspaceScope: scope });
  });

  it("restores the source résumé when returning from a manual default to Automatic", async () => {
    const state = routes();
    const app = state.get(), base = app.versions.find(version => version.kind === "base")!;
    const scope = { accountScope: "test-account", profile: "owner" };
    state.set({ ...app, source_resume: { kind: "tailored", label: "HubRuby CV", filename: "northwind.pdf" },
      versions: [base], resume: { version_id: base.id, kind: base.kind, label: base.label, status: base.status, manual: true } });
    wrap({ workspaceScope: scope, hubRubyConnection: { available: false, connected: false } }); await openApplication();
    const section = within(screen.getByRole("region", { name: "Resume" }));
    expect(section.getByText(base.label)).toBeVisible();
    await userEvent.click(section.getByRole("button", { name: "Change resume" }));
    await userEvent.click(screen.getByRole("menuitemradio", { name: "Automatic" }));
    expect(await section.findByText("HubRuby CV")).toBeVisible();
    expect(section.getByText("northwind.pdf")).toBeVisible();
    expect(ipc.calls.find(call => call.args.method === "PATCH")?.args).toMatchObject({
      path: "/applications/a1", body: { resume_version_id: "auto" }, workspaceScope: scope,
    });
    expect(ipc.apiCalls("POST")).toHaveLength(0);
  });

  it("uploads the chosen file for this application from the Add dialog", async () => {
    routes(); wrap(); await openApplication();
    const upload = vi.spyOn(api, "uploadDocument").mockResolvedValue({ id: "doc", kind: "resume", content_type: "application/pdf", status: "uploaded", created_at: "", job_id: "a1" });
    try {
      const change = screen.getByRole("button", { name: "Change resume" });
      await userEvent.click(change);
      await userEvent.click(screen.getByRole("menuitem", { name: "Add tailored resume…" }));
      const dialog = within(screen.getByRole("dialog", { name: "Add tailored resume" }));
      expect(dialog.getByRole("radio", { name: "Upload file" })).toBeChecked();
      expect(dialog.getByRole("button", { name: "Add resume" })).toBeDisabled();
      const cv = new File(["Fictional resume"], "northwind-cv.pdf", { type: "application/pdf" });
      await userEvent.upload(dialog.getByLabelText("Resume file"), cv);
      await userEvent.click(dialog.getByRole("button", { name: "Add resume" }));
      expect(upload).toHaveBeenCalledExactlyOnceWith("resume", cv, { application_id: "a1", label: "northwind-cv.pdf" });
      await waitFor(() => expect(change).toHaveFocus());
    } finally { upload.mockRestore(); }
  });

  it("edits the job description inline and returns to the saved document", async () => {
    routes(); wrap(); await openApplication();
    await userEvent.click(await screen.findByRole("button", { name: "Edit job description" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Job description" }), { target: { value: "Build reliable routing tools." } });
    await userEvent.click(screen.getByRole("button", { name: "Save description" }));
    expect(await screen.findByText("Build reliable routing tools.")).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Job description" })).not.toBeInTheDocument();
    expect(ipc.apiCalls("PATCH")[0].body).toEqual({ jd_text: "Build reliable routing tools." });
  });
  it("saves notes without overwriting identity or resume pairing", async () => {
    routes(); wrap(); await openApplication(); await userEvent.click(await screen.findByRole("button", { name: "Edit notes" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Session notes" }), { target: { value: "Mention cross-team work." } });
    await userEvent.click(screen.getByRole("button", { name: "Save notes" }));
    expect(await screen.findByText("Mention cross-team work.")).toBeInTheDocument();
    expect(ipc.apiCalls("PATCH")[0].body).toEqual({ note: "Mention cross-team work." });
  });
  it("adds and deletes an application-owned tailored resume from its change editor", async () => {
    const state = routes();
    ipc.api("POST", /^\/resumes$/, (_path, body) => {
      const values = body as { label: string };
      state.set({ ...state.get(), versions: [...state.get().versions, { id: "rt2", kind: "tailored", label: values.label, status: "extracted" }] });
      return resume("rt2", "tailored", values.label);
    });
    ipc.api("DELETE", /^\/resumes\/rt2$/, () => { state.set({ ...state.get(), versions: state.get().versions.filter(v => v.id !== "rt2") }); return null; });
    wrap(); await openApplication(); await userEvent.click(screen.getByRole("button", { name: "Change resume" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Add tailored resume…" }));
    const dialog = within(screen.getByRole("dialog", { name: "Add tailored resume" }));
    await userEvent.click(dialog.getByRole("radio", { name: "Paste text" }));
    await userEvent.type(screen.getByLabelText(/Resume name/), "Northwind v3");
    await userEvent.type(screen.getByLabelText("Resume text"), "Experience building routing products.");
    await userEvent.click(dialog.getByRole("button", { name: "Add resume" }));
    const changeResume = await screen.findByRole("button", { name: "Change resume" });
    await waitFor(() => expect(changeResume).toHaveFocus());
    await userEvent.click(changeResume);
    expect(await screen.findByRole("menuitem", { name: "Actions for Northwind v3" })).toBeInTheDocument();
    expect(ipc.apiCalls("POST")[0].body).toEqual({ kind: "tailored", application_id: "a1", label: "Northwind v3", text: "Experience building routing products." });
    await userEvent.click(screen.getByRole("menuitem", { name: "Actions for Northwind v3" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Delete…" }));
    expect(ipc.apiCalls("DELETE")).toHaveLength(0);
    await userEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete resume" }));
    await waitFor(() => expect(ipc.apiCalls("DELETE")).toHaveLength(1));
    await waitFor(() => expect(changeResume).toHaveFocus());
    await userEvent.click(changeResume);
    expect(screen.queryByRole("menuitem", { name: "Actions for Northwind v3" })).toBeNull();
    expect(ipc.apiCalls("DELETE")[0].path).toBe("/resumes/rt2");
  });
  it("replaces the shared resume through the Session editor", async () => {
    routes(); ipc.api("POST", /^\/resumes$/, () => resume("rb", "base", "New base"));
    const onChanged = vi.fn();
    render(<ToastProvider><SessionResumeEditor onClose={vi.fn()} onChanged={onChanged} /></ToastProvider>);
    await userEvent.click(await screen.findByRole("button", { name: "Replace resume" }));
    const dialog = await screen.findByRole("dialog", { name: "Replace the base resume" });
    await userEvent.type(within(dialog).getByLabelText("Resume text"), "My professional experience.");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save pasted text" }));
    await waitFor(() => expect(onChanged).toHaveBeenCalledOnce());
    expect(ipc.apiCalls("POST")[0].body).toEqual({ kind: "base", label: null, text: "My professional experience." });
  });
});
