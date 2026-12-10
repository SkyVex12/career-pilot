import { useState, type ComponentProps } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WorkConnectorAsk } from "../src/WorkConnectorAsk";
import { chatFailure } from "../src/ProjectChatFailure";
import { ProjectChatTurn } from "../src/ProjectChatTurn";
import { meetingAnswerParts } from "../src/ProjectMeetingAnswer";
import { evidenceQuestion } from "../src/ProjectChatComposer";
import { ProjectChatUsage, reportedLimits } from "../src/ProjectChatUsage";
import { createProjectChat, type ChatTurn } from "../src/projectChatSession";
import * as transport from "../src/workConnector";
import { ipc } from "./ipc";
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
function Usage(props: Omit<ComponentProps<typeof ProjectChatUsage>, "open" | "onOpenChange">) {
  const [open, setOpen] = useState(false);
  return <ProjectChatUsage {...props} open={open} onOpenChange={setOpen} />;
}

beforeEach(() => {
  vi.resetAllMocks();
  ipc.handle("work_connector_locals", () => []);
  vi.mocked(transport.listWorkConnectors).mockResolvedValue([laptop]);
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

it("streams and copies a meeting reply without coaching, keeping the evidence available separately", async () => {
  const actions = { onReply: vi.fn(), onRetry: vi.fn(), onEdit: vi.fn(), onRefresh: vi.fn(), onEvidence: vi.fn(),
    onSummary: vi.fn(), hasDraft: false, hasRecovery: false, activeReply: false, limits: [] };
  const reply = "The API is ready. QA still needs to sign off.";
  const draft = "**Short answer:** You should say something like: “" + reply + "”";
  const full = draft + "\n\n### Evidence\nSee source.ts:12.";
  const card = (response: WorkQuestion, mode: "meeting_typed" | "standalone", question = detected.question) =>
    <ProjectChatTurn turn={{ ...turn, source: "user", question, options: { answer_mode: mode }, response }} {...actions} />;
  const page = render(card({ ...done, status: "running", answer: null, partial_answer: draft + "\n\n### Evi" }, "meeting_typed"));
  expect(screen.getByRole("group", { name: "Meeting reply" })).toHaveTextContent(reply);
  expect(screen.queryByText(/Short answer|should say|### Evi/)).toBeNull();
  page.rerender(card({ ...done, answer: full }, "meeting_typed"));
  const details = screen.getByText("Supporting evidence").closest("details")!;
  expect(details.open).toBe(false);
  const copy = vi.spyOn(await import("../src/follow"), "copyText").mockResolvedValue(true);
  try {
    fireEvent.click(screen.getByRole("button", { name: "Copy answer" }));
    await screen.findByRole("button", { name: "Copied answer" });
    expect(copy).toHaveBeenCalledWith(reply);
    const markdownDraft = "**You can say:**\n\n> " + reply + "\n\nSources:\n- release.ts:14";
    page.rerender(card({ ...done, answer: markdownDraft }, "meeting_typed"));
    const spoken = screen.getByRole("group", { name: "Meeting reply" });
    expect(spoken.textContent).toBe(reply);
    expect(screen.getByText("Supporting evidence").closest("details")!.open).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: /copied answer|copy answer/i }));
    expect(copy).toHaveBeenLastCalledWith(reply);
    page.rerender(card({ ...done, answer: full }, "meeting_typed"));
    fireEvent.click(screen.getByText("Supporting evidence"));
    expect(within(details).getByText("See source.ts:12.")).toBeVisible();
    page.rerender(card({ ...done, answer: full }, "standalone"));
    expect(screen.getByText("Short answer:")).toBeVisible();
    expect(screen.queryByRole("group", { name: "Meeting reply" })).toBeNull();
    expect(screen.getByText("See source.ts:12.")).toBeVisible();
    page.rerender(card({ ...done, answer: full }, "meeting_typed", evidenceQuestion));
    expect(screen.getByText("Supporting evidence").closest("details")!.open).toBe(true);
  } finally { copy.mockRestore(); }
});

it("keeps literal labels, code, and unstructured answers intact", () => {
  const code = "Keep this README example verbatim.\n\n~~~md\n### Evidence\nShort answer: yes\n~~~";
  expect(meetingAnswerParts(code).reply).toBe(code);
  for (const heading of ["## Evidence", "### Evidence", "#### Evidence"]) {
    expect(meetingAnswerParts(code + "\n\n" + heading + "\nRead the guide.")).toEqual({ reply: code, evidence: "Read the guide." });
  }
  for (const text of ["You should say goodbye before leaving.", "The label is 'Short answer:'.", "### Evidence\nOnly a source.", "I disagree.\n\nThe second step still matters."]) {
    expect(meetingAnswerParts(text).reply).toBe(text);
  }
  expect(meetingAnswerParts("Here's what you can say: \"We shipped it.\"").reply).toBe("We shipped it.");
  expect(meetingAnswerParts('You should say: "March" through "May"').reply).toBe('"March" through "May"');
  const preface = "**Short answer**\nYou should say like: ";
  for (let end = 1; end <= preface.length; end++) {
    expect(meetingAnswerParts(preface.slice(0, end), true).reply).toBe("");
  }
  expect(meetingAnswerParts(preface + "We shipped it.", true).reply).toBe("We shipped it.");
  expect(meetingAnswerParts("You should say goodbye.", true).reply).toBe("You should say goodbye.");
  expect(meetingAnswerParts("Short answer").reply).toBe("Short answer");
  const answer = "I can take the rerun.";
  for (const marker of ["Sources:", "**Sources:**", "## Supporting details"]) {
    for (let end = 1; end <= marker.length; end++) {
      expect(meetingAnswerParts(answer + "\r\n\r\n" + marker.slice(0, end), true).reply).toBe(answer);
    }
    expect(meetingAnswerParts(answer + "\r\n\r\n" + marker + "\r\nrunbook.ts:4")).toEqual({ reply: answer, evidence: "runbook.ts:4" });
  }
  const quoted = "> The original claim.\n\nI disagree with it.";
  expect(meetingAnswerParts(quoted).reply).toBe(quoted);
  expect(meetingAnswerParts("Short answer: >= 10 is valid.").reply).toBe(">= 10 is valid.");
  expect(meetingAnswerParts("\n**Suggested answer:**\n> " + answer + "\n> The rerun takes an hour.").reply).toBe(answer + "\nThe rerun takes an hour.");
  expect(meetingAnswerParts("**You can say:**\n> " + answer + "\n\n> I'd allow an hour.").reply).toBe(answer + "\n\nI'd allow an hour.");
});

it("distinguishes missing, partial, and zero usage, then restores keyboard focus on Escape", () => {
  const page = render(<Usage connector={laptop} limits={noLimits} />);
  const trigger = screen.getByRole("button", { name: "Usage" });
  fireEvent.click(trigger);
  const dialog = screen.getByRole("dialog", { name: "Usage and limits" });
  expect(dialog).toHaveFocus();
  expect(within(dialog).getByText("Available after the first reply.")).toBeInTheDocument();
  expect(within(dialog).getByText("Not reported by Codex.")).toBeInTheDocument();
  expect(within(dialog).queryByRole("progressbar")).toBeNull();
  page.rerender(<Usage connector={laptop} limits={noLimits}
    turn={{ ...turn, response: { ...done, status: "running", usage: { context_tokens: 42 } } }} />);
  expect(within(dialog).getByText("42 tokens")).toBeInTheDocument();
  expect(within(dialog).getByText("Current request · " + detected.question)).toBeInTheDocument();
  expect(within(dialog).queryByRole("progressbar")).toBeNull();
  page.rerender(<Usage connector={laptop}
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
  store.received(first.key, first.jobId, { ...done, status: "failed", answer: null, partial_answer: null, error: "Stream closed" });
  expect(store.getSnapshot().turns[0].response?.partial_answer).toBe("Working");
  store.retry(store.getSnapshot().turns[0]);
  expect(store.getSnapshot().turns[0].response?.partial_answer).toBeUndefined();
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
  expect(send.mock.calls[1][4]).toMatchObject({ parent_id: detected.id, history: [{ question: detected.question }] });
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
  expect(send.mock.calls[2][4]).toEqual({ answer_mode: "standalone" });

});

it("shows the reported reset and preserves a draft while allowing an explicit retry after an account change", async () => {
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
    error: "The work laptop’s AI account has reached its usage limit. Check Usage for a reset time, or review the account’s limits before retrying.", usage: { rate_limits: [{ status: "limited", resets_at: reset }] } }));
  const feed = screen.getByRole("region", { name: "Project conversation" });
  expect(within(feed).getByText("Codex reached its usage limit.")).toBeVisible();
  expect(within(feed).queryByRole("region", { name: "Codex answer" })).toBeNull();
  const recovery = screen.getByRole("region", { name: "Question recovery" });
  expect(within(recovery).getByText("Usage limit reached")).toBeVisible();
  expect(recovery.querySelector("time")).toHaveAttribute("datetime", new Date(reset * 1000).toISOString());
  fireEvent.click(within(recovery).getByRole("button", { name: "View usage" }));
  const usage = screen.getByRole("dialog", { name: "Usage and limits" });
  expect(within(usage).getByText("Limited")).toBeVisible();
  fireEvent.click(within(usage).getByRole("button", { name: "Close usage" }));
  const retry = screen.getByRole("button", { name: "Retry" });
  expect(retry).toBeEnabled();
  vi.useRealTimers();
  fireEvent.click(retry);
  await screen.findByText("In the ledger.");
  expect(send.mock.calls[1][1]).not.toBe(send.mock.calls[0][1]);
  expect(editor).toHaveValue("Keep my draft.");
  expect(screen.queryByRole("region", { name: "Question recovery" })).toBeNull();
});

