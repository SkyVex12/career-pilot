import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { Practice } from "../src/Practice";
import { ipc } from "./ipc";

afterEach(() => vi.unstubAllGlobals());
const fixture = () => ({ id: "p1", status: "answering", setup: { topic: "Engineering" }, questions: [{ id: "q1", text: "Describe a tradeoff.", kind: "experience", attempts: [], assistance: [], saved_for_later: false }], current_question_id: "q1", elapsed_seconds: 0, sources: [], spoken_language: "en", voice_available: false, speech_available: false });
function setup() { ipc.api("GET", /^\/practice\/context$/, () => ({ sources: [], notice: "" })); ipc.api("GET", /^\/ask\/context-options/, () => ({ options: [] })); }

it("prepares a mock setup selection under its workspace without launching a mock", async () => {
  setup();
  const workspace = { accountScope: "account-one", profile: "delegate" };
  ipc.api("GET", /^\/ask\/context-options/, () => ({ options: [{ id: "role1", label: "Alder engineer" }, { id: "role2", label: "Juniper planner" }] }));
  ipc.api("PATCH", /^\/applications\/role2$/, () => ({}));
  const page = <Practice active running={false} workspaceScope={workspace} />;
  const view = render(page);
  await screen.findByRole("option", { name: "Alder engineer", hidden: true });
  expect(ipc.apiCalls("PATCH")).toEqual([]);
  await userEvent.click(screen.getByRole("combobox", { name: "Application" }));
  await userEvent.click(screen.getByRole("option", { name: "Juniper planner" }));
  await waitFor(() => expect(ipc.apiCalls("PATCH")).toEqual([
    { method: "PATCH", path: "/applications/role2", body: { prepare_for_session: true, preparation_context: "mock" } },
  ]));
  expect(ipc.calls.find(call => call.args.method === "PATCH")?.args.workspaceScope).toEqual(workspace);
  view.rerender(<Practice active={false} running={false} workspaceScope={workspace} />);
  view.rerender(page);
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 350)); });
  expect(ipc.apiCalls("PATCH")).toHaveLength(1);
  expect(ipc.apiCalls("POST")).toEqual([]);
});

it("waits for preset mock setup to become visible before preparing its role", async () => {
  setup();
  ipc.api("PATCH", /^\/applications\/role1$/, () => ({}));
  const entry = { n: 4, application_id: "role1" };
  const view = render(<Practice active={false} running={false} entry={entry} />);
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 350)); });
  expect(ipc.apiCalls("PATCH")).toEqual([]);
  view.rerender(<Practice active running={false} entry={entry} />);
  await waitFor(() => expect(ipc.apiCalls("PATCH")).toEqual([
    { method: "PATCH", path: "/applications/role1", body: { prepare_for_session: true, preparation_context: "mock" } },
  ]));
  expect(ipc.apiCalls("POST")).toEqual([]);
});

it("retries a one-click launch using the same request and skips setup reads", async () => {
  setup();
  const ids: string[] = [];
  ipc.api("POST", /^\/practice\/sessions$/, (_path, body) => {
    ids.push((body as {request_id: string}).request_id);
    if (ids.length === 1) throw new Error("Connection interrupted");
    return fixture();
  });
  render(<Practice active running={false} entry={{ launch: true, n: 1, application_id: "role1" }} />);
  const retry = await screen.findByRole("button", { name: "Retry mock interview" });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 350)); });
  expect(ipc.apiCalls("PATCH")).toEqual([]);
  fireEvent.click(retry);
  expect(await screen.findByRole("region", { name: "Mock interview" })).toBeVisible();
  expect(ids).toHaveLength(2);
  expect(ids[0]).toBe(ids[1]);
  expect(ipc.apiCalls("POST")[0].body).toMatchObject({ application_id: "role1" });
  expect(ipc.apiCalls("PATCH")).toEqual([]);
  expect(ipc.apiCalls("GET").some(call => /context-options|practice\/context/.test(call.path))).toBe(false);
});
it("requires transcript consent and keeps text practice usable without voice", async () => {
  setup(); ipc.api("POST", /^\/practice\/sessions$/, () => fixture());
  render(<Practice active running={false} />);
  const startMock = screen.getByRole("button", { name: "Start mock interview" });
  expect(startMock).toBeDisabled();
  expect(startMock.querySelector("svg")).toHaveAttribute("data-icon", "practiceTarget");
  fireEvent.click(screen.getByRole("checkbox", { name: /Save mock interview transcripts/ })); fireEvent.click(screen.getByRole("button", { name: "Start mock interview" }));
  expect(await screen.findByText("Describe a tradeoff.", { selector: "h2" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "Answer with microphone" })).not.toBeInTheDocument();
  expect(screen.getByRole("region", { name: "Mock interview" })).toBeVisible();
  expect(screen.queryByRole("button", { name: /sample|hint|generate answer/i })).not.toBeInTheDocument();
  await waitFor(() => expect(ipc.calls).toContainEqual({ cmd: "show_overlay", args: { show: true, followWorkspace: true } }));
  expect(screen.getByLabelText(/Your answer/)).toBeEnabled();
  expect(ipc.calls.some(c => c.cmd === "start_session")).toBe(false);
});

