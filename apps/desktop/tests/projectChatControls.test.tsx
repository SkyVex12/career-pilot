import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WorkConnectorAsk } from "../src/WorkConnectorAsk";
import { ProjectChatUsage, reportedLimits } from "../src/ProjectChatUsage";
import { createProjectChat, type ChatTurn } from "../src/projectChatSession";
import * as transport from "../src/workConnector";
import type { WorkConnector, WorkQuestion } from "../src/workConnector";

vi.mock("../src/workConnector", async actual => ({
  ...await actual<typeof import("../src/workConnector")>(),
  listWorkConnectors: vi.fn(), createWorkQuestion: vi.fn(), getWorkQuestion: vi.fn(),
}));
const laptop: WorkConnector = {
  id: "desk", label: "Office", project_label: "Ledger", agent: "codex", online: true,
  model: "gpt-6.2-sol", effort: "low", supports_streaming: true, supports_model_settings: true,
};
const detected = { id: "q1", question: "Where are approvals stored?", requestKey: "q1-click" };
const done: WorkQuestion = { id: "q1", status: "completed", answer: "In the ledger.", error: null };
const turn: ChatTurn = {
  key: "desk/q1", jobId: "q1", question: detected.question, source: "meeting", connector: laptop,
  owner: "view", revision: 1, writer: "view", started: 1000, attempt: 0, response: done,
};
const noLimits = { windows: [], observed: 0 };

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(transport.listWorkConnectors).mockResolvedValue([laptop]);
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