it("allows recovery for a confirmed regional error with no reported reset", async () => {
  const send = vi.mocked(transport.createWorkQuestion)
    .mockImplementationOnce(async (_, id) => ({ ...done, id, answer: null, status: "failed",
      error: "The AI provider does not support the region it sees for the work laptop. If you use a VPN, check that its location matches your supported work location, then retry." }))
    .mockImplementationOnce(async (_, id) => ({ ...done, id }));
  render(<WorkConnectorAsk accountScope="alice" requestedQuestion={detected} />);
  expect(await screen.findByText("Codex is unavailable in the work laptop’s region.")).toBeVisible();
  expect(screen.getByText(/If you use a VPN/)).toBeVisible();
  expect(screen.queryByRole("button", { name: "View usage" })).toBeNull();
  const retry = screen.getByRole("button", { name: "Retry" });
  expect(retry).toBeEnabled();
  fireEvent.click(retry);
  await screen.findByText("In the ledger.");
  expect(send).toHaveBeenCalledTimes(2);
});

it.each([
  ["the API rejected the token; check it in Settings", "CoRuby sign-in required", undefined],
  ["this work connector already has eight pending questions (HTTP 429)", "Queue full", undefined],
  ["Choose an available reasoning effort. (HTTP 422)", "Model setting unavailable", "edit"],
  ["work connector not found (HTTP 404)", "Connection unavailable", "refresh"],
  ["previous completed question not found (HTTP 404)", "Start a new question", "edit"],
  ["Connection interrupted", "Question interrupted", undefined],
])("provides targeted recovery for the relay response %s", (error, title, action) => {
  const failure = chatFailure({ ...turn, error });
  expect(failure?.title).toBe(title);
  expect(failure?.action).toBe(action);
  expect(failure?.usage).toBeUndefined();
});

