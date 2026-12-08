import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import { describe, expect, it, vi } from "vitest";
import type { ApplicationDetail } from "../src/api";
import { Applications, CatalogProvider } from "../src/Applications";
import { SessionResumeEditor } from "../src/Resumes";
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
      const chosen = application.versions.find(v => v.id === values.resume_version_id)!;
      application = { ...application, resume: { version_id: chosen.id, kind: chosen.kind, label: chosen.label, status: chosen.status, manual: true } };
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
    await waitFor(() => expect(ipc.calls).toContainEqual({ cmd: "show_overlay", args: { show: true } }));
  });

  it.each([true, false])("disables the mock interview entry during a real call (selected application: %s)", async withRole => {
    mockInterviewRoutes(withRole);
    wrap({ running: true });
    const launch = await screen.findByRole("button", { name: withRole ? roleMock : generalMock });
    expect(launch).toBeDisabled();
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
    expect(screen.getByRole("heading", { name: "Interview Tracker" })).toHaveClass("ui-visually-hidden");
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
    await userEvent.click(application.getByRole("button", { name: "Applications" }));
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
    expect(within(screen.getByRole("region", { name: "Applied" })).getByText("From HubRuby")).toBeVisible();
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
    dragTrackerCard(card, screen.getByRole("region", { name: "Interviewing" }));
    expect(await screen.findByText(/Could not change the stage/)).toBeVisible();
    expect(within(screen.getByRole("region", { name: "Applied" })).getByRole("button", { name: "Northwind Backend engineer" })).toBeEnabled();
  });

  it("changes the paired resume inside the application and refreshes its summary", async () => {
    routes(); wrap(); await openApplication();
    await userEvent.click(await screen.findByRole("button", { name: "Change resume" }));
    await userEvent.click(screen.getByRole("combobox", { name: "Resume for this application" }));
    await userEvent.click(screen.getByRole("option", { name: "Default: Alex general.pdf" }));
    await waitFor(() => expect(ipc.apiCalls("PATCH")[0].body).toEqual({ resume_version_id: "rb" }));
    expect(within(screen.getByRole("region", { name: "Resume" })).getByText("Alex general.pdf")).toBeInTheDocument();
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
    await userEvent.click(screen.getByRole("button", { name: "Add tailored resume" }));
    await userEvent.type(screen.getByLabelText(/Resume name/), "Northwind v3");
    await userEvent.type(screen.getByLabelText("Resume text"), "Experience building routing products.");
    await userEvent.click(screen.getByRole("button", { name: "Add pasted resume" }));
    expect(await screen.findByRole("button", { name: "Actions for Northwind v3" })).toBeInTheDocument();
    expect(ipc.apiCalls("POST")[0].body).toEqual({ kind: "tailored", application_id: "a1", label: "Northwind v3", text: "Experience building routing products." });
    await userEvent.click(screen.getByRole("button", { name: "Actions for Northwind v3" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Delete…" }));
    expect(ipc.apiCalls("DELETE")).toHaveLength(0);
    await userEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete resume" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Actions for Northwind v3" })).not.toBeInTheDocument());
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
