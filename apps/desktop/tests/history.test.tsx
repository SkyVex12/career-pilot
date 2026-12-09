// History, the reference screen: its list states, filters, a call's detail, and deleting one.
import { mockConvertFileSrc } from "@tauri-apps/api/mocks";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { PracticeAudio, prepareForRealCall } from "../src/practiceAudio";
import type { HistorySession, SessionDetail as Detail, SessionItem } from "../src/api";
import { CatalogProvider, useCatalog } from "../src/Applications";
import { History, minutes, sessionLabels } from "../src/History";
import { historyStatus } from "../src/calls";
import { SessionNoteDrafts } from "../src/SessionNoteDrafts";
import { SessionDetail } from "../src/SessionDetail";
import { ToastProvider } from "../src/ui";
import { ipc, pending } from "./ipc";

const iso = "2026-10-29T19:29:00Z";
const displayedDate = new Intl.DateTimeFormat(undefined, {
  month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
}).format(new Date(iso));

function expectSessionTime(element: HTMLElement) {
  const time = element.querySelector("time");
  expect(time).toHaveAttribute("datetime", iso);
  expect(time?.textContent).toBe(displayedDate);
  expect(time).not.toHaveTextContent("2026");
}
const call = (id: string, mode: SessionItem["mode"], title: string | null, status: SessionItem["status"] = "ready", employer: string | null = null): SessionItem => ({
  id,
  mode,
  title,
  platform: "zoom",
  job_id: null,
  interview_id: null,
  employer_id: employer,
  store_transcript: true,
  started_at: iso,
  ended_at: status === "live" ? null : iso,
  billed_seconds: 52 * 60,
  me_audio_status: "live",
  status,
});

function routes(sessions: HistorySession[], next: string | null = null) {
  ipc.api("GET", /^\/sessions$/, (path) => (path.includes("before=") ? { sessions: [call("old", "meeting", "Older one")], next_before: null } : { sessions, next_before: next }));
  ipc.api("GET", /^\/employers$/, () => ({ employers: [{ id: "e1", name: "Fernhill Logistics" }] }));
  ipc.api("GET", /^\/sessions\/live$/, () => ({ sessions: [] }));
}

async function chooseKind(label: "Live job interviews" | "Mock interviews" | "Work") {
  await userEvent.click(screen.getByRole("combobox", { name: "Session type" }));
  await userEvent.click(screen.getByRole("option", { name: label }));
}

const view = (props: Partial<Parameters<typeof History>[0]> = {}) =>
  render(
    <ToastProvider>
      <History running={false} liveId={null} onOpenLive={async () => {}} {...props} />
    </ToastProvider>,
  );

