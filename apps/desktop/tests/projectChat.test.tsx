import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { emit } from "@tauri-apps/api/event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ipc } from "./ipc";
import { WorkConnectorAsk } from "../src/WorkConnectorAsk";
import { ProjectChatDelivery } from "../src/ProjectChatTurn";
import { createProjectChat, projectChatRoute } from "../src/projectChatSession";
import type { ProjectMeeting } from "../src/projectMeetingContext";
import * as transport from "../src/workConnector";
import type { WorkConnector, WorkQuestion } from "../src/workConnector";

vi.mock("../src/workConnector", async actual => ({
  ...await actual<typeof import("../src/workConnector")>(),
  listWorkConnectors: vi.fn(), createWorkQuestion: vi.fn(), getWorkQuestion: vi.fn(),
}));

const laptop: WorkConnector = {
  id: "office", label: "Office", project_label: "Ledger", agent: "codex", online: true,
  model: "gpt-6.2-sol", effort: "low", supports_streaming: true, supports_model_settings: true,
};
const second: WorkConnector = { ...laptop, id: "lab", project_label: "Billing" };
const closed = (id: string, answer: string): WorkQuestion => ({ id, status: "completed", answer, error: null });
const question = { id: "gateway-one", question: "Where are approvals stored?", requiresProjectContext: true };