it("distinguishes missing, partial, and zero usage, then restores keyboard focus on Escape", () => {
  const page = render(<ProjectChatUsage connector={laptop} limits={noLimits} />);
  const trigger = screen.getByRole("button", { name: "Usage" });
  fireEvent.click(trigger);
  const dialog = screen.getByRole("dialog", { name: "Usage and limits" });
  expect(dialog).toHaveFocus();
  expect(within(dialog).getByText("Available after the first reply.")).toBeInTheDocument();
  expect(within(dialog).getByText("Not reported by Codex.")).toBeInTheDocument();
  expect(within(dialog).queryByRole("progressbar")).toBeNull();
  page.rerender(<ProjectChatUsage connector={laptop} limits={noLimits}
    turn={{ ...turn, response: { ...done, status: "running", usage: { context_tokens: 42 } } }} />);
  expect(within(dialog).getByText("42 tokens")).toBeInTheDocument();
  expect(within(dialog).getByText("Current request · " + detected.question)).toBeInTheDocument();
  expect(within(dialog).queryByRole("progressbar")).toBeNull();
  page.rerender(<ProjectChatUsage connector={laptop}
    turn={{ ...turn, response: { ...done, usage: { context_tokens: 0, context_window: 200000, input_tokens: 0 } } }}
    limits={{ windows: [{ window_minutes: 300, used_percent: 0, status: "allowed", resets_at: 1800000000 }], observed: 0 }} />);
  expect(within(dialog).getByText("0%")).toBeInTheDocument();
  expect(within(dialog).getByText("0 of 200,000 tokens")).toBeInTheDocument();
  expect(within(dialog).getByText("0% used")).toBeInTheDocument();
  expect(within(dialog).getByText("5-hour window")).toBeInTheDocument();
  expect(within(dialog).getByText(/Resets /)).toBeInTheDocument();
  fireEvent.keyDown(dialog, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(trigger).toHaveFocus();
});

it("consumes telemetry-only progress and prefers newer connector limits over an older turn", () => {
  const store = createProjectChat();
  store.add({ connector: laptop, question: detected.question, jobId: detected.id, source: "meeting" });
  const first = store.getSnapshot().turns[0];
  const partial: WorkQuestion = { ...done, status: "running", answer: null, partial_answer: "Working" };
  store.received(first.key, first.jobId, partial);
  store.received(first.key, first.jobId, { ...partial, usage: { context_tokens: 450, rate_limits: [{ used_percent: 25 }] } });
  const updated = store.getSnapshot().turns[0];
  expect(updated.response?.usage?.context_tokens).toBe(450);
  expect(reportedLimits(laptop, [updated]).windows).toEqual([{ used_percent: 25 }]);
  const newer = { ...laptop, rate_limits: [{ used_percent: 70 }], rate_limits_observed_at: new Date(Date.now() + 3000).toISOString() };
  expect(reportedLimits(newer, [updated]).windows).toEqual([{ used_percent: 70 }]);
  expect(reportedLimits({ ...laptop, id: "other" }, [updated]).windows).toEqual([]);
});

it("navigates slash commands from the keyboard, sends a grounded follow-up, and starts an independent question", async () => {
  const send = vi.mocked(transport.createWorkQuestion).mockImplementation(async (_, id) => ({ ...done, id }));
  render(<WorkConnectorAsk accountScope="alice" requestedQuestion={detected} />);
  await screen.findByText("In the ledger.");
  const field = screen.getByLabelText("Project question");
  fireEvent.change(field, { target: { value: "/" } });
  expect(screen.getByRole("option", { name: "Show evidence" })).toHaveAttribute("aria-selected", "true");
  fireEvent.keyDown(field, { key: "ArrowDown" });
  expect(screen.getByRole("option", { name: "Summarize for the meeting" })).toHaveAttribute("aria-selected", "true");
  fireEvent.keyDown(field, { key: "Enter" });
  await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  expect(send.mock.calls[1][4]).toEqual({ parent_id: detected.id });
  expect(send.mock.calls[1][2]).toMatch(/one-sentence/);
  await screen.findByText(/Replying to Give me a one-sentence version/);
  fireEvent.change(field, { target: { value: "/new" } });
  fireEvent.keyDown(field, { key: "Escape" });
  expect(screen.queryByRole("listbox", { name: "Project commands" })).toBeNull();
  expect(field).toHaveValue("/new");
  fireEvent.click(screen.getByRole("button", { name: "Project commands" }));
  fireEvent.keyDown(field, { key: "Enter" });
  expect(field).toHaveValue("");
  expect(field).toHaveFocus();
  fireEvent.change(field, { target: { value: "A different topic" } });
  fireEvent.keyDown(field, { key: "Enter" });
  await waitFor(() => expect(send).toHaveBeenCalledTimes(3));
  expect(send.mock.calls[2][4]).toBeUndefined();

});

it("keeps provider guidance and the draft while a limited job waits for its reported reset and retries", async () => {
  let resolve!: (response: WorkQuestion) => void;
  const send = vi.mocked(transport.createWorkQuestion)
    .mockImplementationOnce(() => new Promise(finish => { resolve = finish; }))
    .mockImplementationOnce(async (_, id) => ({ ...done, id }));
  render(<WorkConnectorAsk accountScope="alice" requestedQuestion={detected} />);
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  const editor = screen.getByLabelText("Project question");
  fireEvent.change(editor, { target: { value: "Keep my draft." } });
  vi.useFakeTimers();
  const reset = Math.floor(Date.now() / 1000) + 60;
  await act(async () => resolve({ ...done, answer: null, status: "failed",
    error: "Codex reached its usage limit. Check your plan on the work laptop.", usage: { rate_limits: [{ status: "limited", resets_at: reset }] } }));
  expect(screen.getByText("Request failed")).toBeInTheDocument();
  expect(screen.getByText(/Codex reached its usage limit/)).toBeInTheDocument();
  expect(screen.getByText(/Provider limit resets/)).toBeInTheDocument();
  const retry = screen.getByRole("button", { name: "Retry" });
  expect(retry).toBeDisabled();
  await act(async () => { await vi.advanceTimersByTimeAsync(60_010); });
  expect(retry).toBeEnabled();
  vi.useRealTimers();
  fireEvent.click(retry);
  await screen.findByText("In the ledger.");
  expect(send.mock.calls[1][1]).not.toBe(send.mock.calls[0][1]);
  expect(editor).toHaveValue("Keep my draft.");
});

it("allows recovery for a confirmed regional error with no reported reset", async () => {
  const send = vi.mocked(transport.createWorkQuestion)
    .mockImplementationOnce(async (_, id) => ({ ...done, id, answer: null, status: "failed",
      error: "Claude Code reported a regional restriction. Check the work laptop’s network." }))
    .mockImplementationOnce(async (_, id) => ({ ...done, id }));
  render(<WorkConnectorAsk accountScope="alice" requestedQuestion={detected} />);
  expect(await screen.findByText(/Claude Code reported a regional restriction/)).toBeVisible();
  const retry = screen.getByRole("button", { name: "Retry" });
  expect(retry).toBeEnabled();
  fireEvent.click(retry);
  await screen.findByText("In the ledger.");
  expect(send).toHaveBeenCalledTimes(2);
});

it("attributes a custom ACP agent's answer and keeps follow-ups on its CLI defaults", async () => {
  const agent: WorkConnector = { ...laptop, agent: "acp", agent_label: "Studio agent", model: null, effort: null };
  vi.mocked(transport.listWorkConnectors).mockResolvedValue([agent]);
  const send = vi.mocked(transport.createWorkQuestion).mockImplementation(async (_, id) => ({ ...done, id }));
  render(<WorkConnectorAsk accountScope="alice" requestedQuestion={detected} />);
  await screen.findByRole("region", { name: "Studio agent answer" });
  await screen.findByText("In the ledger.");
  expect(screen.queryByRole("combobox", { name: "Model" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Usage" }));
  expect(await screen.findByText("Not reported by Studio agent.")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Close usage" }));
  fireEvent.click(screen.getByRole("button", { name: "Show evidence" }));
  await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  expect(send.mock.calls[1][4]).toEqual({ parent_id: detected.id });
});

it("keeps a previous model's reported context out of a new model's usage view", async () => {
  vi.mocked(transport.createWorkQuestion).mockResolvedValue({ ...done, usage: { context_tokens: 42, context_window: 100 } });
  render(<WorkConnectorAsk accountScope="alice" requestedQuestion={detected} />);
  await screen.findByText("In the ledger.");
  const usage = screen.getByRole("button", { name: "Usage" });
  fireEvent.click(usage);
  const dialog = await screen.findByRole("dialog", { name: "Usage and limits" });
  expect(within(dialog).getByText("42%")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Close usage" }));
  fireEvent.click(screen.getByRole("combobox", { name: "Model" }));
  const other = within(screen.getByRole("listbox")).getAllByRole("option").find(option => option.getAttribute("aria-selected") !== "true");
  expect(other).toBeDefined();
  fireEvent.click(other!);
  fireEvent.click(usage);
  expect(screen.getByText("Available after the first reply.")).toBeInTheDocument();
  expect(screen.queryByText("42%")).toBeNull();
});