it("keeps a partial answer and lets the user revise a failed question without clobbering an existing draft", async () => {
  const send = vi.mocked(transport.createWorkQuestion).mockResolvedValue({ ...done, status: "failed", answer: null,
    partial_answer: "Partial finding", error: "This request exceeded the model’s context limit. Start a new question with a shorter prompt, or select a model with a larger context window." });
  render(<WorkConnectorAsk accountScope="alice" requestedQuestion={detected} />);
  expect(await screen.findByText("Partial finding")).toBeVisible();
  const edit = screen.getByRole("button", { name: "Edit question" });
  const editor = screen.getByLabelText("Project question");
  fireEvent.click(edit);
  expect(editor).toHaveValue(detected.question);
  expect(editor).toHaveFocus();
  fireEvent.change(editor, { target: { value: "My edited question" } });
  fireEvent.click(screen.getByRole("button", { name: "Continue draft" }));
  expect(editor).toHaveValue("My edited question");
  expect(send).toHaveBeenCalledTimes(1);
});

it.each([
  ["The work laptop\u00c3\u00a2\u00e2\u201a\u00ac\u00e2\u201e\u00a2s AI account has reached its usage limit.", "Usage limit reached"],
  ["The work laptop\u00e2\u20ac\u2122s AI sign-in was rejected.", "Sign-in required"],
  ["The AI provider reported a billing or spending limit.", "Billing needs attention"],
  ["The work laptop’s AI sign-in was rejected.", "Sign-in required"],
  ["The AI provider denied access.", "Access denied"],
  ["The AI provider temporarily limited requests from the work laptop.", "Requests temporarily limited"],
  ["The registered agent returned an invalid ACP message.", "Agent setup needs attention"],
])("keeps the provider's failure reason specific for %s", (error, title) => {
  const failure = chatFailure({ ...turn, response: { ...done, status: "failed", error } });
  expect(failure?.title).toBe(title);
});