beforeEach(() => {
  vi.resetAllMocks();
  ipc.handle("work_connector_locals", () => []);
  vi.mocked(transport.listWorkConnectors).mockResolvedValue([laptop]);
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it("chooses an exact local folder from several grants and keeps it selected when another folder is removed", async () => {
  const projects = [1, 2].map(() => ({ ...laptop, id: crypto.randomUUID(), local: true }));
  let local = projects;
  ipc.handle("work_connector_locals", () => local);
  ipc.handle("work_connector_local_ask", ({ questionId }) => closed(String(questionId), "Second local folder."));
  const remote = { ...second, id: crypto.randomUUID(), label: "Design laptop" };
  vi.mocked(transport.listWorkConnectors).mockResolvedValue([...projects, remote]);
  render(<WorkConnectorAsk accountScope="19" requestedQuestion={{ ...question, requestKey: "choose-folder" }} />);
  await screen.findByText("Choose a project for this question");
  const picker = await screen.findByRole("combobox", { name: "Work laptop and project" });
  const localGroup = within(await within(picker).findByRole("group", { name: "This computer" }));
  expect(localGroup.getAllByRole("option").map(option => (option as HTMLOptionElement).value)).toEqual(projects.map(item => item.id));
  expect(localGroup.getByRole("option", { name: new RegExp(projects[1].id.slice(-8)) })).toHaveValue(projects[1].id);
  expect(within(picker).getByRole("group", { name: "Design laptop" })).toHaveTextContent("Billing");
  expect(ipc.calls.some(call => call.cmd === "work_connector_local_ask")).toBe(false);
  fireEvent.change(picker, { target: { value: projects[1].id } });
  await screen.findByText("Second local folder.");
  expect(ipc.calls.filter(call => call.cmd === "work_connector_local_ask").map(call => call.args.connectorId)).toEqual([projects[1].id]);
  const composer = screen.getByRole("textbox", { name: "Project question" });
  fireEvent.change(composer, { target: { value: "Keep my follow-up" } });
  local = [projects[1]];
  await act(async () => { await emit("work-connector-paired", { accountScope: "19", connectorId: null }); });
  await waitFor(() => expect(picker).toHaveValue(projects[1].id));
  expect(composer).toHaveValue("Keep my follow-up");
  expect(transport.createWorkQuestion).not.toHaveBeenCalled();
});

it("uses the singular local descriptor on older shells and surfaces current-shell access errors", async () => {
  const project = { ...laptop, local: true };
  ipc.handle("work_connector_local", () => project);
  ipc.handle("work_connector_locals", () => { throw new Error("Command work_connector_locals not found"); });
  await expect(transport.getLocalWorkProjects("19")).resolves.toEqual([project]);
  ipc.handle("work_connector_locals", () => { throw new Error("Credential store locked"); });
  await expect(transport.getLocalWorkProjects("19")).rejects.toThrow("Credential store locked");
  expect(ipc.calls.filter(call => call.cmd === "work_connector_local")).toHaveLength(1);
});

it.each(["local", "shared"])("switches agents in one %s project chat and keeps earlier answers for follow-ups", async mode => {
  const agents = [{ id: "codex", provider: "codex" as const, name: "Codex" },
    { id: "team-reviewer", provider: "acp" as const, name: "Team Reviewer" }];
  const folder = { ...laptop, id: crypto.randomUUID(), agents, default_agent_id: "codex" };
  if (mode === "local") ipc.handle("work_connector_locals", () => [{ ...folder, local: true }]);
  vi.mocked(transport.listWorkConnectors).mockResolvedValue([folder]);
  const sent: { id: string; options?: transport.WorkQuestionOptions }[] = [];
  const answer = (id: string, options?: transport.WorkQuestionOptions) => {
    sent.push({ id, options });
    return closed(id, options?.agent_id === "codex" ? "First answer." : "Second answer.");
  };
  if (mode === "local") ipc.handle("work_connector_local_ask", args => answer(String(args.questionId), args.options as transport.WorkQuestionOptions));
  else vi.mocked(transport.createWorkQuestion).mockImplementation(async (_, id, _question, _scope, options) => answer(id, options));
  render(<WorkConnectorAsk accountScope="19" requestedQuestion={{ ...question, requestKey: "first" }} />);
  expect(await screen.findByText("First answer.")).toBeVisible();
  const picker = screen.getByRole("combobox", { name: "Chat agent" });
  expect(picker).toHaveValue("codex");
  const draft = screen.getByRole("textbox", { name: "Project question" });
  fireEvent.change(draft, { target: { value: "Review the first answer" } });
  fireEvent.change(picker, { target: { value: "team-reviewer" } });
  expect(draft).toHaveValue("Review the first answer");
  expect(screen.getByRole("region", { name: "Codex answer" })).toHaveTextContent("First answer.");
  fireEvent.keyDown(draft, { key: "Enter" });
  const review = await screen.findByRole("region", { name: "Team Reviewer answer" });
  expect(await within(review).findByText("Second answer.")).toBeVisible();
  expect(sent[0].options).toEqual({ answer_mode: "standalone", agent_id: "codex" });
  expect(sent[1].options).toEqual({ answer_mode: "standalone", agent_id: "team-reviewer", parent_id: sent[0].id,
    history: [{ question: question.question, answer: "First answer." }] });
});

it("keeps a folder with no advertised agents visible and waits for an agent before sending a card", async () => {
  vi.mocked(transport.listWorkConnectors).mockResolvedValue([{ ...laptop, agents: [] }]);
  render(<WorkConnectorAsk accountScope="19" requestedQuestion={{ ...question, requestKey: "no-agents" }} />);
  expect(await screen.findByRole("combobox", { name: "Chat agent" })).toBeDisabled();
  expect(screen.getByRole("textbox", { name: "Project question" })).toBeDisabled();
  expect(transport.createWorkQuestion).not.toHaveBeenCalled();
});

it("remembers a tool separately for each project in a chat and requires a new selection if that tool disappears", async () => {
  const agents = [{ id: "codex", name: "Codex", provider: "codex" as const },
    { id: "team", name: "Team Reviewer", provider: "acp" as const }];
  const first = { ...laptop, agents, default_agent_id: "codex" };
  const other = { ...second, agents, default_agent_id: "codex" };
  const list = vi.mocked(transport.listWorkConnectors).mockResolvedValue([first, other]);
  render(<WorkConnectorAsk accountScope="19" />);
  const folders = await screen.findByRole("combobox", { name: "Work laptop and project" });
  const emptyComposer = screen.getByRole("textbox", { name: "Project question" });
  expect(emptyComposer).toBeDisabled();
  expect(emptyComposer).toHaveAttribute("placeholder", "Select a project first");
  expect(screen.getByRole("button", { name: "Project commands" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Ask work laptop" })).toBeDisabled();
  fireEvent.change(folders, { target: { value: first.id } });
  const tools = screen.getByRole("combobox", { name: "Chat agent" });
  fireEvent.change(tools, { target: { value: "team" } });
  fireEvent.change(folders, { target: { value: other.id } });
  expect(tools).toHaveValue("codex");
  fireEvent.change(folders, { target: { value: first.id } });
  expect(tools).toHaveValue("team");
  const draft = screen.getByRole("textbox", { name: "Project question" });
  fireEvent.change(draft, { target: { value: "Keep this draft" } });
  list.mockResolvedValue([{ ...first, agents: agents.slice(0, 1) }, other]);
  fireEvent.click(screen.getByRole("button", { name: "Refresh work laptops" }));
  await waitFor(() => expect(tools).toHaveValue(""));
  expect(draft).toBeDisabled();
  expect(draft).toHaveAttribute("placeholder", "An available project agent is required");
  expect(draft).toHaveValue("");
  expect(transport.createWorkQuestion).not.toHaveBeenCalled();
  fireEvent.change(tools, { target: { value: "codex" } });
  expect(draft).toBeEnabled();
  expect(draft).toHaveValue("Keep this draft");
});

it("delivers and streams a local project question through native IPC while the relay is unavailable", async () => {
  const accountScope = "41";
  const local = { ...laptop, id: crypto.randomUUID(), local: true };
  const id = crypto.randomUUID();
  const scope = { accountScope, connectorId: local.id, questionId: id };
  const queued: WorkQuestion = { id, status: "queued", answer: null, error: null, revision: "queued" };
  vi.mocked(transport.listWorkConnectors).mockRejectedValue(new Error("Relay unavailable"));
  ipc.handle("work_connector_locals", () => [local]);
  ipc.handle("work_connector_local_ask", () => queued);
  let finish!: (value: WorkQuestion) => void;
  const finished = new Promise<WorkQuestion>(resolve => { finish = resolve; });
  ipc.handle("work_connector_local_get", ({ after }) => after === "queued"
    ? { ...queued, status: "running", partial_answer: "Reading the local project", revision: "partial" } : finished);

  render(<WorkConnectorAsk accountScope={accountScope} requestedQuestion={{ ...question, id, requestKey: "local-card" }} />);
  await screen.findByText("Reading the local project");
  const card = screen.getByRole("region", { name: "Codex answer" });
  await act(async () => finish(closed(id, "Approvals are stored in the local ledger.")));
  await within(card).findByText("Approvals are stored in the local ledger.");
  expect(ipc.calls.filter(c => c.cmd === "work_connector_local_ask").map(c => c.args))
    .toEqual([{ ...scope, question: question.question, options: { answer_mode: "standalone" } }]);
  expect(ipc.calls.filter(c => c.cmd === "work_connector_local_get").map(c => c.args))
    .toEqual([{ ...scope, after: "queued" }, { ...scope, after: "partial" }]);
  expect(transport.createWorkQuestion).not.toHaveBeenCalled();
  expect(transport.getWorkQuestion).not.toHaveBeenCalled();
});

it("keeps a scoped local question on this computer when the native grant changes", async () => {
  const local = { ...laptop, id: crypto.randomUUID(), local: true };
  const accountScope = "42", id = crypto.randomUUID();
  const changed = "This project connection changed. Open the current project and try again.";
  vi.mocked(transport.listWorkConnectors).mockResolvedValue([{ ...local, local: false }]);
  ipc.handle("work_connector_locals", () => [local]);
  ipc.handle("work_connector_local_ask", () => ({ id, status: "queued", answer: null, error: null, revision: "queued" }));
  ipc.handle("work_connector_local_get", () => { throw new Error(changed); });
  render(<WorkConnectorAsk accountScope={accountScope} requestedQuestion={{ ...question, id, requestKey: "changed" }} />);
  await screen.findByText(changed);
  expect(screen.getByText("Project selection changed")).toBeInTheDocument();
  expect(ipc.calls.filter(c => c.cmd === "work_connector_local_get").map(c => c.args))
    .toEqual([{ accountScope, connectorId: local.id, questionId: id, after: "queued" }]);
  expect(transport.createWorkQuestion).not.toHaveBeenCalled();
  expect(transport.getWorkQuestion).not.toHaveBeenCalled();
});

it("keeps one answer card while real partial snapshots arrive, then sends follow-ups with the completed job ID and live settings", async () => {
  const send = vi.mocked(transport.createWorkQuestion);
  send.mockImplementation(async (_connector, id) => ({ id, status: "queued", answer: null, error: null }));
  const read = vi.mocked(transport.getWorkQuestion);
  read.mockResolvedValueOnce({ id: question.id, status: "running", partial_answer: "Approvals use the ledger", answer: null, error: null });
  let finish!: (value: WorkQuestion) => void;
  const finalSnapshot = new Promise<WorkQuestion>(resolve => { finish = resolve; });
  read.mockReturnValueOnce(finalSnapshot);
  const request = { ...question, requestKey: "card-1" };
  const page = render(<WorkConnectorAsk accountScope="alice" candidates={[question]} requestedQuestion={request} />);
  await screen.findByText("Waiting for the work laptop…");
  expect(send).toHaveBeenCalledWith(laptop.id, question.id, question.question, "alice", { answer_mode: "standalone" });
  const card = screen.getByRole("region", { name: "Codex answer" });
  await screen.findByText("Approvals use the ledger", { exact: true }, { timeout: 5000 });
  expect(screen.getByRole("region", { name: "Codex answer" })).toBe(card);
  finish(closed(question.id, "Approvals use the ledger in src/ledger.ts:14."));
  await screen.findByText("Approvals use the ledger in src/ledger.ts:14.", { exact: true }, { timeout: 5000 });
  expect(screen.getByText("1 source reference")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("combobox", { name: "Reasoning effort" }));
  fireEvent.click(screen.getByRole("option", { name: "Medium" }));
  fireEvent.click(screen.getByRole("button", { name: "Show evidence" }));
  expect(send).toHaveBeenLastCalledWith(laptop.id, expect.any(String), expect.stringContaining("evidence"), "alice",
    { answer_mode: "standalone", parent_id: question.id, model: "gpt-6.2-sol", effort: "medium",
      history: [{ question: question.question, answer: "Approvals use the ledger in src/ledger.ts:14." }] });
  const q2 = { id: "gateway-two", question: "Who handles disputes?" };
  page.rerender(<WorkConnectorAsk accountScope="alice" candidates={[question, q2]} requestedQuestion={{ ...q2, requestKey: "card-2" }} />);
  await waitFor(() => expect(send).toHaveBeenCalledWith(laptop.id, q2.id, q2.question, "alice", {
    answer_mode: "standalone", model: "gpt-6.2-sol", effort: "medium", parent_id: question.id,
    history: [{ question: question.question, answer: "Approvals use the ledger in src/ledger.ts:14." }],
  }));
});

it.each([
  { agent: "claude" as const, local: true },
  { agent: "codex" as const, local: false },
  { agent: "acp" as const, local: false },
])("carries meeting-card, automatic and typed turns into the same $agent conversation (local=$local)", async ({ agent, local }) => {
  const project: WorkConnector = { ...laptop, id: crypto.randomUUID(), agent, local };
  const sent = vi.fn((id: string, prompt: string, _options?: transport.WorkQuestionOptions) => closed(id, "Answer to " + prompt));
  if (local) {
    vi.mocked(transport.listWorkConnectors).mockResolvedValue([]);
    ipc.handle("work_connector_locals", () => [project]);
    ipc.handle("work_connector_local_ask", args => sent(String(args.questionId), String(args.question), args.options as transport.WorkQuestionOptions));
  } else {
    vi.mocked(transport.listWorkConnectors).mockResolvedValue([project]);
    vi.mocked(transport.createWorkQuestion).mockImplementation(async (_, id, prompt, _account, options) => sent(id, prompt, options));
  }
  const prompts = ["Is AWS integration complete?", "Where are its connector files?", "Which integration adapter?", "Where is it tested?", "Which file should I open?"];
  const detected = prompts.map(question => ({ id: crypto.randomUUID(), question, requiresProjectContext: true }));
  const first = { ...detected[0], requestKey: "card" };
  const opening = "We are discussing the release candidate in staging.";
  const later = "The adapter for the next release is DynamoDB.";
  const meeting: ProjectMeeting = { sessionId: "meeting-42", questions: [],
    transcript: [{ key: "opening", channel: "me", text: opening, final: true }], timeline: [{ kind: "line", key: "opening" }] };
  const props = { accountScope: "42", sessionId: "meeting-42", requestedQuestion: first, meeting };
  const page = render(<WorkConnectorAsk {...props} candidates={[first]} />);
  await screen.findByText("Answer to " + first.question);
  fireEvent.click(screen.getByRole("checkbox", { name: "Auto-send project questions" }));
  for (let i = 1; i < 3; i++) {
    page.rerender(<WorkConnectorAsk {...props} candidates={detected.slice(0, i + 1)} />);
    await screen.findByText("Answer to " + prompts[i]);
  }
  const updatedMeeting: ProjectMeeting = { ...meeting,
    transcript: [...meeting.transcript, { key: "later", channel: "them", text: later, final: true }],
    timeline: [...meeting.timeline, { kind: "line", key: "later" }] };
  page.rerender(<WorkConnectorAsk {...props} candidates={detected.slice(0, 3)} meeting={updatedMeeting} />);
  for (const prompt of prompts.slice(3)) {
    const field = screen.getByLabelText("Project question");
    fireEvent.change(field, { target: { value: prompt } });
    fireEvent.keyDown(field, { key: "Enter" });
    await screen.findByText("Answer to " + prompt);
  }
  expect(sent).toHaveBeenCalledTimes(prompts.length);
  const firstContext = "Participant: " + opening;
  expect(sent.mock.calls[0][2]).toEqual({ answer_mode: "meeting", meeting_context: firstContext });
  for (let i = 1; i < prompts.length; i++) {
    expect(sent.mock.calls[i][2]).toMatchObject({
      answer_mode: i < 3 ? "meeting" : "meeting_typed", parent_id: sent.mock.calls[i - 1][0],
      meeting_context: i < 3 ? firstContext : firstContext + "\nThem: " + later,
      history: prompts.slice(Math.max(0, i - 3), i).map(question => ({ question, answer: "Answer to " + question })),
    });
  }
  const conversation = screen.getByRole("region", { name: "Project conversation" });
  expect(conversation).not.toHaveTextContent(opening);
  expect(conversation).not.toHaveTextContent(later);
  expect(sent.mock.calls[4][2]?.context_summary).toContain("AWS");
  fireEvent.click(screen.getByRole("button", { name: "Usage" }));
  expect(await screen.findByText("Older conversation turns were compacted for this request.")).toBeVisible();
});

it("starts a fresh branch when newly enabling server History after a device-only meeting question", async () => {
  const send = vi.mocked(transport.createWorkQuestion).mockImplementation(async (_, id, prompt) => closed(id, "Answer to " + prompt));
  ipc.handle("project_chat_preference", () => "local");
  const first = { ...question, requestKey: "local" };
  const page = render(<WorkConnectorAsk accountScope="alice" requestedQuestion={first} />);
  await screen.findByText("Answer to " + first.question);
  ipc.handle("project_chat_preference", () => "server");
  await act(() => emit("project-chat-preference-changed"));
  await screen.findByText("New questions · Server History and knowledge");
  const next = { id: "server-1", question: "Which connector is shared?", requestKey: "server" };
  page.rerender(<WorkConnectorAsk accountScope="alice" requestedQuestion={next} />);
  await screen.findByText("Answer to " + next.question);
  expect(send.mock.calls[1][4]).toEqual({ answer_mode: "standalone" });
  const third = { id: "server-2", question: "Where is its code?", requestKey: "followup" };
  page.rerender(<WorkConnectorAsk accountScope="alice" requestedQuestion={third} />);
  await screen.findByText("Answer to " + third.question);
  expect(send.mock.calls[2][4]).toEqual({
    answer_mode: "standalone", parent_id: next.id, history: [{ question: next.question, answer: "Answer to " + next.question }],
  });
});

it("lets a typed draft follow the pending meeting question once its answer arrives", async () => {
  let finish!: (value: WorkQuestion) => void;
  const send = vi.mocked(transport.createWorkQuestion)
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockImplementation(async (_, id) => closed(id, "Found the connector."));
  render(<WorkConnectorAsk accountScope="alice" requestedQuestion={{ ...question, requestKey: "first" }} />);
  await waitFor(() => expect(send).toHaveBeenCalledOnce());
  const field = screen.getByLabelText("Project question");
  fireEvent.change(field, { target: { value: "Which source file?" } });
  await act(async () => finish(closed(question.id, "The ledger connector.")));
  fireEvent.keyDown(field, { key: "Enter" });
  await screen.findByText("Found the connector.");
  expect(send.mock.calls[1][4]).toEqual({
    answer_mode: "standalone", parent_id: question.id, history: [{ question: question.question, answer: "The ledger connector." }],
  });
});

it("keeps the parent and frozen meeting discussion when a typed follow-up is sent mid-stream", async () => {
  const first = { id: "first", question: "Which two retry policies did we ship?", requestKey: "first" };
  const meeting: ProjectMeeting = { sessionId: "live", questions: [], transcript: [
    { key: "me", channel: "me", text: "This discussion is about the delivery service.", final: true },
  ], timeline: [{ kind: "line", key: "me" }] };
  const send = vi.mocked(transport.createWorkQuestion)
    .mockResolvedValueOnce({ ...closed(first.id, ""), status: "running", partial_answer: "The second policy", revision: "1" })
    .mockImplementation(async (_, id) => closed(id, "The second policy retries twice."));
  let finish!: (answer: WorkQuestion) => void;
  vi.mocked(transport.getWorkQuestion).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const page = render(<WorkConnectorAsk sessionId="live" accountScope="alice" requestedQuestion={first} meeting={meeting} />);
  await screen.findByText("The second policy");
  const field = screen.getByLabelText("Project question");
  fireEvent.change(field, { target: { value: "How about the second one?" } });
  fireEvent.keyDown(field, { key: "Enter" });
  expect(send).toHaveBeenCalledTimes(1);
  expect(screen.getByText("How about the second one?")).toBeVisible();
  expect(screen.getByText("Waiting for the previous answer…")).toBeVisible();
  page.rerender(<WorkConnectorAsk sessionId="live" accountScope="alice" requestedQuestion={first}
    meeting={{ ...meeting, transcript: [{ ...meeting.transcript[0], text: "We've moved on to search." }] }} />);
  const answer = "We shipped immediate retry and exponential backoff.";
  await act(async () => finish(closed(first.id, answer)));
  await screen.findByText("The second policy retries twice.");
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1].slice(2)).toEqual(["How about the second one?", "alice", {
    answer_mode: "meeting_typed", parent_id: first.id, history: [{ question: first.question, answer }],
    meeting_context: "Participant: This discussion is about the delivery service.",
  }]);
});

it("keeps a queued follow-up attached to a retried parent after an interrupted answer", async () => {
  let finish!: (value: WorkQuestion) => void;
  const send = vi.mocked(transport.createWorkQuestion)
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockImplementation(async (_, id, prompt) => closed(id, "Answer to " + prompt));
  render(<WorkConnectorAsk accountScope="alice" requestedQuestion={{ ...question, requestKey: "first" }} />);
  await waitFor(() => expect(send).toHaveBeenCalledOnce());
  const field = screen.getByLabelText("Project question");
  fireEvent.change(field, { target: { value: "Which file?" } });
  fireEvent.keyDown(field, { key: "Enter" });
  await act(async () => finish({ id: question.id, status: "failed", answer: null, error: "Stream interrupted." }));
  expect(await screen.findByText("Follow-up paused")).toBeVisible();
  expect(send).toHaveBeenCalledOnce();
  const original = within(screen.getByText(question.question).closest("article")!);
  fireEvent.click(original.getByText("Recovery options"));
  fireEvent.click(original.getByRole("button", { name: "Retry" }));
  await screen.findByText("Answer to " + question.question);
  fireEvent.click(within(screen.getByRole("region", { name: "Question recovery" })).getByRole("button", { name: "Retry" }));
  await screen.findByText("Answer to Which file?");
  const retriedId = send.mock.calls[1][1];
  expect(retriedId).not.toBe(question.id);
  expect(send.mock.calls[2][4]).toMatchObject({
    parent_id: retriedId, history: [{ question: question.question, answer: "Answer to " + question.question }],
  });
});

it("respects an explicit reply to an older turn and a new conversation when more meeting questions arrive", async () => {
  const send = vi.mocked(transport.createWorkQuestion).mockImplementation(async (_, id, prompt) => closed(id, "Answer to " + prompt));
  const first = { id: "first", question: "Where is the AWS adapter?", requestKey: "first" };
  const second = { id: "second", question: "How is it tested?", requestKey: "second" };
  const page = render(<WorkConnectorAsk accountScope="alice" requestedQuestion={first} />);
  await screen.findByText("Answer to " + first.question);
  page.rerender(<WorkConnectorAsk accountScope="alice" requestedQuestion={second} />);
  await screen.findByText("Answer to " + second.question);
  fireEvent.click(screen.getAllByRole("button", { name: "Follow up" })[0]);
  const field = screen.getByLabelText("Project question");
  fireEvent.change(field, { target: { value: "Show the entry point." } });
  fireEvent.keyDown(field, { key: "Enter" });
  await screen.findByText("Answer to Show the entry point.");
  expect(send.mock.calls[2][4]).toEqual({
    answer_mode: "standalone", parent_id: first.id, history: [{ question: first.question, answer: "Answer to " + first.question }],
  });
  fireEvent.click(screen.getByRole("button", { name: "Start a new question" }));
  fireEvent.change(field, { target: { value: "How does billing work?" } });
  fireEvent.keyDown(field, { key: "Enter" });
  await screen.findByText("Answer to How does billing work?");
  expect(send.mock.calls[3][4]).toEqual({ answer_mode: "standalone" });
  const last = { id: "last", question: "Which service does that?", requestKey: "last" };
  page.rerender(<WorkConnectorAsk accountScope="alice" requestedQuestion={last} />);
  await screen.findByText("Answer to " + last.question);
  expect(send.mock.calls[4][4]).toEqual({
    answer_mode: "standalone", parent_id: send.mock.calls[3][1], history: [{ question: "How does billing work?", answer: "Answer to How does billing work?" }],
  });
  fireEvent.click(screen.getAllByRole("button", { name: "Follow up" })[0]);
  fireEvent.change(field, { target: { value: "Reopen the AWS discussion." } });
  fireEvent.keyDown(field, { key: "Enter" });
  await screen.findByText("Answer to Reopen the AWS discussion.");
  expect(send.mock.calls[5][4]).toEqual({
    answer_mode: "standalone", parent_id: first.id, history: [{ question: first.question, answer: "Answer to " + first.question }],
  });
});

it("retains a clicked question until its project is chosen, deduplicates card actions, and keeps typed text on Shift+Enter or IME composition", async () => {
  vi.mocked(transport.listWorkConnectors).mockResolvedValue([laptop, second]);
  const send = vi.mocked(transport.createWorkQuestion).mockImplementation(async (_, id) => closed(id, "The answer."));
  const page = render(<WorkConnectorAsk accountScope="alice" requestedQuestion={{ ...question, requestKey: "first" }} />);
  await screen.findByText("Choose a project for this question");
  expect(send).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText("Work laptop and project"), { target: { value: laptop.id } });
  await screen.findByText("The answer.");
  page.rerender(<WorkConnectorAsk accountScope="alice" requestedQuestion={{ ...question, requestKey: "again" }} />);
  expect(send).toHaveBeenCalledTimes(1);
  const editor = screen.getByLabelText("Project question");
  fireEvent.change(editor, { target: { value: "More detail, please." } });
  fireEvent.keyDown(editor, { key: "Enter", shiftKey: true });
  fireEvent.keyDown(editor, { key: "Enter", isComposing: true });
  expect(send).toHaveBeenCalledTimes(1);
  fireEvent.keyDown(editor, { key: "Enter" });
  await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  expect(send.mock.calls[1][4]).toEqual({ answer_mode: "standalone", parent_id: question.id, history: [{ question: question.question, answer: "The answer." }] });
  fireEvent.change(screen.getByLabelText("Work laptop and project"), { target: { value: second.id } });
  expect(screen.queryByText("The answer.")).toBeNull();
  expect(screen.queryByRole("button", { name: "Show evidence" })).toBeNull();
});

class LocalChannel {
  static channels = new Map<string, Set<LocalChannel>>();
  onmessage: ((event: { data: unknown }) => void) | null = null;
  constructor(private name: string) {
    const group = LocalChannel.channels.get(name) ?? new Set<LocalChannel>();
    group.add(this);
    LocalChannel.channels.set(name, group);
  }
  postMessage(data: unknown) {
    for (const channel of LocalChannel.channels.get(this.name) ?? []) {
      if (channel !== this) queueMicrotask(() => channel.onmessage?.({ data: structuredClone(data) }));
    }
  }
  close() { LocalChannel.channels.get(this.name)?.delete(this); this.onmessage = null; }
}

it("shares /new with the autosending window and keeps late answers and old card clicks out of the new conversation", async () => {
  vi.stubGlobal("BroadcastChannel", LocalChannel);
  const first = { id: "old", question: "Explain the ledger.", requestKey: "select-old" };
  const oldPending = { id: "old-pending", question: "Who owns that?", requestKey: "select-pending" };
  const fresh = { id: "fresh", question: "Where are the AWS adapters?", requiresProjectContext: true };
  const next = { id: "next", question: "Show the entry point.", requestKey: "select-next" };
  const finish = new Map<string, (answer: WorkQuestion) => void>();
  const send = vi.mocked(transport.createWorkQuestion).mockImplementation(async (_, id, prompt) => {
    if (id === oldPending.id || id === fresh.id) return new Promise(resolve => finish.set(id, resolve));
    return closed(id, "Answer to " + prompt);
  });
  const props = { accountScope: "alice", sessionId: "same-meeting", candidates: [first] };
  const main = render(<WorkConnectorAsk {...props} requestedQuestion={first} />);
  const mainUI = within(main.container);
  await mainUI.findByText("Answer to " + first.question);
  fireEvent.click(mainUI.getByRole("checkbox"));
  const overlay = render(<WorkConnectorAsk {...props} />);
  const overlayUI = within(overlay.container);
  await overlayUI.findByText("Replying to " + first.question);
  main.rerender(<WorkConnectorAsk {...props} requestedQuestion={oldPending} />);
  await waitFor(() => expect(finish.has(oldPending.id)).toBe(true));
  const editor = overlayUI.getByLabelText("Project question");
  fireEvent.change(editor, { target: { value: "/new" } });
  fireEvent.keyDown(editor, { key: "Enter" });
  await waitFor(() => expect(mainUI.queryByText(/^Replying to /)).toBeNull());

  overlay.rerender(<WorkConnectorAsk {...props} requestedQuestion={first} />);
  expect(overlayUI.queryByText(/^Replying to /)).toBeNull();
  await act(async () => finish.get(oldPending.id)!(closed(oldPending.id, "Earlier branch finished.")));
  await mainUI.findByText("Earlier branch finished.");
  expect(mainUI.queryByText(/^Replying to /)).toBeNull();

  main.rerender(<WorkConnectorAsk {...props} requestedQuestion={oldPending} candidates={[first, fresh]} />);
  await waitFor(() => expect(finish.has(fresh.id)).toBe(true));
  expect(send.mock.calls[2][4]).toEqual({ answer_mode: "meeting" });
  await overlayUI.findByText(fresh.question);
  overlay.rerender(<WorkConnectorAsk {...props} requestedQuestion={next} />);
  await overlayUI.findByText("Answer to " + next.question);
  expect(send.mock.calls[3][4]).toEqual({ answer_mode: "meeting" });
  await act(async () => finish.get(fresh.id)!(closed(fresh.id, "AWS adapters are in src.")));
  fireEvent.change(editor, { target: { value: "Which test covers that?" } });
  fireEvent.keyDown(editor, { key: "Enter" });
  await waitFor(() => expect(send).toHaveBeenCalledTimes(5));
  expect(send.mock.calls[4][4]).toEqual({
    answer_mode: "meeting_typed", parent_id: next.id, history: [{ question: next.question, answer: "Answer to " + next.question }],
  });
});

it("resets only the selected route when the same project can also run on another computer", () => {
  const store = createProjectChat();
  const local = { ...laptop, local: true };
  const add = (connector: WorkConnector, id: string) => store.add({ connector, source: "meeting", question: id, jobId: id });
  const original = add(local, "earlier");
  store.startNewThread(projectChatRoute(laptop.id, true));
  expect(add(local, "earlier")).toBe(original);
  const onRemote = add(laptop, "shared");
  const onLocal = add(local, "fresh");
  const { turns, threads } = store.getSnapshot();
  expect(turns.find(turn => turn.key === original)?.threadId).toBeUndefined();
  expect(turns.find(turn => turn.key === onRemote)?.threadId).toBeUndefined();
  expect(turns.find(turn => turn.key === onLocal)?.threadId).toBe(threads[projectChatRoute(laptop.id, true)].id);
});

it.each(["ready", "loading"])("forwards an unsent question once after owner handoff with the target %s", async target => {
  vi.stubGlobal("BroadcastChannel", LocalChannel);
  const send = vi.mocked(transport.createWorkQuestion).mockImplementation(async (_, id) => closed(id, "Found the approval."));
  const props = { accountScope: "alice", sessionId: "handoff", candidates: [] as typeof question[] };
  const main = render(<WorkConnectorAsk {...props} />);
  fireEvent.change(await screen.findByLabelText("Work laptop and project"), { target: { value: laptop.id } });
  fireEvent.click(screen.getByRole("checkbox"));
  let finishLookup: ((projects: WorkConnector[]) => void) | undefined;
  if (target === "loading") {
    vi.mocked(transport.listWorkConnectors).mockImplementationOnce(() => new Promise(resolve => { finishLookup = resolve; }));
  }
  const control = vi.fn();
  const backupProps = { ...props, onMeetingAutoSendChange: control };
  const backup = render(<WorkConnectorAsk {...backupProps} />);
  await waitFor(() => expect(control).toHaveBeenLastCalledWith(expect.objectContaining({ checked: true })));
  await act(async () => { backup.rerender(<WorkConnectorAsk {...backupProps} candidates={[question]} />); });
  expect(send).not.toHaveBeenCalled();
  await act(async () => { main.unmount(); });
  if (target === "loading") {
    expect(send).not.toHaveBeenCalled();
    await act(async () => { finishLookup!([laptop]); });
  }
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  backup.rerender(<WorkConnectorAsk {...backupProps} candidates={[{ ...question }]} />);
  expect(send).toHaveBeenCalledTimes(1);
});

it("hydrates a later-opening window, auto-forwards once, and continues the same pending job after its owner closes", async () => {
  vi.stubGlobal("BroadcastChannel", LocalChannel);
  const send = vi.mocked(transport.createWorkQuestion).mockImplementation(async (_, id) => ({ id, status: "queued", answer: null, error: null }));
  const read = vi.mocked(transport.getWorkQuestion)
    .mockImplementationOnce(() => new Promise(() => {}))
    .mockImplementation(async (_, id) => closed(id, "Confirmed by the project."));
  const props = { accountScope: "alice", sessionId: "meeting", candidates: [] as typeof question[] };
  const main = render(<WorkConnectorAsk {...props} />);
  fireEvent.change(await screen.findByLabelText("Work laptop and project"), { target: { value: laptop.id } });
  fireEvent.click(screen.getByRole("checkbox"));
  const overlay = render(<WorkConnectorAsk {...props} />);
  const overlayUI = within(overlay.container);
  await waitFor(() => expect(overlayUI.getByRole("checkbox")).toBeChecked());
  await act(async () => {
    main.rerender(<WorkConnectorAsk {...props} candidates={[question]} />);
    overlay.rerender(<WorkConnectorAsk {...props} candidates={[question]} />);
  });
  await overlayUI.findByText("Waiting for the work laptop…");
  expect(send).toHaveBeenCalledTimes(1);
  const field = within(main.container).getByLabelText("Project question");
  fireEvent.change(field, { target: { value: "Show its connector." } });
  fireEvent.keyDown(field, { key: "Enter" });
  await overlayUI.findByText("Waiting for the previous answer…");
  expect(send).toHaveBeenCalledTimes(1);
  main.unmount();
  await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  expect(read).toHaveBeenCalledWith("office", question.id, "alice", { after: undefined });
  expect(send.mock.calls[1][4]).toEqual({
    answer_mode: "meeting_typed", parent_id: question.id, history: [{ question: question.question, answer: "Confirmed by the project." }],
  });
  const guest = render(<WorkConnectorAsk {...props} accountScope="bob" />);
  await within(guest.container).findByLabelText("Work laptop and project");
  expect(within(guest.container).queryByText("Confirmed by the project.")).toBeNull();
  expect(within(guest.container).getByLabelText("Work laptop and project")).toHaveValue("");
  const anotherMeeting = render(<WorkConnectorAsk {...props} sessionId="another-meeting" requestedQuestion={{ ...question, requestKey: "separate" }} />);
  await within(anotherMeeting.container).findByText("Confirmed by the project.");
  expect(send.mock.calls[2][4]).toEqual({ answer_mode: "meeting" });
});

it("hands the captured discussion to a later window for retry while keeping it out of both windows' chat and archive", async () => {
  vi.stubGlobal("BroadcastChannel", LocalChannel);
  const first = vi.fn(), second = vi.fn(), unrelated = vi.fn();
  const a = createProjectChat("alice", "meeting", "eng", first);
  const b = createProjectChat("alice", "meeting", "eng", second);
  const c = createProjectChat("alice", "meeting", "sales", unrelated);
  const leaveA = a.connect(), leaveC = c.connect();
  let leaveB: ReturnType<typeof b.connect>;
  const discussion = "Private rollout details from the participant and the release manager.";
  try {
    const options: transport.WorkQuestionOptions = { answer_mode: "meeting", meeting_context: discussion };
    const key = a.add({ connector: laptop, jobId: question.id, source: "meeting", question: question.question,
      destination: "local", options });
    options.meeting_context = "The meeting moved on.";
    expect(a.deliveryOptions(a.getSnapshot().turns[0])?.meeting_context).toBe(discussion);
    leaveB = b.connect();
    await waitFor(() => expect(b.getSnapshot().turns).toHaveLength(1));
    expect(b.deliveryOptions(b.getSnapshot().turns[0])).toEqual({ answer_mode: "meeting", meeting_context: discussion });
    expect(second).not.toHaveBeenCalled();
    expect(first).toHaveBeenCalledTimes(1);
    leaveA?.();
    await waitFor(() => expect(b.getSnapshot().turns[0].owner).toBe(b.peer));
    b.received(key, question.id, { id: question.id, status: "expired", answer: null, error: null });
    b.retry(b.getSnapshot().turns[0]);
    const retried = b.getSnapshot().turns[0];
    expect(retried.jobId).not.toBe(question.id);
    expect(b.deliveryOptions(retried)?.meeting_context).toBe(discussion);
    b.received(key, retried.jobId, closed(retried.jobId, "Final answer"));
    expect(second).toHaveBeenLastCalledWith(expect.objectContaining({
      key, jobId: retried.jobId, destination: "local", response: expect.objectContaining({ answer: "Final answer" }),
    }));
    for (const publicData of [a.getSnapshot(), b.getSnapshot(), first.mock.calls, second.mock.calls]) {
      expect(JSON.stringify(publicData)).not.toContain(discussion);
    }
    expect(() => b.deliveryOptions(retried)).toThrow(/lost the meeting discussion/);
    expect(c.getSnapshot().turns).toEqual([]);
    expect(unrelated).not.toHaveBeenCalled();
  } finally { leaveA?.(); leaveB?.(); leaveC?.(); }
});

it("resubmits the original discussion when the sending window closes before the relay acknowledges the question", async () => {
  vi.stubGlobal("BroadcastChannel", LocalChannel);
  const send = vi.mocked(transport.createWorkQuestion)
    .mockImplementationOnce(() => new Promise(() => {}))
    .mockImplementation(async (_, id) => closed(id, "Our release manager approves them."));
  const sessionId = "approval-handoff";
  const original = "The release under review is for Canada.";
  const meeting: ProjectMeeting = { sessionId, questions: [], timeline: [{ kind: "line", key: "site" }],
    transcript: [{ key: "site", channel: "me", text: original, final: true }] };
  const props = { accountScope: "alice", sessionId };
  const main = render(<WorkConnectorAsk {...props} meeting={meeting} requestedQuestion={{ ...question, requestKey: "select" }} />);
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  const later = { ...meeting, transcript: [{ ...meeting.transcript[0], text: "Now we're discussing Brazil." }] };
  const overlay = render(<WorkConnectorAsk {...props} meeting={later} />);
  await within(overlay.container).findByText(question.question);
  main.unmount();
  await within(overlay.container).findByText("Our release manager approves them.");
  const expected = [laptop.id, question.id, question.question, "alice", { answer_mode: "meeting", meeting_context: "Participant: " + original }];
  expect(send.mock.calls).toEqual([expected, expected]);
  expect(overlay.container).not.toHaveTextContent(original);
  expect(overlay.container).not.toHaveTextContent(later.transcript[0].text);
});

it.each([true, false])("delivers an immediate provider failure without advancing a poll timer (revision on submit: %s)", async postedRevision => {
  vi.useFakeTimers();
  const store = createProjectChat();
  store.add({ connector: laptop, source: "user", question: question.question, jobId: question.id });
  const turn = store.getSnapshot().turns[0];
  const queued: WorkQuestion = { id: question.id, status: "queued", answer: null, error: null };
  vi.mocked(transport.createWorkQuestion).mockResolvedValue(postedRevision ? { ...queued, revision: "a" } : queued);
  let fail!: (result: WorkQuestion) => void;
  const read = vi.mocked(transport.getWorkQuestion);
  if (!postedRevision) read.mockResolvedValueOnce({ ...queued, revision: "a" });
  read.mockReturnValueOnce(new Promise(resolve => { fail = resolve; }));
  await act(async () => {
    render(<ProjectChatDelivery store={store} turn={turn} accountScope="alice" />);
  });
  expect(read).toHaveBeenNthCalledWith(postedRevision ? 1 : 2, laptop.id, question.id, "alice", { after: "a" });
  await act(async () => fail({ ...queued, status: "failed", revision: "b", error: "Provider limit" }));
  expect(store.getSnapshot().turns[0].response?.error).toBe("Provider limit");
  expect(read).toHaveBeenCalledTimes(postedRevision ? 1 : 2);
});

it("keeps a bounded polling cadence when the relay lacks watch support", async () => {
  vi.useFakeTimers();
  const store = createProjectChat();
  store.add({ connector: laptop, source: "user", question: question.question, jobId: question.id });
  const turn = store.getSnapshot().turns[0];
  const queued: WorkQuestion = { id: question.id, status: "queued", answer: null, error: null };
  vi.mocked(transport.createWorkQuestion).mockResolvedValue(queued);
  const read = vi.mocked(transport.getWorkQuestion).mockResolvedValueOnce(queued)
    .mockResolvedValueOnce(closed(question.id, "Done"));
  await act(async () => { render(<ProjectChatDelivery store={store} turn={turn} />); });
  expect(read).toHaveBeenCalledTimes(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(399); });
  expect(read).toHaveBeenCalledTimes(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(read).toHaveBeenLastCalledWith(laptop.id, question.id, undefined, undefined);
  expect(store.getSnapshot().turns[0].response?.answer).toBe("Done");
});

it("starts an independent job on terminal retry while an uncertain submission retains its request ID", async () => {
  const store = createProjectChat();
  store.add({ connector: laptop, source: "meeting", question: question.question, jobId: question.id });
  const original = store.getSnapshot().turns[0];
  store.failed(original.key, original.jobId, "Disconnected");
  store.retry(store.getSnapshot().turns[0]);
  expect(store.getSnapshot().turns[0].jobId).toBe(original.jobId);
  store.received(original.key, original.jobId, { id: question.id, status: "expired", error: null, answer: null });
  store.retry(store.getSnapshot().turns[0]);
  const [retried] = store.getSnapshot().turns;
  expect(retried.key).toBe(original.key);
  expect(retried.jobId).not.toBe(original.jobId);
  expect(retried.response).toBeUndefined();
});