describe("History list", () => {
  it("replays a saved answer on demand, and stops and disables speech while a local call runs", async () => {
    const user = userEvent.setup();
    const voice = { lang: "fr-CA", localService: true };
    const synth = { getVoices: () => [{ lang: "en-US", localService: true }, voice], addEventListener: vi.fn(), removeEventListener: vi.fn(), speak: vi.fn(), cancel: vi.fn() };
    vi.stubGlobal("speechSynthesis", synth);
    vi.stubGlobal("SpeechSynthesisUtterance", class { constructor(public text: string) {} });
    try {
      let running = false;
      ipc.handle("live_status", () => ({ running, captures_audio: running }));
      routes([call("saved", "interview", "Saved call")]);
      ipc.api("GET", /^\/sessions\/saved$/, () => ({ ...call("saved", "interview", "Saved call"), spoken_language: "fr", questions: 1, outputs: { summary: "Done." } }));
      ipc.api("GET", /^\/sessions\/saved\/replay$/, () => ({ session_id: "saved", stored: true, started_at: iso, segments: [],
        questions: [{ id: "q1", offset_ms: 0, text: "What happened?", type: "other", answer_strategy: "adaptive_hybrid",
          fast: { text: "We recovered. [n:ab]", source: "model", refs: [], expanded: false },
          deep: { text: "Recovery took ten minutes.", source: "model", refs: [], expanded: true }, feedback: null }] }));
      const tree = (running: boolean) => <ToastProvider><History running={running} liveId={running ? "other" : null} onOpenLive={async () => {}} /></ToastProvider>;
      const result = render(tree(false));
      await user.click(await screen.findByRole("button", { name: /^Open Saved call/ }));
      await user.click(await screen.findByRole("tab", { name: "Replay" }));
      const read = await screen.findByRole("button", { name: "Read answer aloud" });
      expect(synth.speak).not.toHaveBeenCalled();
      await user.click(read);
      expect(synth.speak.mock.calls[0][0]).toMatchObject({ text: "We recovered.", voice });
      await user.click(screen.getByRole("button", { name: "Review expert response" }));
      await user.click(screen.getByRole("button", { name: "Stop reading answer" }));
      expect(synth.cancel).toHaveBeenCalledTimes(1);
      await user.click(screen.getByRole("button", { name: "Read answer aloud" }));
      expect(synth.speak.mock.calls[1][0]).toMatchObject({ text: "Recovery took ten minutes.", voice });
      await user.click(screen.getByRole("button", { name: "Return to original answer" }));
      await user.click(screen.getByRole("button", { name: "Read answer aloud" }));
      expect(synth.cancel).toHaveBeenCalledTimes(2);
      expect(synth.speak.mock.calls[2][0]).toMatchObject({ text: "We recovered.", voice });
      let launchDone!: () => void;
      let launching!: Promise<void>;
      await act(async () => { launching = prepareForRealCall(() => new Promise<void>(done => { launchDone = done; })); });
      expect(synth.cancel).toHaveBeenCalledTimes(3);
      const practice = new PracticeAudio();
      await expect(practice.start()).rejects.toThrow("live call capture");
      await expect(practice.speak("YQ==", "audio/mpeg")).rejects.toThrow("live call capture");
      await user.click(screen.getByRole("button", { name: "Read answer aloud" }));
      expect(synth.speak).toHaveBeenCalledTimes(3);
      expect(await screen.findByRole("alert")).toHaveTextContent("Replay and practice audio are available when live call capture is idle.");
      running = true;
      await act(async () => { launchDone(); await launching; });
      // Native accepted the call, but this window has not received its live event yet.
      await user.click(screen.getByRole("button", { name: "Read answer aloud" }));
      expect(synth.speak).toHaveBeenCalledTimes(3);
      running = false;
      await user.click(screen.getByRole("button", { name: "Read answer aloud" }));
      result.rerender(tree(true));
      expect(synth.cancel).toHaveBeenCalledTimes(4);
      expect(screen.queryByRole("button", { name: /read.*answer/i })).toBeNull();
      result.rerender(tree(false));
      expect(await screen.findByRole("button", { name: "Read answer aloud" })).toBeEnabled();
      expect(synth.speak).toHaveBeenCalledTimes(4);
    } finally { vi.unstubAllGlobals(); }
  });

  const mockRow: HistorySession = {
    ...call("shared-id", "interview", "Team leadership"), mode: "mock_interview",
    practice_status: "finished", billed_seconds: 0, elapsed_seconds: 128,
    job_title: "Engineering lead", company: "Northwind",
  };
  const mockSession = {
    id: mockRow.id, status: "finished", setup: { topic: "Team leadership" },
    created_at: iso, elapsed_seconds: 128, spoken_language: "en", sources: [],
    questions: [{ id: "q1", text: "How did you resolve a disagreement?", kind: "experience",
      saved_for_later: false, assistance: [], source: { kind: "transcript", id: "source-1" },
      attempts: [{ id: "a1", answer: "I asked each teammate for their perspective.", assistance: [],
        feedback: { rubric_version: "v1", dimensions: { clarity: 3 }, strengths: ["Clear example"],
          improvements: [], excerpts: [], uncertainty: [] },
        comparison: { comparable: false, note: "Coaching conditions differ.", summary: "Your evidence is more concrete.",
          improvements: ["Added a measured outcome."], remaining_gaps: ["Explain the other option."],
          evidence: { previous: ["It worked."], current: ["Twice as many users."] },
          dimensions: { evidence: { previous: 1, current: 3 } } } }] }],
  };
  it("reviews a mock in the shared list and detail, with its transcript and feedback, even when two session types share an id", async () => {
    routes([call(mockRow.id, "meeting", "Planning"), mockRow]);
    ipc.api("GET", /^\/practice\/sessions\/shared-id$/, () => mockSession);
    ipc.api("GET", /^\/ask\/sources\/transcript\/source-1$/, () => ({ content: "Original interview question." }));
    ipc.api("POST", /^\/practice\/sessions\/shared-id\/actions$/, () => ({
      ...mockSession, questions: [{ ...mockSession.questions[0], saved_for_later: true }],
    }));
    view();
    const list = await screen.findByRole("list", { name: "Session history" });
    expect(within(list).getAllByRole("button")).toHaveLength(2);
    expect(within(list).getByRole("button", { name: /Planning/ })).toHaveTextContent("Work");
    const mock = within(list).getByRole("button", { name: /Team leadership/ });
    expect(within(mock).getByText("Mock", { exact: true })).toBeVisible();
    expect(within(mock).getByText("Engineering lead", { exact: true })).toBeVisible();
    expect(within(mock).getByText("Northwind", { exact: true })).toBeVisible();
    expect(mock).toHaveTextContent("Northwind · Team leadership");
    expect(mock).toHaveAccessibleName(/Mock interview/);
    expect(mock.querySelector(".history-session-icon svg")).toHaveAttribute("data-icon", "practiceTarget");
    expect(mock).toHaveTextContent("2 min");
    expect(within(list).queryByText(/^(Ready|Completed)$/)).toBeNull();
    expectSessionTime(mock);
    await chooseKind("Mock interviews");
    expect(within(list).queryByText("Planning")).toBeNull();
    await userEvent.click(mock);
    await screen.findByRole("heading", { name: "Engineering lead" });
    expect(screen.getByTitle("Mock interview")).toBeVisible();
    expect(await screen.findByRole("tablist", { name: "Session review" })).toBeVisible();
    expect(screen.queryByText(/^(Ready|Completed)$/)).toBeNull();
    expectSessionTime(screen.getByRole("article"));
    expect(screen.queryByRole("combobox", { name: /history/i })).toBeNull();
    expect(ipc.apiCalls("POST")).toHaveLength(0);
    await userEvent.click(screen.getByRole("button", { name: "View original transcript" }));
    expect(await within(screen.getByRole("dialog")).findByText("Original interview question.")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Close" }));
    await userEvent.click(screen.getByRole("button", { name: "Save question" }));
    expect(await screen.findByRole("button", { name: "Saved question", pressed: true })).toBeVisible();
    await userEvent.click(screen.getByRole("tab", { name: "Transcript" }));
    expect(screen.getByText("Interviewer")).toBeVisible();
    expect(screen.getByText("You")).toBeVisible();
    expect(screen.getByText(mockSession.questions[0].attempts[0].answer)).toBeVisible();
    await userEvent.click(screen.getByRole("tab", { name: "Feedback" }));
    expect(screen.getByText("Clear example")).toBeVisible();
    await userEvent.click(screen.getByText("Progress since the previous attempt"));
    expect(screen.getByText("Coaching conditions differ.")).toBeVisible();
    expect(screen.getByText("Added a measured outcome.")).toBeVisible();
    expect(screen.getByText("Explain the other option.")).toBeVisible();
    expect(ipc.apiCalls("GET").some(r => r.path === "/sessions/shared-id")).toBe(false);
    await userEvent.click(screen.getByRole("button", { name: "← Session history" }));
    expect(await screen.findByRole("button", { name: /Team leadership/ })).toBeVisible();
    expect(screen.queryByText("Planning")).toBeNull();
  });

  it("opens a just-finished interview outside the loaded page once and returns to the same history filters", async () => {
    routes([]);
    ipc.api("GET", /^\/practice\/sessions\/shared-id$/, () => ({ ...mockSession, status: "paused" }));
    const resume = vi.fn();
    window.addEventListener("copilot:open-practice", resume);
    try {
      const mount = view({ focusMock: { id: mockRow.id, n: 1 } });
      const resumeButton = await screen.findByRole("button", { name: "Resume mock interview" });
      expect(resumeButton.querySelector("svg")).toHaveAttribute("data-icon", "practiceTarget");
      await userEvent.click(resumeButton);
      expect(resume.mock.calls[0][0].detail).toEqual({ session_id: mockRow.id });
      await userEvent.click(screen.getByRole("button", { name: "Retry question" }));
      expect(resume.mock.calls[1][0].detail).toEqual({ session_id: mockRow.id, question_id: "q1" });
      await userEvent.click(screen.getByRole("button", { name: "← Session history" }));
      mount.rerender(<ToastProvider><History running={false} liveId={null} onOpenLive={async () => {}} focusMock={{ id: mockRow.id, n: 1 }} /></ToastProvider>);
      expect(await screen.findByRole("heading", { name: "Session history" })).toHaveClass("ui-visually-hidden");
      expect(screen.queryByRole("tab", { name: "Transcript" })).toBeNull();
    } finally {
      window.removeEventListener("copilot:open-practice", resume);
    }
  });

  it("confirms deletion and refreshes the combined list via the mock-specific endpoint", async () => {
    let removed = false;
    routes([]);
    ipc.api("GET", /^\/sessions$/, () => ({ sessions: removed ? [] : [mockRow], next_before: null }));
    ipc.api("GET", /^\/practice\/sessions\/shared-id$/, () => mockSession);
    ipc.api("DELETE", /^\/practice\/sessions\/shared-id$/, () => { removed = true; return null; });
    view();
    await userEvent.click(await screen.findByRole("button", { name: /Team leadership/ }));
    await userEvent.click(await screen.findByRole("button", { name: "More actions" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Delete session…" }));
    expect(ipc.apiCalls("DELETE")).toEqual([]);
    await userEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete session" }));
    expect(await screen.findByRole("heading", { name: "No sessions yet" })).toBeVisible();
    expect(ipc.apiCalls("DELETE")[0].path).toBe("/practice/sessions/shared-id");
  });

  it("discards an outstanding source read when another mock interview opens", async () => {
    routes([]);
    let resolve!: (value: unknown) => void;
    ipc.api("GET", /^\/practice\/sessions\/shared-id$/, () => mockSession);
    ipc.api("GET", /^\/practice\/sessions\/next$/, () => ({ ...mockSession, id: "next", setup: { topic: "Next interview" } }));
    ipc.api("GET", /^\/ask\/sources\/transcript\/source-1$/, () => new Promise(done => { resolve = done; }));
    const mount = view({ focusMock: { id: mockRow.id, n: 1 } });
    await userEvent.click(await screen.findByRole("button", { name: "View original transcript" }));
    await waitFor(() => expect(resolve).toBeDefined());
    mount.rerender(<ToastProvider><History running={false} liveId={null} onOpenLive={async () => {}} focusMock={{ id: "next", n: 2 }} /></ToastProvider>);
    await screen.findByRole("heading", { name: "Next interview" });
    await act(async () => resolve({ content: "Old source excerpt" }));
    expect(screen.queryByText("Old source excerpt")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });
  it("returns to the list after switching tabs and preserves an unfinished note when the call is reopened", async () => {
    routes([call("s1", "interview", "Northwind technical")]);
    ipc.api("GET", /^\/sessions\/s1$/, () => ({ ...call("s1", "interview", "Northwind technical"), questions: 6, notes: "", outputs: { summary: "It went well." } }));
    const tree = (active: boolean, scope = "account-a") => <ToastProvider><SessionNoteDrafts key={scope}><History active={active} running={false} liveId={null} onOpenLive={async () => {}} /></SessionNoteDrafts></ToastProvider>;
    const result = render(tree(true));
    await userEvent.click(await screen.findByRole("button", { name: /^Open Northwind technical/ }));
    await userEvent.type(await screen.findByRole("textbox", { name: "Session notes" }), "Follow up next week");
    result.rerender(tree(false));
    result.rerender(tree(true));
    expect(await screen.findByRole("heading", { name: "Session history" })).toHaveClass("ui-visually-hidden");
    expect(screen.queryByRole("tablist", { name: "Session review" })).not.toBeInTheDocument();
    await userEvent.click(await screen.findByRole("button", { name: /^Open Northwind technical/ }));
    expect(await screen.findByRole("textbox", { name: "Session notes" })).toHaveValue("Follow up next week");
    expect(ipc.apiCalls().some(c => c.method === "PUT")).toBe(false);
    // Drafts never cross an account/profile boundary.
    result.rerender(tree(true, "account-b"));
    await userEvent.click(await screen.findByRole("button", { name: /^Open Northwind technical/ }));
    expect(await screen.findByRole("textbox", { name: "Session notes" })).toHaveValue("");
  });

  it("loading: a skeleton in the list's place", () => {
    ipc.api("GET", /.*/, () => pending());
    view();
    expect(screen.getByRole("status")).toHaveTextContent("Loading sessions");
  });

  it("error: what failed and a Retry that loads again", async () => {
    let fail = true;
    routes([call("s1", "interview", "Northwind technical")]);
    ipc.api("GET", /^\/sessions$/, () => {
      if (fail) throw "The API did not answer (HTTP 502)";
      return { sessions: [call("s1", "interview", "Northwind technical")], next_before: null };
    });
    view();
    expect(await screen.findByRole("alert")).toHaveTextContent("HTTP 502");
    fail = false;
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("button", { name: /^Open Northwind technical/ })).toBeInTheDocument();
  });

  it("empty: says what will appear", async () => {
    routes([]);
    view();
    expect(await screen.findByRole("heading", { name: "No sessions yet" })).toBeInTheDocument();
  });

  it("signed out: asks to sign in, calls nothing", async () => {
    let asked = false;
    view({ ready: false, onSignIn: () => (asked = true) });
    await userEvent.click(screen.getByRole("button", { name: "Open settings" }));
    expect(asked).toBe(true);
    expect(ipc.apiCalls()).toHaveLength(0);
  });

  it("loaded: rows in words, filters, older calls", async () => {
    routes([call("s1", "interview", "Northwind technical"), call("s2", "standup", null, "processing", "e1")], "cursor");
    view();
    const list = await screen.findByRole("list", { name: "Session history" });
    expect(within(list).getByText("Northwind technical")).toBeInTheDocument();
    expect(await within(list).findByRole("button", { name: /Standup Fernhill Logistics/ })).toBeInTheDocument();
    expect(within(list).getByText("Processing")).toBeVisible();
    expect(within(list).getByText("Processing").closest(".ui-badge")).toBeNull();
    const summary = screen.getByRole("group", { name: "Loaded session summary" });
    expect(summary).toHaveTextContent("2 sessions loaded");
    expect(summary).toHaveTextContent("2 completed");
    expect(ipc.apiCalls().some(c => c.path.startsWith("/usage"))).toBe(false);

    expect(screen.queryByLabelText("Standups")).toBeNull();
    expect(screen.queryByLabelText("Meetings")).toBeNull();
    await chooseKind("Work");
    expect(screen.queryByText("Northwind technical")).not.toBeInTheDocument();
    expect(screen.getByText("Standup")).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Load older sessions" }));
    expect(await screen.findByText("Older one")).toBeInTheDocument();
    expect(screen.getByText("Standup")).toBeVisible();
    await chooseKind("Live job interviews");
    expect(screen.getByText("Northwind technical")).toBeVisible();
    expect(screen.queryByText("Standup")).toBeNull();
    expect(screen.queryByText("Older one")).toBeNull();
  });

  it("opening a call shows its detail, and Back returns", async () => {
    routes([call("s1", "interview", "Northwind technical")]);
    ipc.api("GET", /^\/sessions\/s1$/, () => ({ ...call("s1", "interview", "Northwind technical"), questions: 6, outputs: { summary: "It went well." } }) satisfies Detail);
    ipc.api("GET", /^\/sessions\/s1\/replay$/, () => ({ session_id: "s1", stored: true, started_at: iso, segments: [], questions: [] }));
    view();
    await userEvent.click(await screen.findByRole("button", { name: /^Open Northwind technical/ }));
    expect(await screen.findByRole("heading", { name: "Northwind technical" })).toBeInTheDocument();
    expect(await screen.findByText("It went well.")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "← Session history" }));
    expect(await screen.findByRole("list", { name: "Session history" })).toBeInTheDocument();
  });

  it("distinguishes the type of each session from its status across rows, search and detail", async () => {
    const ordinary = call("ordinary", "interview", " Interview ", "live");
    routes([ordinary, { ...mockRow, title: "Interview" }, { ...call("work", "meeting", "Planning"), company: "AssetPanda" }]);
    ipc.api("GET", /^\/sessions\/live$/, () => ({ sessions: [{ ...ordinary, connected: true }] }));
    ipc.api("GET", /^\/sessions\/ordinary$/, () => ({ ...ordinary, status: "ready", questions: 0, outputs: {} }));
    view();
    const list = within(await screen.findByRole("list", { name: "Session history" }));
    const live = list.getByRole("button", { name: /General interview Live job interview/ });
    expect(live.querySelector(".history-session-icon svg")).toHaveAttribute("data-icon", "video");
    expect(within(live).getByText("Live", { exact: true })).toBeVisible();
    expect(within(live).getByText("In progress")).toBeVisible();
    const work = within(list.getByRole("button", { name: /Planning Work/ }));
    expect(work.getByText("AssetPanda", { exact: true })).toBeVisible();
    const bannerTitle = await screen.findByText("Live now: General interview");
    const liveNow = bannerTitle.closest<HTMLElement>('[role="status"]')!;
    expect(within(liveNow).getByTitle("Live job interview")).toBeVisible();
    expectSessionTime(liveNow);
    const search = screen.getByRole("searchbox", { name: "Search sessions" });
    await userEvent.type(search, "mock");
    expect(list.getAllByRole("listitem")).toHaveLength(1);
    expect(list.getByRole("button", { name: /Engineering lead Mock interview/ })).toBeVisible();
    await userEvent.clear(search);
    await userEvent.type(search, "live job interview");
    expect(list.getAllByRole("listitem")).toHaveLength(1);
    await userEvent.click(list.getByRole("button", { name: /General interview/ }));
    expect(await screen.findByRole("heading", { name: "General interview" })).toBeVisible();
    expect(screen.getByTitle("Live job interview")).toBeVisible();
    expectSessionTime(screen.getByRole("article"));
  });

  it("finds a session by its displayed local month, day and time", async () => {
    routes([call("one", "meeting", "Operations review"), {
      ...call("two", "meeting", "Design review"), started_at: "2026-11-05T09:08:00Z",
    }]);
    view();
    const list = within(await screen.findByRole("list", { name: "Session history" }));
    expectSessionTime(list.getByRole("button", { name: /Operations review/ }));
    await userEvent.type(screen.getByRole("searchbox", { name: "Search sessions" }), displayedDate);
    expect(list.getAllByRole("listitem")).toHaveLength(1);
    expect(list.getByRole("button", { name: /Operations review/ })).toBeVisible();
  });

  it("shows and searches the exact role and meeting names for calls at the same company", async () => {
    const interview = { ...call("s1", "interview", "Technical panel"), company: "Northwind", job_title: "Staff Engineer, Data Platform" };
    const meeting = { ...call("s2", "meeting", "Q4 design review"), company: "Northwind", job_title: "Staff Designer" };
    routes([interview, meeting]);
    ipc.api("GET", /^\/sessions\/s1$/, () => ({ ...interview, questions: 0, outputs: {} }));
    ipc.api("GET", /^\/sessions\/live$/, () => ({ sessions: [{ ...meeting, connected: true }] }));
    view();
    const list = await screen.findByRole("list", { name: "Session history" });
    expect(within(list).getByTitle(interview.job_title)).toHaveTextContent(interview.job_title);
    expect(within(list).getByTitle("Q4 design review")).toHaveTextContent("Q4 design review");
    expect(await screen.findByText("Live now: Q4 design review")).toBeVisible();
    expect(within(list).getByText("Northwind · Staff Designer")).toBeVisible();

    const search = screen.getByRole("searchbox", { name: "Search sessions" });
    await userEvent.type(search, "designer northwind");
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
    expect(within(list).getByTitle("Q4 design review")).toBeVisible();
    await userEvent.clear(search);
    await userEvent.type(search, "panel platform");
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
    await userEvent.click(within(list).getByRole("button", { name: /^Open Staff Engineer/ }));
    expect(await screen.findByRole("heading", { name: interview.job_title })).toBeVisible();
    expect(screen.getByText("Northwind", { exact: true })).toBeVisible();
    expect(screen.getByText(/Technical panel/)).toBeVisible();
    expect(screen.getByTitle("Live job interview")).toBeVisible();
  });

  it("uses previously loaded workspace names for legacy calls and respects explicit empty server fields", async () => {
    const job = { ...call("job", "interview", null), job_id: "a1" };
    const interview = { ...call("round", "interview", "Panel"), interview_id: "i2" };
    const work = call("work", "standup", null, "ready", "e1");
    const unnamed = { ...work, id: "unnamed", title: "Private meeting", job_title: null, company: null };
    routes([job, interview, work, unnamed]);
    ipc.api("GET", /^\/applications$/, () => ({ applications: [{ id: "a1", role: "Lead Product Designer", company: "Northwind" }] }));
    ipc.api("GET", /^\/interviews$/, () => ({ interviews: [{ id: "i2", job_id: "a2", title: "Senior Data Engineer", company: "Northwind" }] }));
    ipc.api("GET", /^\/employers$/, () => ({ employers: [{ id: "e1", title: "Support Lead", name: "Fernhill" }] }));
    ipc.api("GET", /^\/sessions\/round$/, () => ({ ...interview, questions: 0, outputs: {} }));
    function SetupCatalog() {
      const catalog = useCatalog();
      return <p>{catalog.applications && "Catalog loaded"}</p>;
    }
    const tree = (setup: boolean) => <ToastProvider><CatalogProvider enabled={setup}>{setup ? <SetupCatalog /> :
      <History running={false} liveId={null} onOpenLive={async () => {}} />}</CatalogProvider></ToastProvider>;
    const result = render(tree(true));
    await screen.findByText("Catalog loaded");
    result.rerender(tree(false));
    const list = await screen.findByRole("list", { name: "Session history" });
    expect(within(list).getByTitle("Lead Product Designer")).toBeVisible();
    expect(await within(list).findByTitle("Support Lead")).toBeVisible();
    expect(within(list).getByRole("button", { name: /Private meeting/ })).not.toHaveTextContent(/Fernhill|Support Lead/);
    await userEvent.type(screen.getByRole("searchbox"), "engineer northwind");
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
    await userEvent.click(within(list).getByRole("button", { name: /^Open Senior Data Engineer/ }));
    expect(await screen.findByRole("heading", { name: "Senior Data Engineer" })).toBeVisible();
    const catalogReads = ipc.apiCalls("GET").filter(call => /^\/(applications|interviews)/.test(call.path));
    expect(catalogReads.map(call => call.path).sort()).toEqual(["/applications", "/interviews"]);
  });

  it("loads exact saved application names when opening History first and the session lacks role and company", async () => {
    const linked = { ...call("linked", "interview", "Technical panel"), job_id: "app-2", job_title: null, company: null };
    routes([linked]);
    let finish!: (result: unknown) => void;
    ipc.api("GET", /^\/applications$/, () => new Promise(resolve => { finish = resolve; }));
    ipc.api("GET", /^\/interviews$/, () => ({ interviews: [] }));
    view();
    const list = within(await screen.findByRole("list", { name: "Session history" }));
    expect(list.queryByRole("button", { name: "Add role and company" })).toBeNull();
    await waitFor(() => expect(finish).toBeDefined());
    await act(async () => finish({ applications: [
      { id: "other", role: "Unrelated role", company: "Other employer" },
      { id: "app-2", role: "Data engineer", company: "Fernhill" },
    ] }));
    expect(await list.findByTitle("Data engineer")).toBeVisible();
    expect(list.getByText("Fernhill")).toBeVisible();
    expect(list.queryByText("Unrelated role")).toBeNull();
    expect(list.queryByRole("button", { name: /Add role/ })).toBeNull();
  });

  it("ignores a late application lookup after switching workspaces", async () => {
    const row = { ...call("shared-session-id", "interview", "Panel"), job_id: "shared-app-id" };
    routes([row]);
    let first!: (data: unknown) => void;
    ipc.api("GET", /^\/applications$/, () => new Promise(resolve => { first = resolve; }));
    ipc.api("GET", /^\/interviews$/, () => ({ interviews: [] }));
    const tree = (scope: string) => <ToastProvider><CatalogProvider key={scope} enabled={false}>
      <History running={false} liveId={null} onOpenLive={async () => {}} />
    </CatalogProvider></ToastProvider>;
    const mounted = render(tree("first-profile"));
    await waitFor(() => expect(first).toBeDefined());
    ipc.api("GET", /^\/applications$/, () => ({ applications: [{ id: row.job_id, role: "Workspace two role", company: "Workspace two company" }] }));
    mounted.rerender(tree("second-profile"));
    expect(await screen.findByTitle("Workspace two role")).toBeVisible();
    await act(async () => first({ applications: [{ id: row.job_id, role: "Private first role", company: "Private first company" }] }));
    expect(screen.queryByText(/Private first/)).toBeNull();
    expect(screen.getByText("Workspace two company")).toBeVisible();
  });

  it("shows base resume for an unnamed interview and edits its title without adding a row action", async () => {
    const row = { ...call("base", "interview", null), resume_kind: "base" as const, history_title: null as string | null };
    routes([row]);
    ipc.api("PATCH", /^\/sessions\/base\/title$/, (_path, body) => {
      row.history_title = (body as { title: string | null }).title;
      return { history_title: row.history_title };
    });
    const scope = { accountScope: "owner", profile: "work" };
    view({ workspaceScope: scope });
    const list = within(await screen.findByRole("list", { name: "Session history" }));
    const title = list.getByRole("button", { name: "Edit title: General interview" });
    expect(list.getByText("Base resume")).toBeVisible();
    expect(list.queryByRole("button", { name: /Add role|Add company/ })).toBeNull();
    expect(title.querySelector("svg")).toBeNull();
    expect(title.closest("button button")).toBeNull();
    title.focus();
    await userEvent.keyboard("{Enter}");
    const input = list.getByRole("textbox", { name: "Session title" });
    expect(input).toHaveFocus();
    await userEvent.keyboard("Discard this{Escape}");
    expect(list.getByRole("button", { name: "Edit title: General interview" })).toHaveFocus();
    expect(ipc.apiCalls("PATCH")).toHaveLength(0);
    await userEvent.keyboard("{Enter}");
    await userEvent.keyboard(" Recruiter screen {Enter}");
    expect(await list.findByRole("button", { name: "Edit title: Recruiter screen" })).toHaveFocus();
    expect(list.getByText("Base resume")).toBeVisible();
    expect(ipc.apiCalls("PATCH")).toEqual([{ method: "PATCH", path: "/sessions/base/title", body: { title: "Recruiter screen" } }]);
    expect(ipc.calls.find(entry => entry.args.method === "PATCH")?.args.workspaceScope).toEqual(scope);
    await userEvent.keyboard("{Enter}");
    await userEvent.clear(list.getByRole("textbox", { name: "Session title" }));
    await userEvent.tab();
    expect(await list.findByRole("button", { name: "Edit title: General interview" })).toBeVisible();
    expect(ipc.apiCalls("PATCH")[1].body).toEqual({ title: null });
  });

  it("keeps a failed title in place for retry and preserves role and company after the rename", async () => {
    const row = { ...call("named", "interview", "Technical panel"), job_title: "Engineer", company: "Northwind",
      history_title: null as string | null };
    routes([row]);
    let attempts = 0;
    ipc.api("PATCH", /^\/sessions\/named\/title$/, (_path, body) => {
      if (++attempts === 1) throw new Error("Unable to save");
      expect(body).toEqual({ title: "Phone screen" });
      row.history_title = "Phone screen";
      return { history_title: row.history_title };
    });
    view();
    const list = within(await screen.findByRole("list", { name: "Session history" }));
    await userEvent.click(list.getByRole("button", { name: "Edit title: Engineer" }));
    await userEvent.keyboard("Phone screen{Enter}");
    expect(await list.findByRole("alert")).toHaveTextContent("Unable to save");
    expect(list.getByRole("textbox", { name: "Session title" })).toHaveValue("Phone screen");
    await userEvent.keyboard("{Enter}");
    expect(await list.findByRole("button", { name: "Edit title: Phone screen" })).toBeVisible();
    expect(list.getByRole("button", { name: /^Open Phone screen/ })).toHaveAccessibleName(/Northwind · Engineer · Technical panel/);
    expect(ipc.apiCalls("PATCH")).toHaveLength(2);
  });

  it("opens a clicked review after its pending title save, reading the newly saved title", async () => {
    const row = { ...call("waiting", "interview", null), history_title: null as string | null };
    routes([row]);
    let finish!: () => void;
    ipc.api("GET", /^\/sessions\/waiting$/, () => ({ ...row, questions: 0, outputs: {} }));
    ipc.api("PATCH", /^\/sessions\/waiting\/title$/, () => new Promise(resolve => { finish = () => {
      row.history_title = "Panel review";
      resolve({ history_title: row.history_title });
    }; }));
    view();
    await userEvent.click(await screen.findByRole("button", { name: "Edit title: General interview" }));
    await userEvent.keyboard("Panel review");
    await userEvent.click(screen.getByRole("button", { name: /^Open General interview/ }));
    expect(screen.getByRole("textbox", { name: "Session title" })).toHaveAttribute("readonly");
    expect(ipc.apiCalls("GET").some(call => call.path === "/sessions/waiting")).toBe(false);
    await act(async () => finish());
    expect(await screen.findByRole("heading", { name: /Panel review/ })).toBeVisible();
    expect(ipc.apiCalls("PATCH")).toHaveLength(1);
  });

  it("offers no identity writes for in-progress sessions or in a read-only workspace", async () => {
    const row = { ...call("shared", "interview", "Panel"), can_edit_interview_identity: false };
    routes([row, call("running", "interview", "Underway", "live")]);
    ipc.api("GET", /^\/sessions\/shared$/, () => ({ ...row, questions: 0, outputs: {} }));
    view();
    const list = within(await screen.findByRole("list"));
    expect(list.queryByRole("button", { name: /^Edit title:|Add role|Add company/ })).toBeNull();
    await userEvent.click(list.getByRole("button", { name: /Panel/ }));
    expect(await screen.findByRole("heading", { name: "Panel" })).toBeVisible();
    expect(screen.queryByRole("button", { name: /(?:Edit|Add) role/ })).toBeNull();
    expect(ipc.apiCalls("PATCH")).toHaveLength(0);
  });

  it("honors an explicitly cleared current identity even when the application has a company", async () => {
    const row = { ...call("corrected", "interview", null), job_title: "Analyst", company: null,
      job_id: "app-1", can_edit_interview_identity: true };
    routes([row]);
    ipc.api("GET", /^\/applications$/, () => ({ applications: [{ id: "app-1", role: "Analyst", company: "Former company" }] }));
    view();
    const list = within(await screen.findByRole("list"));
    expect(list.getByTitle("Analyst")).toBeVisible();
    expect(list.queryByRole("button", { name: "Add company" })).toBeNull();
    expect(list.getByRole("button", { name: "Edit title: Analyst" })).toBeVisible();
    expect(list.queryByText("Former company")).toBeNull();
    expect(ipc.apiCalls().some(c => c.path === "/applications")).toBe(false);
  });

  it("corrects a missing company and reloads the selected history view without changing the role or session title", async () => {
    const original = { ...call("missing", "interview", "Systems panel"), job_title: "Security engineer", company: null as string | null };
    routes([original]);
    ipc.api("GET", /^\/sessions\/missing$/, () => ({ ...original, questions: 0, outputs: {} }));
    ipc.api("GET", /^\/applications$/, () => ({ applications: [] }));
    let fail = true;
    ipc.api("PATCH", /^\/sessions\/missing\/interview-identity$/, (_path, body) => {
      expect(body).toEqual({ company: "Northwind" });
      if (fail) { fail = false; throw new Error("Please retry"); }
      original.company = "Northwind"; return { job_title: original.job_title, company: original.company };
    });
    view();
    await screen.findByRole("list");
    await chooseKind("Live job interviews");
    await userEvent.type(screen.getByRole("searchbox"), "Systems");
    await userEvent.click(screen.getByRole("button", { name: /^Open Security engineer/ }));
    await userEvent.click(await screen.findByRole("button", { name: "More actions" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Edit role and company" }));
    const editor = within(await screen.findByRole("dialog", { name: "Interview role and company" }));
    expect(editor.getByRole("textbox", { name: "Role" })).toHaveValue("Security engineer");
    expect(editor.getByRole("button", { name: "Save" })).toBeDisabled();
    await userEvent.type(editor.getByRole("textbox", { name: "Company" }), " Northwind ");
    await userEvent.click(editor.getByRole("button", { name: "Save" }));
    expect(await editor.findByRole("alert")).toHaveTextContent("Please retry");
    await userEvent.click(editor.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Northwind")).toBeVisible();
    expect(screen.queryByRole("dialog")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "← Session history" }));
    expect(screen.getByRole("searchbox")).toHaveValue("Systems");
    expect(screen.getByRole("combobox", { name: "Session type" })).toHaveTextContent("Live job interviews");
    expect(screen.getByTitle("Security engineer")).toBeVisible();
    expect(screen.getByText("Northwind")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Add company" })).toBeNull();
  });

  it("fills missing names only after an explicit application choice and allows cancelling without a write", async () => {
    const unknown = call("old", "interview", null);
    routes([unknown]);
    ipc.api("GET", /^\/sessions\/old$/, () => ({ ...unknown, questions: 0, outputs: {} }));
    ipc.api("GET", /^\/applications$/, () => ({ applications: [{ id: "app-1", role: "Data engineer", company: "Fernhill" }] }));
    view();
    await userEvent.click(await screen.findByRole("button", { name: /^Open General interview/ }));
    await userEvent.click(await screen.findByRole("button", { name: "More actions" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Edit role and company" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Interview role and company" }));
    expect(dialog.getByRole("textbox", { name: "Role" })).toHaveValue("");
    await userEvent.click(await dialog.findByRole("combobox", { name: "Fill from an application" }));
    await userEvent.click(screen.getByRole("option", { name: "Fernhill · Data engineer" }));
    expect(dialog.getByRole("textbox", { name: "Role" })).toHaveValue("Data engineer");
    expect(dialog.getByRole("textbox", { name: "Company" })).toHaveValue("Fernhill");
    await userEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    expect(ipc.apiCalls("PATCH")).toHaveLength(0);
    expect(screen.getByRole("heading", { name: "General interview" })).toBeVisible();
  });

  it("keeps workspace totals across filtered pages and requests oldest calls from the start", async () => {
    routes([]);
    const counts = { total: 80, completed: 78, active: 2 };
    const newest = call("recent", "interview", "Recent interview");
    const oldest = call("oldest", "standup", "Kickoff");
    const live = call("live", "meeting", "Current call", "live");
    ipc.api("GET", /^\/sessions$/, path => {
      const params = new URLSearchParams(path.split("?")[1]);
      const sessions = params.get("state") === "active" ? [live] :
        params.get("order") === "oldest" || params.get("cursor") ? [oldest] : [newest];
      return { sessions, next_before: null, next_cursor: params.get("cursor") ? null : "next",
        counts: params.has("include_counts") ? counts : undefined };
    });
    view();
    await screen.findByText("Recent interview");
    const summary = screen.getByRole("group", { name: "Session summary" });
    expect(summary).toHaveTextContent("80 sessions");
    expect(summary).toHaveTextContent("78 completed");
    expect(summary).toHaveTextContent("2 active");
    await userEvent.click(screen.getByRole("button", { name: "Load older sessions" }));
    await screen.findByText("Kickoff");
    expect(summary).toHaveTextContent("80 sessions");
    await userEvent.click(screen.getByRole("radio", { name: "Active" }));
    await screen.findByText("Current call");
    expect(screen.queryByText("Kickoff")).toBeNull();
    expect(summary).toHaveTextContent("80 sessions");
    await userEvent.click(screen.getByRole("radio", { name: "Completed" }));
    await screen.findByText("Recent interview");
    await userEvent.click(screen.getByRole("button", { name: "Sort by date: newest first" }));
    await screen.findByText("Kickoff");
    expect(screen.getByRole("button", { name: "Load newer sessions" })).toBeVisible();
    const requests = ipc.apiCalls().filter(c => c.path.startsWith("/sessions?"));
    expect(requests[requests.length - 1].path).toContain("state=completed");
    expect(requests[requests.length - 1].path).toContain("order=oldest");
  });

  it("keeps loaded legacy pages while filtering locally, then honors the same view after a server upgrade", async () => {
    routes([]);
    const newest = call("new", "meeting", "Budget review");
    const older = call("old", "standup", "Planning", "processing");
    const active = call("active", "meeting", "Live call", "live");
    let upgraded = false;
    ipc.api("GET", /^\/sessions$/, path => {
      const q = new URLSearchParams(path.split("?")[1]);
      const counts = upgraded && q.has("include_counts") ? { total: 3, active: 1, completed: 2 } : undefined;
      if (upgraded && q.get("state") === "completed" && q.get("order") === "oldest") {
        return { sessions: [older, newest], counts, next_before: null };
      }
      if (q.has("before")) return { sessions: [older], next_before: null };
      return { sessions: [newest, active], counts, next_before: iso };
    });
    view();
    await screen.findByText("Budget review");
    await userEvent.click(screen.getByRole("button", { name: "Load older sessions" }));
    await screen.findByText("Planning");
    await userEvent.click(screen.getByRole("radio", { name: "Completed" }));
    await userEvent.click(screen.getByRole("button", { name: "Sort by date: newest first" }));
    const rows = () => within(screen.getByRole("list", { name: "Session history" })).queryAllByRole("button");
    expect(rows()).toHaveLength(2);
    expect(rows()[0]).toHaveTextContent("Planning");
    expect(ipc.apiCalls().filter(c => c.path.startsWith("/sessions?"))).toHaveLength(2);
    upgraded = true;
    await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(ipc.apiCalls().some(c => c.path.includes("order=oldest") && c.path.includes("state=completed"))).toBe(true));
    await screen.findByText("Planning");
    expect(rows()[0]).toHaveTextContent("Planning");
  });

  it("refreshes the visible history when the local call ends", async () => {
    routes([]);
    let ended = false;
    ipc.api("GET", /^\/sessions$/, () => ({
      sessions: [call("local", "meeting", "Local call", ended ? "processing" : "live")],
      counts: { total: 1, active: ended ? 0 : 1, completed: ended ? 1 : 0 }, next_before: null,
    }));
    const mounted = view({ running: true, liveId: "local" });
    await screen.findByText("In progress");
    ended = true;
    mounted.rerender(<ToastProvider><History running={false} liveId={null} onOpenLive={async () => {}} /></ToastProvider>);
    await screen.findByText("Processing");
    expect(screen.getByRole("group", { name: "Session summary" })).toHaveTextContent("1 completed");
    const reads = ipc.calls.filter(c => c.cmd === "api_call" && String(c.args.path).startsWith("/sessions?"));
    expect(reads[reads.length - 1].args).toMatchObject({ refresh: true, wake: false });
  });

  it("uses opaque older-page cursors and preserves loaded pages during an explicit refresh", async () => {
    routes([]);
    ipc.api("GET", /^\/sessions$/, path => path.includes("cursor=opaque") ? {
      sessions: [call("old", "meeting", "Older call")], next_before: null, next_cursor: null,
    } : { sessions: [call("new", "meeting", "Newest call")], next_before: null, next_cursor: "opaque" });
    view();
    await screen.findByText("Newest call");
    await userEvent.click(screen.getByRole("button", { name: "Load older sessions" }));
    await screen.findByText("Older call");
    await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Refresh" })).not.toBeDisabled());
    expect(screen.getByText("Older call")).toBeVisible();
    const reads = ipc.calls.filter(call => call.cmd === "api_call" && String(call.args.path).startsWith("/sessions?"));
    expect(reads.map(call => call.args.path)).toEqual(["/sessions?limit=20&include_counts=true&include_mock=true", "/sessions?limit=20&cursor=opaque&include_mock=true", "/sessions?limit=20&include_counts=true&include_mock=true", "/sessions?limit=20&cursor=opaque&include_mock=true"]);
    expect(reads.slice(-2).every(call => call.args.refresh === true)).toBe(true);
  });

  it("searches loaded calls and keeps older calls reachable with a filter", async () => {
    routes([call("s1", "interview", "Northwind technical"), call("s2", "standup", null, "ready", "e1")], "cursor");
    view();
    await screen.findByRole("list", { name: "Session history" });
    await userEvent.type(screen.getByRole("searchbox", { name: "Search sessions" }), "Fernhill");
    expect(screen.queryByText("Northwind technical")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Standup Fernhill Logistics/ })).toBeInTheDocument();
    await chooseKind("Live job interviews");
    expect(screen.getByRole("heading", { name: "No matching sessions" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Load older sessions" })).toBeEnabled();
    await userEvent.click(screen.getByRole("button", { name: "Clear search" }));
    await chooseKind("Work");
    await userEvent.click(screen.getByRole("button", { name: "Load older sessions" }));
    expect(await screen.findByText("Older one")).toBeInTheDocument();
  });
});

describe("A call's detail", () => {
  const ready = (over: Partial<Detail> = {}): Detail => ({
    ...call("s1", "interview", "Northwind technical"),
    questions: 6,
    notes: "",
    outputs: { summary: "Summary text.", feedback: "Feedback text." },
    ...over,
  });

  it("plays a device recording before the transcript or summary is available", async () => {
    mockConvertFileSrc("windows");
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    ipc.api("GET", /^\/sessions\/s1$/, () => pending());
    const clip = { id: "clip-1", session_id: "s1", mode: "screen", started_at_ms: Date.now(), duration_ms: 65000, size_bytes: 45000 };
    ipc.handle("recording_list", () => [clip]);
    render(<ToastProvider><SessionDetail sessionId="s1" /></ToastProvider>);
    await userEvent.click(screen.getByRole("tab", { name: "Recordings" }));
    expect(await screen.findByText("Screen and audio")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Play" }));
    const player = screen.getByLabelText("Session recording");
    expect(player.tagName).toBe("VIDEO");
    expect(player).toHaveAttribute("src", "http://recording.localhost/s1/clip-1");
    expect(player).toHaveAttribute("controls");
    expect(ipc.calls.some(c => c.cmd === "recording_open")).toBe(false);
    await userEvent.click(screen.getByRole("button", { name: "Close player" }));
    expect(screen.queryByLabelText("Session recording")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Play" }));
    fireEvent.error(screen.getByLabelText("Session recording"));
    await userEvent.click(screen.getByRole("button", { name: "Open in system player" }));
    expect(ipc.calls).toContainEqual({ cmd: "recording_open", args: { sessionId: "s1", id: clip.id } });
    await userEvent.click(screen.getByRole("button", { name: "Show in folder" }));
    expect(ipc.calls).toContainEqual({ cmd: "recording_reveal", args: { sessionId: "s1", id: clip.id } });
    await userEvent.click(screen.getByRole("button", { name: "Delete" }));
    await userEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete recording" }));
    expect(await screen.findByText("No recordings on this device")).toBeVisible();
    expect(ipc.apiCalls("DELETE")).toHaveLength(0);
  });

  it("switches the inline player between an older audio clip and a screen recording", async () => {
    mockConvertFileSrc("windows");
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    ipc.api("GET", /^\/sessions\/s1$/, () => ready());
    const base = { session_id: "s1", started_at_ms: Date.now(), duration_ms: 65000, size_bytes: 45000 };
    ipc.handle("recording_list", () => [{ ...base, id: "audio", mode: "audio" }, { ...base, id: "video", mode: "screen" }]);
    render(<ToastProvider><SessionDetail sessionId="s1" /></ToastProvider>);
    await userEvent.click(screen.getByRole("tab", { name: "Recordings" }));
    const row = (label: string) => within(screen.getByText(label).closest("li")!);
    await screen.findByText("Audio recording");
    await userEvent.click(row("Audio recording").getByRole("button", { name: "Play" }));
    expect(screen.getByLabelText("Session recording").tagName).toBe("AUDIO");
    await userEvent.click(row("Screen and audio").getByRole("button", { name: "Play" }));
    expect(screen.getAllByLabelText("Session recording")).toHaveLength(1);
    expect(screen.getByLabelText("Session recording").tagName).toBe("VIDEO");
  });

  it("loads recordings for a session with transcript retention off", async () => {
    ipc.api("GET", /^\/sessions\/s1$/, () => ready({ store_transcript: false }));
    ipc.handle("recording_list", () => []);
    render(<ToastProvider><SessionDetail sessionId="s1" /></ToastProvider>);
    await screen.findByText("Summary text.");
    expect(screen.queryByRole("tab", { name: "Transcript" })).toBeNull();
    await userEvent.click(screen.getByRole("tab", { name: "Recordings" }));
    expect(await screen.findByText("No recordings on this device")).toBeVisible();
    expect(ipc.apiCalls().some(c => c.path.endsWith("/replay"))).toBe(false);
  });

  it("waiting: says what it waits for", () => {
    ipc.api("GET", /^\/sessions\/s1$/, () => pending());
    render(<SessionDetail sessionId="s1" />);
    expect(screen.getByRole("status")).toHaveTextContent("Ending the session…");
  });

  it("shows supported review tabs for a session that includes a legacy email draft", async () => {
    const saved = ready();
    ipc.api("GET", /^\/sessions\/s1$/, () => ({ ...saved, outputs: { ...saved.outputs, follow_up_email: "Hi Jordan," } }));
    ipc.api("GET", /^\/sessions\/s1\/replay$/, () => ({
      session_id: "s1",
      stored: true,
      started_at: iso,
      segments: [{ channel: "them", seg_id: 1, start_ms: 2000, end_ms: 5000, text: "Tell me about an outage." }],
      questions: [],
    }));
    render(
      <ToastProvider>
        <SessionDetail sessionId="s1" />
      </ToastProvider>,
    );
    expect(await screen.findByText("Summary text.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy" })).toBeInTheDocument();
    expect(screen.queryByText("Hi Jordan,")).not.toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: /follow.up/i })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("tab", { name: "Feedback" }));
    expect(screen.getByText("Feedback text.")).toBeInTheDocument();
    expect(screen.queryByText("Summary text.")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("tab", { name: "Transcript" }));
    expect(await screen.findByText("Tell me about an outage.")).toBeInTheDocument();
  });

  it("copies the complete transcript in time order without per-entry actions", async () => {
    const user = userEvent.setup();
    ipc.api("GET", /^\/sessions\/s1$/, () => ready());
    ipc.api("GET", /^\/sessions\/s1\/replay$/, () => ({
      session_id: "s1", stored: true, started_at: iso, questions: [],
      segments: [
        { channel: "me", seg_id: 2, start_ms: 62000, end_ms: 65000, text: "First line.\nSecond line." },
        { channel: "them", seg_id: 1, start_ms: 59000, end_ms: 61000, text: "How did you approach it?" },
      ],
    }));
    render(<ToastProvider><SessionDetail sessionId="s1" /></ToastProvider>);
    await user.click(await screen.findByRole("tab", { name: "Transcript" }));
    await screen.findByText("How did you approach it?");
    const panel = screen.getByRole("tabpanel", { name: "Transcript" });
    expect(within(panel).getAllByRole("button")).toHaveLength(1);
    expect(within(panel).getAllByRole("listitem")).toHaveLength(2);
    await user.click(within(panel).getByRole("button", { name: "Copy" }));
    expect(await navigator.clipboard.readText()).toBe("0:59 Them: How did you approach it?\n1:02 You: First line.\nSecond line.");
    expect(await screen.findByText("Copied")).toBeVisible();
  });

  it("does not offer transcript copying while loading or when no speech was stored", async () => {
    const user = userEvent.setup();
    let finish!: (value: unknown) => void;
    ipc.api("GET", /^\/sessions\/s1$/, () => ready());
    ipc.api("GET", /^\/sessions\/s1\/replay$/, () => new Promise(resolve => { finish = resolve; }));
    render(<SessionDetail sessionId="s1" />);
    await user.click(await screen.findByRole("tab", { name: "Transcript" }));
    const panel = screen.getByRole("tabpanel", { name: "Transcript" });
    expect(within(panel).getByRole("status")).toHaveTextContent("Loading the transcript");
    expect(within(panel).queryByRole("button", { name: "Copy" })).toBeNull();
    await act(async () => finish({ session_id: "s1", stored: true, started_at: iso, questions: [], segments: [] }));
    expect(await within(panel).findByText("Nothing was transcribed")).toBeVisible();
    expect(within(panel).queryByRole("button", { name: "Copy" })).toBeNull();
  });

  it.each(["success", "refused", "throws"])("handles clipboard fallback %s without leaving a temporary editor or losing focus", async result => {
    const user = userEvent.setup();
    const write = vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("Unavailable"));
    const previous = Object.getOwnPropertyDescriptor(document, "execCommand");
    const fallback = vi.fn(() => {
      expect(document.querySelector<HTMLTextAreaElement>("textarea[readonly]")?.value).toBe("Summary text.");
      if (result === "throws") throw new Error("Blocked");
      return result === "success";
    });
    Object.defineProperty(document, "execCommand", { configurable: true, value: fallback });
    try {
      ipc.api("GET", /^\/sessions\/s1$/, () => ready());
      render(<ToastProvider><SessionDetail sessionId="s1" /></ToastProvider>);
      const copy = await screen.findByRole("button", { name: "Copy" });
      await user.click(copy);
      expect(fallback).toHaveBeenCalledWith("copy");
      expect(document.querySelector("textarea[readonly]")).toBeNull();
      expect(screen.getByRole("textbox", { name: "Session notes" })).toHaveValue("");
      expect(copy).toHaveFocus();
      if (result === "success") expect(await screen.findByText("Copied")).toBeVisible();
      else {
        expect(await screen.findByText("Could not copy. Select the text and copy it manually.")).toBeVisible();
        expect(screen.queryByText("Copied")).toBeNull();
      }
    } finally {
      write.mockRestore();
      if (previous) Object.defineProperty(document, "execCommand", previous);
      else Reflect.deleteProperty(document, "execCommand");
    }
  });
  it("no transcript stored: outputs stay available without replay requests", async () => {
    ipc.api("GET", /^\/sessions\/s1$/, () => ready({ store_transcript: false }));
    render(<SessionDetail sessionId="s1" />);
    expect(await screen.findByText(/transcript was not stored/)).toBeInTheDocument();
    expect(screen.getByRole("tablist", { name: "Session review" })).toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: "Transcript" })).not.toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: "Replay" })).not.toBeInTheDocument();
    expect(ipc.apiCalls().some((c) => c.path.endsWith("/replay"))).toBe(false);
  });

  it("edits notes in Summary and preserves the draft across tab changes, save, reload and discard", async () => {
    let saved = "Original note";
    ipc.api("GET", /^\/sessions\/s1$/, () => ready({ store_transcript: false, notes: saved }));
    ipc.api("PUT", /^\/sessions\/s1\/notes$/, (_path, body) => ({ notes: saved = (body as { text: string }).text }));
    const view = render(<SessionDetail sessionId="s1" />);
    await screen.findByText("Summary text.");
    const summary = screen.getByRole("tabpanel", { name: "Summary" });
    expect(screen.queryByRole("tab", { name: "Notes" })).not.toBeInTheDocument();
    expect(within(summary).getByRole("textbox", { name: "Session notes" })).toHaveValue("Original note");
    await userEvent.type(screen.getByLabelText("Session notes"), " + follow up");
    await userEvent.click(screen.getByRole("tab", { name: "Feedback" }));
    expect(screen.queryByRole("textbox", { name: "Session notes" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("tab", { name: "Summary" }));
    expect(screen.getByLabelText("Session notes")).toHaveValue("Original note + follow up");
    await userEvent.click(screen.getByRole("button", { name: "Save notes" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Save notes" })).toBeDisabled());
    expect(ipc.apiCalls("PUT")[0]).toMatchObject({ path: "/sessions/s1/notes", body: { text: "Original note + follow up" } });
    await userEvent.type(screen.getByLabelText("Session notes"), " discard this");
    await userEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(screen.getByLabelText("Session notes")).toHaveValue(saved);
    view.unmount();
    render(<SessionDetail sessionId="s1" />);
    await screen.findByText("Summary text.");
    expect(screen.getByLabelText("Session notes")).toHaveValue(saved);
  });

  it.each([{}, { feedback: "A follow-up point." }])("keeps notes in Summary when no written summary was generated (%j)", async outputs => {
    ipc.api("GET", /^\/sessions\/s1$/, () => ready({ outputs, notes: "Saved reminder" }));
    render(<SessionDetail sessionId="s1" />);
    await userEvent.click(await screen.findByRole("tab", { name: "Summary" }));
    const summary = screen.getByRole("tabpanel", { name: "Summary" });
    expect(await within(summary).findByRole("textbox", { name: "Session notes" })).toHaveValue("Saved reminder");
  });

  it("failed note saves preserve the draft and Retry saves it", async () => {
    let fail = true;
    ipc.api("GET", /^\/sessions\/s1$/, () => ready({ store_transcript: false, notes: "" }));
    ipc.api("PUT", /^\/sessions\/s1\/notes$/, (_path, body) => {
      if (fail) throw "Connection lost";
      return { notes: (body as { text: string }).text };
    });
    render(<SessionDetail sessionId="s1" />);
    await screen.findByText("Summary text.");
    await userEvent.type(screen.getByLabelText("Session notes"), "Keep this draft");
    await userEvent.click(screen.getByRole("button", { name: "Save notes" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Connection lost");
    expect(screen.getByLabelText("Session notes")).toHaveValue("Keep this draft");
    fail = false;
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(screen.getByRole("button", { name: "Save notes" })).toBeDisabled();
  });

  it("standup report opens first and feedback has its own tab", async () => {
    ipc.api("GET", /^\/sessions\/s1$/, () => ready({ mode: "standup", store_transcript: false, outputs: { summary: "Session summary", standup_report: "Yesterday: finished migration.", feedback: "Keep the update short." } }));
    render(<SessionDetail sessionId="s1" />);
    expect(await screen.findByText("Yesterday: finished migration.")).toBeInTheDocument();
    expect(screen.queryByText("Keep the update short.")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("tab", { name: "Feedback" }));
    expect(screen.getByText("Keep the update short.")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("tab", { name: "Summary" }));
    const summary = screen.getByRole("tabpanel", { name: "Summary" });
    expect(within(summary).getByText("Session summary")).toBeVisible();
    expect(within(summary).getByRole("textbox", { name: "Session notes" })).toBeVisible();
  });

  it("returning to past calls confirms before discarding unsaved notes", async () => {
    let closed = false;
    ipc.api("GET", /^\/sessions\/s1$/, () => ready({ store_transcript: false, notes: "" }));
    render(<SessionDetail sessionId="s1" onClose={() => { closed = true; }} />);
    await screen.findByText("Summary text.");
    await userEvent.type(screen.getByLabelText("Session notes"), "Unsaved follow-up");
    await userEvent.click(screen.getByRole("button", { name: "← Session history" }));
    expect(closed).toBe(false);
    await userEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Cancel" }));
    expect(screen.getByLabelText("Session notes")).toHaveValue("Unsaved follow-up");
    await userEvent.click(screen.getByRole("button", { name: "← Session history" }));
    await userEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Discard notes" }));
    await waitFor(() => expect(closed).toBe(true));
  });

  it("switching sessions resets the Notes draft to that call's saved notes", async () => {
    ipc.api("GET", /^\/sessions\/s1$/, () => ready({ store_transcript: false, notes: "First call" }));
    ipc.api("GET", /^\/sessions\/s2$/, () => ready({ id: "s2", store_transcript: false, notes: "Second call", outputs: { summary: "Second summary" } }));
    const view = render(<SessionDetail sessionId="s1" />);
    await screen.findByText("Summary text.");
    await userEvent.type(await screen.findByLabelText("Session notes"), " extra");
    view.rerender(<SessionDetail sessionId="s2" />);
    await screen.findByText("Second summary");
    expect(await screen.findByLabelText("Session notes")).toHaveValue("Second call");
  });

  it("delete asks first, then deletes", async () => {
    ipc.api("GET", /^\/sessions\/s1$/, () => ready({ store_transcript: false }));
    ipc.api("DELETE", /^\/sessions\/s1$/, () => null);
    let deleted = false;
    render(<SessionDetail sessionId="s1" onDeleted={() => (deleted = true)} />);
    await screen.findByText("Summary text.");
    await userEvent.click(screen.getByRole("button", { name: "More actions" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Delete session…" }));
    expect(ipc.apiCalls("DELETE")).toHaveLength(0);
    await userEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete session" }));
    await waitFor(() => expect(deleted).toBe(true));
    expect(ipc.apiCalls("DELETE")[0].path).toBe("/sessions/s1");
  });
});

describe("History helpers", () => {
  it("titles, minutes and status in words", () => {
    expect(sessionLabels(call("a", "standup", null, "ready", "e1"), { company: "Fernhill" })).toEqual({ title: "Standup session", context: "Fernhill" });
    expect(sessionLabels(call("a", "interview", null))).toEqual({ title: "General interview", context: "" });
    expect(sessionLabels({ mode: "interview", title: "  INTERVIEW ", job_title: "Technical lead", company: "Fernhill" })).toEqual({ title: "Technical lead", context: "Fernhill" });
    expect(sessionLabels({ mode: "interview", title: "Leadership panel", job_title: "Interview" })).toEqual({ title: "Leadership panel", context: "" });
    expect(sessionLabels({ mode: "mock_interview", title: "Interview" })).toEqual({ title: "Interview", context: "" });
    expect(sessionLabels({ mode: "meeting", title: "  ", job_title: "Team Lead", company: "Fernhill" })).toEqual({ title: "Team Lead", context: "Fernhill" });
    expect(minutes(call("a", "interview", null))).toBe("52 min");
    expect(minutes(call("a", "interview", null, "live"))).toBe("");
    expect(historyStatus("ready")).toBeNull();
    expect(historyStatus("finished")).toBeNull();
    expect(historyStatus("processing")).toBe("Processing");
    expect(historyStatus("failed")).toBe("Needs attention");
  });
});

describe("History accessibility", () => {
  it("has no axe violations, loaded and in a call's detail", async () => {
    const axe = (await import("axe-core")).default;
    const check = async () => {
      const r = await axe.run(document.body, { rules: { "color-contrast": { enabled: false }, region: { enabled: false } } });
      return r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`);
    };
    routes([call("s1", "interview", "Northwind technical"), call("s2", "standup", null, "processing", "e1")], "cursor");
    ipc.api("GET", /^\/sessions\/s1$/, () => ({ ...call("s1", "interview", "Northwind technical"), questions: 6, outputs: { summary: "It went well.", feedback: "Clear answer." } }) satisfies Detail);
    ipc.api("GET", /^\/sessions\/s1\/replay$/, () => ({ session_id: "s1", stored: true, started_at: iso, segments: [], questions: [] }));
    view();
    await screen.findByRole("list", { name: "Session history" });
    expect(await check()).toEqual([]);
    await userEvent.click(screen.getByRole("button", { name: /^Open Northwind technical/ }));
    await screen.findByText("It went well.");
    expect(await check()).toEqual([]);
  });
});

  it("shows an honest empty state for old metadata-only summaries, without a fake Copy action", async () => {
    ipc.api("GET", /^\/sessions\/s1$/, () => ({ ...call("s1", "interview", "Audio test"), questions: 0, notes: "", outputs: { summary: "Interview of about 1 minutes. No questions detected.\n\nThe transcript was not stored for this session, so there is no written summary." } }));
    ipc.api("GET", /^\/sessions\/s1\/replay$/, () => ({ session_id: "s1", stored: true, started_at: iso, segments: [], questions: [] }));
    render(<SessionDetail sessionId="s1" />);
    expect(await screen.findByRole("heading", { name: "No conversation was captured" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Copy" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Add session notes" }));
    expect(within(screen.getByRole("tabpanel", { name: "Summary" })).getByRole("textbox", { name: "Session notes" })).toHaveFocus();
  });