it.each([undefined, null, "false", 0, 1, {}])("does not expose audio actions for nonboolean capability values: %j", async capability => {
  setup(); ipc.api("POST", /^\/practice\/sessions$/, () => ({ ...fixture(), voice_available: capability, speech_available: capability }));
  render(<Practice active running={false} />);
  fireEvent.click(screen.getByRole("checkbox", { name: /Save mock interview transcripts/ }));
  fireEvent.click(screen.getByRole("button", { name: "Start mock interview" }));
  await screen.findByText("Describe a tradeoff.", { selector: "h2" });
  expect(screen.queryByRole("button", { name: "Answer with microphone" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Repeat question" })).not.toBeInTheDocument();
  expect(ipc.apiCalls().some(call => /speech-json|transcribe-json/.test(call.path))).toBe(false);
});

it("updates voice actions after a response disables them and supports bidirectional answers", async () => {
  vi.stubGlobal("MediaRecorder", class {});
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn() } });
  setup(); const session = { ...fixture(), spoken_language: "ar", voice_available: true,
    questions: [{ ...fixture().questions[0], text: "كيف حسنت الأداء؟" }] };
  ipc.api("POST", /^\/practice\/sessions$/, () => session);
  ipc.api("POST", /^\/practice\/sessions\/p1\/actions$/, () => ({ ...session, voice_available: false, speech_available: false }));
  render(<Practice active running={false} />);
  fireEvent.click(screen.getByRole("checkbox", { name: /Open my microphone/ }));
  fireEvent.click(screen.getByRole("checkbox", { name: /Save mock interview transcripts/ }));
  fireEvent.click(screen.getByRole("button", { name: "Start mock interview" }));
  const question = await screen.findByRole("heading", { name: "كيف حسنت الأداء؟" });
  expect(question).toHaveAttribute("dir", "auto"); expect(question).toHaveAttribute("lang", "ar");
  fireEvent.click(screen.getByRole("button", { name: "Type an answer" }));
  expect(screen.getByLabelText(/Your answer/)).toHaveAttribute("dir", "auto");
  const microphone = screen.getByRole("button", { name: "Answer with microphone" });
  expect(microphone).toBeEnabled();
  expect(microphone.querySelector("svg")).toHaveAttribute("data-icon", "mic");
  expect(screen.queryByRole("button", { name: "Repeat question" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Save question" }));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Answer with microphone" })).not.toBeInTheDocument());
  expect(screen.getByLabelText(/Your answer/)).toBeEnabled();
});
it("retains an answer and command ID after a network failure", async () => {
  setup(); ipc.api("POST", /^\/practice\/sessions$/, () => fixture()); const ids: string[] = [];
  ipc.api("POST", /^\/practice\/sessions\/p1\/actions$/, (_p, body) => { ids.push((body as {request_id:string}).request_id); throw new Error("Disconnected"); });
  render(<Practice active running={false} />); fireEvent.click(screen.getByRole("checkbox", { name: /Save mock interview transcripts/ })); fireEvent.click(screen.getByRole("button", { name: "Start mock interview" }));
  const answer = await screen.findByLabelText(/Your answer/); fireEvent.change(answer, { target: { value: "We traded latency for consistency." } });
  fireEvent.click(screen.getByRole("button", { name: /submit answer/i })); await screen.findByText(/Disconnected/); await waitFor(() => expect(screen.getByRole("button", { name: /submit answer/i })).not.toBeDisabled());
  fireEvent.click(screen.getByRole("button", { name: /submit answer/i })); await waitFor(() => expect(ids).toHaveLength(2)); expect(ids[0]).toBe(ids[1]); expect(answer).toHaveValue("We traded latency for consistency.");
});


