import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { emit } from "@tauri-apps/api/event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ipc } from "./ipc";
import { WorkConnectorAsk } from "../src/WorkConnectorAsk";
import { ProjectChatDelivery } from "../src/ProjectChatTurn";
import { createProjectChat } from "../src/projectChatSession";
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
const question = { id: "gateway-one", question: "Where are approvals stored?" };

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
  expect(sent[0].options).toEqual({ agent_id: "codex" });
  expect(sent[1].options).toEqual({ agent_id: "team-reviewer", parent_id: sent[0].id,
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
  fireEvent.change(folders, { target: { value: first.id } });
  const tools = screen.getByRole("combobox", { name: "Chat agent" });
  fireEvent.change(tools, { target: { value: "team" } });
  fireEvent.change(folders, { target: { value: other.id } });
  expect(tools).toHaveValue("codex");
  fireEvent.change(folders, { target: { value: first.id } });
  expect(tools).toHaveValue("team");
  list.mockResolvedValue([{ ...first, agents: agents.slice(0, 1) }, other]);
  fireEvent.click(screen.getByRole("button", { name: "Refresh work laptops" }));
  await waitFor(() => expect(tools).toHaveValue(""));
  expect(screen.getByRole("textbox", { name: "Project question" })).toBeDisabled();
  expect(transport.createWorkQuestion).not.toHaveBeenCalled();
  fireEvent.change(tools, { target: { value: "codex" } });
  expect(screen.getByRole("textbox", { name: "Project question" })).toBeEnabled();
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
    .toEqual([{ ...scope, question: question.question, options: undefined }]);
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
  expect(send).toHaveBeenCalledWith(laptop.id, question.id, question.question, "alice", undefined);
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
    { parent_id: question.id, model: "gpt-6.2-sol", effort: "medium",
      history: [{ question: question.question, answer: "Approvals use the ledger in src/ledger.ts:14." }] });
  const q2 = { id: "gateway-two", question: "Who handles disputes?" };
  page.rerender(<WorkConnectorAsk accountScope="alice" candidates={[question, q2]} requestedQuestion={{ ...q2, requestKey: "card-2" }} />);
  await waitFor(() => expect(send).toHaveBeenCalledWith(laptop.id, q2.id, q2.question, "alice", { model: "gpt-6.2-sol", effort: "medium" }));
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
  expect(send.mock.calls[1][4]).toEqual({ parent_id: question.id, history: [{ question: question.question, answer: "The answer." }] });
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
  main.unmount();
  await overlayUI.findByText("Confirmed by the project.", {}, { timeout: 5000 });
  expect(send).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledWith("office", question.id, "alice", { after: undefined });
  const guest = render(<WorkConnectorAsk {...props} accountScope="bob" />);
  await within(guest.container).findByLabelText("Work laptop and project");
  expect(within(guest.container).queryByText("Confirmed by the project.")).toBeNull();
  expect(within(guest.container).getByLabelText("Work laptop and project")).toHaveValue("");
});

it("archives only the delivery owner's changes and preserves the destination and turn identity across a window handoff", async () => {
  vi.stubGlobal("BroadcastChannel", LocalChannel);
  const first = vi.fn(), second = vi.fn(), unrelated = vi.fn();
  const a = createProjectChat("alice", "meeting", "eng", first);
  const b = createProjectChat("alice", "meeting", "eng", second);
  const c = createProjectChat("alice", "meeting", "sales", unrelated);
  const leaveA = a.connect(), leaveB = b.connect(), leaveC = c.connect();
  try {
    const key = a.add({ connector: laptop, jobId: question.id, source: "meeting", question: question.question, destination: "local" });
    await waitFor(() => expect(b.getSnapshot().turns).toHaveLength(1));
    expect(second).not.toHaveBeenCalled();
    expect(first).toHaveBeenCalledTimes(1);
    leaveA?.();
    await waitFor(() => expect(b.getSnapshot().turns[0].owner).toBe(b.peer));
    b.received(key, question.id, closed(question.id, "Final answer"));
    expect(second).toHaveBeenLastCalledWith(expect.objectContaining({
      key, jobId: question.id, destination: "local", response: expect.objectContaining({ answer: "Final answer" }),
    }));
    expect(c.getSnapshot().turns).toEqual([]);
    expect(unrelated).not.toHaveBeenCalled();
  } finally { leaveB?.(); leaveC?.(); }
});

it("delivers an immediate provider failure without advancing a client poll timer", async () => {
  vi.useFakeTimers();
  const store = createProjectChat();
  store.add({ connector: laptop, source: "user", question: question.question, jobId: question.id });
  const turn = store.getSnapshot().turns[0];
  const queued: WorkQuestion = { id: question.id, status: "queued", answer: null, error: null };
  vi.mocked(transport.createWorkQuestion).mockResolvedValue(queued);
  let fail!: (result: WorkQuestion) => void;
  const read = vi.mocked(transport.getWorkQuestion)
    .mockResolvedValueOnce({ ...queued, revision: "a" })
    .mockReturnValueOnce(new Promise(resolve => { fail = resolve; }));
  await act(async () => {
    render(<ProjectChatDelivery store={store} turn={turn} accountScope="alice" />);
  });
  expect(read).toHaveBeenNthCalledWith(2, laptop.id, question.id, "alice", { after: "a" });
  await act(async () => fail({ ...queued, status: "failed", revision: "b", error: "Provider limit" }));
  expect(store.getSnapshot().turns[0].response?.error).toBe("Provider limit");
  expect(read).toHaveBeenCalledTimes(2);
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