it.each([
  ["Claude Code exited before starting its response.", "Claude Code stopped"],
  ["Claude Code closed the stream before finishing its answer.", "Claude Code stopped"],
  ["The installed agent CLI does not recognize a required option.", "Agent launch options incompatible"],
  ["The installed agent CLI could not find Node.js.", "Node.js unavailable"],
])("directs recovery to the computer which ran Claude for %s", (error, title) => {
  for (const local of [true, false]) {
    const connector: WorkConnector = { ...laptop, agent: "claude", label: "Studio Mac", local };
    const failure = chatFailure({ ...turn, connector, response: { ...done, status: "failed", error } });
    expect(failure?.title).toBe(title);
    expect(failure?.detail).toContain(local ? "this computer" : "Studio Mac");
  }
});

it("shows the exit code of an interrupted remote Claude process", () => {
  const connector: WorkConnector = { ...laptop, agent: "claude", label: "Studio Mac" };
  const error = "Claude Code exited before starting its response. Exit code 1.";
  const failure = chatFailure({ ...turn, connector, response: { ...done, status: "failed", error } });
  expect(failure?.detail).toContain("Exit code 1.");
  expect(failure?.detail).toContain("Studio Mac");
});

it("identifies the rejected launch flag without prescribing an agent upgrade", () => {
  const error = "The installed agent CLI does not recognize a required option. Check the executable shown in Agents on the computer running it. Rejected option --safe-mode.";
  const failure = chatFailure({ ...turn, response: { ...done, status: "failed", error } });
  expect(failure?.summary).toContain("--safe-mode");
  expect(failure?.detail).toContain("Agents");
  expect(failure?.detail).not.toMatch(/update|upgrade/i);
});

it("keeps a generic diagnostic as text and leaves retry available despite unrelated quota telemetry", async () => {
  vi.mocked(transport.createWorkQuestion).mockResolvedValue({ ...done, status: "failed", answer: null,
    error: "Model setup failed. Check sign-in and usage limits. <b>Details</b>",
    usage: { rate_limits: [{ status: "limited", resets_at: Math.floor(Date.now() / 1000) + 600 }] } });
  render(<WorkConnectorAsk accountScope="alice" requestedQuestion={detected} />);
  expect(await screen.findByText(/<b>Details<\/b>/)).toBeVisible();
  expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled();
  expect(screen.queryByRole("button", { name: "View usage" })).toBeNull();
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
  expect(send.mock.calls[1][4]).toMatchObject({ parent_id: detected.id, history: [{ question: detected.question }] });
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