it("pauses a late start after opening a different saved session", async () => {
  setup();
  const saved = { ...fixture(), id: "saved", questions: [{ ...fixture().questions[0], text: "Which release did you lead?" }] };
  let resolve!: (value: unknown) => void;
  ipc.api("POST", /^\/practice\/sessions$/, () => new Promise(done => { resolve = done; }));
  ipc.api("GET", /^\/practice\/sessions\/saved$/, () => saved);
  ipc.api("POST", /^\/practice\/sessions\/p1\/actions$/, () => ({ ...fixture(), status: "paused" }));
  const view = render(<Practice active running={false} entry={{ launch: true, n: 1 }} />);
  await waitFor(() => expect(resolve).toBeDefined());
  view.rerender(<Practice active running={false} entry={{ session_id: "saved", n: 2 }} />);
  await screen.findByRole("heading", { name: saved.questions[0].text });
  await act(async () => resolve(fixture()));
  expect(screen.getByRole("heading", { name: saved.questions[0].text })).toBeVisible();
  expect(ipc.apiCalls("POST").some(c => c.path === "/practice/sessions/p1/actions" && (c.body as { action: string }).action === "pause")).toBe(true);
});

it("ignores an old history entry after another interview is opened", async () => {
  setup();
  const next = { ...fixture(), id: "p2", questions: [{ ...fixture().questions[0], text: "Where did you collaborate?" }] };
  let resolve!: (value: unknown) => void;
  ipc.api("GET", /^\/practice\/sessions\/p1$/, () => new Promise(done => { resolve = done; }));
  ipc.api("GET", /^\/practice\/sessions\/p2$/, () => next);
  const view = render(<Practice active running={false} entry={{ n: 1, session_id: "p1" }} />);
  await waitFor(() => expect(resolve).toBeDefined());
  view.rerender(<Practice active running={false} entry={{ n: 2, session_id: "p2" }} />);
  await screen.findByRole("heading", { name: next.questions[0].text });
  await act(async () => resolve(fixture()));
  expect(screen.getByRole("heading", { name: next.questions[0].text })).toBeVisible();
});

it("does not let an old answer replace the current session's draft", async () => {
  setup();
  const first = fixture(), next = { ...fixture(), id: "p2", questions: [{ ...fixture().questions[0], text: "Where did you collaborate?" }] };
  let resolve!: (value: unknown) => void;
  ipc.api("GET", /^\/practice\/sessions\/p1$/, () => first);
  ipc.api("GET", /^\/practice\/sessions\/p2$/, () => next);
  ipc.api("POST", /^\/practice\/sessions\/p1\/actions$/, (_path, body) => (body as { action: string }).action === "answer" ? new Promise(done => { resolve = done; }) : { ...first, status: "paused" });
  const view = render(<Practice active running={false} entry={{ n: 1, session_id: "p1" }} />);
  fireEvent.change(await screen.findByLabelText(/Your answer/), { target: { value: "First answer" } });
  fireEvent.click(screen.getByRole("button", { name: /submit answer/i }));
  await waitFor(() => expect(resolve).toBeDefined());
  view.rerender(<Practice active running={false} entry={{ n: 2, session_id: "p2" }} />);
  await screen.findByRole("heading", { name: next.questions[0].text });
  fireEvent.change(screen.getByLabelText(/Your answer/), { target: { value: "New session draft" } });
  await act(async () => resolve({ ...first, status: "processing" }));
  expect(screen.getByLabelText(/Your answer/)).toHaveValue("New session draft");
});

it("pauses a late start when a real call has already taken priority", async () => {
  setup(); let resolveStart!: (value: unknown) => void;
  ipc.api("POST", /^\/practice\/sessions$/, () => new Promise(resolve => { resolveStart = resolve; }));
  ipc.api("POST", /^\/practice\/sessions\/p1\/actions$/, () => ({ ...fixture(), status: "paused" }));
  const view = render(<Practice active running={false} />);
  fireEvent.click(screen.getByRole("checkbox", { name: /Save mock interview transcripts/ }));
  fireEvent.click(screen.getByRole("button", { name: "Start mock interview" }));
  await waitFor(() => expect(resolveStart).toBeDefined());
  view.rerender(<Practice active={false} running />);
  await act(async () => resolveStart(fixture()));
  expect(ipc.apiCalls("POST").find(call => call.path.endsWith("/p1/actions"))?.body).toMatchObject({ action: "pause" });
  expect(await screen.findByRole("button", { name: "Open mock interview" })).toBeDisabled();
});

