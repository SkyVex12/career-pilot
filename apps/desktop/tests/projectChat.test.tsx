import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { emit } from "@tauri-apps/api/event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ipc } from "./ipc";
import { WorkConnectorAsk } from "../src/WorkConnectorAsk";
import { ProjectChatDelivery } from "../src/ProjectChatTurn";
import { createProjectChat, projectChatRoute } from "../src/projectChatSession";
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
  vi.mocked(transport.listWorkConnectors).mockResolvedValue([laptop]);
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it("delivers and streams a local project question through native IPC while the relay is unavailable", async () => {
  const accountScope = "41";
  const local = { ...laptop, id: crypto.randomUUID(), local: true };
  const id = crypto.randomUUID();
  const scope = { accountScope, connectorId: local.id, questionId: id };
  const queued: WorkQuestion = { id, status: "queued", answer: null, error: null, revision: "queued" };
  vi.mocked(transport.listWorkConnectors).mockRejectedValue(new Error("Relay unavailable"));
  ipc.handle("work_connector_local", () => local);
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
  ipc.handle("work_connector_local", () => local);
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
  await waitFor(() => expect(send).toHaveBeenCalledWith(laptop.id, q2.id, q2.question, "alice", {
    model: "gpt-6.2-sol", effort: "medium", parent_id: question.id,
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
    ipc.handle("work_connector_local", () => project);
    ipc.handle("work_connector_local_ask", args => sent(String(args.questionId), String(args.question), args.options as transport.WorkQuestionOptions));
  } else {
    vi.mocked(transport.listWorkConnectors).mockResolvedValue([project]);
    vi.mocked(transport.createWorkQuestion).mockImplementation(async (_, id, prompt, _account, options) => sent(id, prompt, options));
  }
  const prompts = ["Is AWS integration complete?", "Where are its connector files?", "Which integration adapter?", "Where is it tested?", "Which file should I open?"];
  const detected = prompts.map(question => ({ id: crypto.randomUUID(), question }));
  const first = { ...detected[0], requestKey: "card" };
  const page = render(<WorkConnectorAsk accountScope="42" candidates={[first]} requestedQuestion={first} />);
  await screen.findByText("Answer to " + first.question);
  fireEvent.click(screen.getByRole("checkbox", { name: /Send new meeting questions/ }));
  for (let i = 1; i < 3; i++) {
    page.rerender(<WorkConnectorAsk accountScope="42" candidates={detected.slice(0, i + 1)} requestedQuestion={first} />);
    await screen.findByText("Answer to " + prompts[i]);
  }
  for (const prompt of prompts.slice(3)) {
    const field = screen.getByLabelText("Project question");
    fireEvent.change(field, { target: { value: prompt } });
    fireEvent.keyDown(field, { key: "Enter" });
    await screen.findByText("Answer to " + prompt);
  }
  expect(sent).toHaveBeenCalledTimes(prompts.length);
  expect(sent.mock.calls[0][2]).toBeUndefined();
  for (let i = 1; i < prompts.length; i++) {
    expect(sent.mock.calls[i][2]).toMatchObject({
      parent_id: sent.mock.calls[i - 1][0],
      history: prompts.slice(Math.max(0, i - 3), i).map(question => ({ question, answer: "Answer to " + question })),
    });
  }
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
  expect(send.mock.calls[1][4]).toBeUndefined();
  const third = { id: "server-2", question: "Where is its code?", requestKey: "followup" };
  page.rerender(<WorkConnectorAsk accountScope="alice" requestedQuestion={third} />);
  await screen.findByText("Answer to " + third.question);
  expect(send.mock.calls[2][4]).toEqual({
    parent_id: next.id, history: [{ question: next.question, answer: "Answer to " + next.question }],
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
    parent_id: question.id, history: [{ question: question.question, answer: "The ledger connector." }],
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
    parent_id: first.id, history: [{ question: first.question, answer: "Answer to " + first.question }],
  });
  fireEvent.click(screen.getByRole("button", { name: "Start a new question" }));
  fireEvent.change(field, { target: { value: "How does billing work?" } });
  fireEvent.keyDown(field, { key: "Enter" });
  await screen.findByText("Answer to How does billing work?");
  expect(send.mock.calls[3][4]).toBeUndefined();
  const last = { id: "last", question: "Which service does that?", requestKey: "last" };
  page.rerender(<WorkConnectorAsk accountScope="alice" requestedQuestion={last} />);
  await screen.findByText("Answer to " + last.question);
  expect(send.mock.calls[4][4]).toEqual({
    parent_id: send.mock.calls[3][1], history: [{ question: "How does billing work?", answer: "Answer to How does billing work?" }],
  });
  fireEvent.click(screen.getAllByRole("button", { name: "Follow up" })[0]);
  fireEvent.change(field, { target: { value: "Reopen the AWS discussion." } });
  fireEvent.keyDown(field, { key: "Enter" });
  await screen.findByText("Answer to Reopen the AWS discussion.");
  expect(send.mock.calls[5][4]).toEqual({
    parent_id: first.id, history: [{ question: first.question, answer: "Answer to " + first.question }],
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

it("shares /new with the autosending window and keeps late answers and old card clicks out of the new conversation", async () => {
  vi.stubGlobal("BroadcastChannel", LocalChannel);
  const first = { id: "old", question: "Explain the ledger.", requestKey: "select-old" };
  const oldPending = { id: "old-pending", question: "Who owns that?", requestKey: "select-pending" };
  const fresh = { id: "fresh", question: "Where are the AWS adapters?" };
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
  expect(send.mock.calls[2][4]).toBeUndefined();
  await overlayUI.findByText(fresh.question);
  overlay.rerender(<WorkConnectorAsk {...props} requestedQuestion={next} />);
  await overlayUI.findByText("Answer to " + next.question);
  expect(send.mock.calls[3][4]).toBeUndefined();
  await act(async () => finish.get(fresh.id)!(closed(fresh.id, "AWS adapters are in src.")));
  fireEvent.change(editor, { target: { value: "Which test covers that?" } });
  fireEvent.keyDown(editor, { key: "Enter" });
  await waitFor(() => expect(send).toHaveBeenCalledTimes(5));
  expect(send.mock.calls[4][4]).toEqual({
    parent_id: next.id, history: [{ question: next.question, answer: "Answer to " + next.question }],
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
  const field = overlayUI.getByLabelText("Project question");
  fireEvent.change(field, { target: { value: "Show its connector." } });
  fireEvent.keyDown(field, { key: "Enter" });
  await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  expect(send.mock.calls[1][4]).toEqual({
    parent_id: question.id, history: [{ question: question.question, answer: "Confirmed by the project." }],
  });
  const guest = render(<WorkConnectorAsk {...props} accountScope="bob" />);
  await within(guest.container).findByLabelText("Work laptop and project");
  expect(within(guest.container).queryByText("Confirmed by the project.")).toBeNull();
  expect(within(guest.container).getByLabelText("Work laptop and project")).toHaveValue("");
  const anotherMeeting = render(<WorkConnectorAsk {...props} sessionId="another-meeting" requestedQuestion={{ ...question, requestKey: "separate" }} />);
  await within(anotherMeeting.container).findByText("Confirmed by the project.");
  expect(send.mock.calls[2][4]).toBeUndefined();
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
