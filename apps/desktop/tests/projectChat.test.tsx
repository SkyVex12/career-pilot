import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WorkConnectorAsk } from "../src/WorkConnectorAsk";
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
  vi.mocked(transport.listWorkConnectors).mockResolvedValue([laptop]);
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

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
    { parent_id: question.id, model: "gpt-6.2-sol", effort: "medium" });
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
  expect(send.mock.calls[1][4]).toEqual({ parent_id: question.id });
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
  const read = vi.mocked(transport.getWorkQuestion).mockImplementation(async (_, id) => closed(id, "Confirmed by the project."));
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
  expect(read).toHaveBeenCalledWith("office", question.id, "alice");
  const guest = render(<WorkConnectorAsk {...props} accountScope="bob" />);
  await within(guest.container).findByLabelText("Work laptop and project");
  expect(within(guest.container).queryByText("Confirmed by the project.")).toBeNull();
  expect(within(guest.container).getByLabelText("Work laptop and project")).toHaveValue("");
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