it("recovers a saved interview with no first question directly in the overlay", async () => {
  setup();
  const failed = { ...fixture(), status: "failed", questions: [], current_question_id: null, error: "Interviewer generation failed." };
  ipc.api("GET", /^\/practice\/sessions\/p1$/, () => failed);
  ipc.api("POST", /^\/practice\/sessions\/p1\/actions$/, () => fixture());
  render(<Practice active running={false} entry={{ session_id: "p1", n: 1 }} />);
  expect(await screen.findByRole("region", { name: "Mock interview" })).toBeVisible();
  fireEvent.click(await screen.findByRole("button", { name: "Retry generation" }));
  expect(await screen.findByRole("heading", { name: "Describe a tradeoff." })).toBeVisible();
  expect(ipc.apiCalls("POST").map(call => (call.body as { action: string }).action)).toEqual(["retry_generation"]);
});

it("keeps a finished session in the mock interviewer while its retry request is pending", async () => {
  setup();
  const onReview = vi.fn();
  let resolve!: (value: unknown) => void;
  ipc.api("GET", /^\/practice\/sessions\/p1$/, () => ({ ...fixture(), status: "finished" }));
  ipc.api("POST", /^\/practice\/sessions\/p1\/actions$/, () => new Promise(done => { resolve = done; }));
  render(<Practice active running={false} entry={{ session_id: "p1", question_id: "q1", n: 1 }} onReview={onReview} />);
  await waitFor(() => expect(resolve).toBeDefined());
  expect(onReview).not.toHaveBeenCalled();
  await act(async () => resolve(fixture()));
  expect(await screen.findByRole("heading", { name: "Describe a tradeoff." })).toBeVisible();
  expect(ipc.apiCalls("POST")[0].body).toMatchObject({ action: "retry", question_id: "q1" });
  expect(onReview).not.toHaveBeenCalled();
});

it("acknowledges native quiet before creating a mock and relinquishes its exact hold on tab exit", async () => {
  setup();
  let allow!: () => void;
  ipc.handle("set_mock_notification_quiet", ({ active }) => active ? new Promise<void>(resolve => { allow = resolve; }) : null);
  ipc.api("POST", /^\/practice\/sessions$/, () => fixture());
  ipc.api("POST", /^\/practice\/sessions\/p1\/actions$/, () => ({ ...fixture(), status: "paused" }));
  const entry = { launch: true, n: 11 };
  const view = render(<Practice active running={false} entry={entry} />);
  const holds = () => ipc.calls.filter(c => c.cmd === "set_mock_notification_quiet").map(c => c.args);
  await waitFor(() => expect(allow).toBeDefined());
  expect(ipc.apiCalls("POST")).toHaveLength(0);
  expect(screen.queryByRole("region", { name: "Mock interview" })).toBeNull();
  await act(async () => allow());
  expect(await screen.findByRole("region", { name: "Mock interview" })).toBeVisible();
  const here = holds().find(hold => hold.active === true)?.sessionId;
  expect(typeof here).toBe("string");
  view.rerender(<Practice active={false} running={false} entry={entry} />);
  await waitFor(() => expect(holds().filter(hold => hold.sessionId === here)).toEqual([{ sessionId: here, active: true }, { sessionId: here, active: false }]));
  expect(screen.queryByRole("region", { name: "Mock interview" })).toBeNull();
});

it("does not launch a mock or leave quiet stuck when a pending native claim finishes after a tab switch", async () => {
  setup();
  let allow!: () => void;
  ipc.handle("set_mock_notification_quiet", ({ active }) => active ? new Promise<void>(resolve => { allow = resolve; }) : null);
  const entry = { launch: true, n: 17 };
  const view = render(<Practice active running={false} entry={entry} />);
  await waitFor(() => expect(allow).toBeDefined());
  view.rerender(<Practice active={false} running={false} entry={entry} />);
  await act(async () => allow());
  await waitFor(() => expect(ipc.calls.filter(c => c.cmd === "set_mock_notification_quiet").map(c => c.args.active)).toEqual([true, false]));
  expect(ipc.apiCalls("POST")).toHaveLength(0);
});
