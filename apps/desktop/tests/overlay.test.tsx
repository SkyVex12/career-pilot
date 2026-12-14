// The overlay (docs/design/ui-proposal.md, "Overlay rules"): the newest question first and in
// full with the earlier ones, each pass's state in words, no empty bullet, the opacity fading
// the background only, and every behaviour kept: click-through and its way back, the menu,
// quit, the detailed answer on request, text size, compact, Ask and Answer.
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { emit } from "@tauri-apps/api/event";
import { mockWindows } from "@tauri-apps/api/mocks";
import { describe, expect, it, vi } from "vitest";
import type { Numbered, UiEvent } from "../src/api";
import { ASSIST_INVITATION_CHANNEL, type AssistInvitationMessage } from "../src/assistInvitationChannel";
import { answerLines } from "../src/AnswerText";
import Overlay, { ConversationView, passState } from "../src/Overlay";
import { fromReplay } from "../src/session";
import { installWindowDragging } from "../src/windowDrag";
import { ipc } from "./ipc";

let n = 0;
const ev = (event: UiEvent): Numbered => ({ n: n++, event });
const srv = (m: Record<string, unknown>) => ev({ kind: "server", message: { seq: n, ...m } as never });
const live = () => ev({ kind: "connection", state: { state: "live", session_id: "s1", resumed: false } });
const detected = (id: string, text: string, type = "behavioral", requiresProject?: boolean) => srv({ type: "question.detected", question_id: id, text, question_type: type, confidence: 0.9, speculative: false, requires_project_context: requiresProject });
const delta = (id: string, pass: "fast" | "deep", text: string) => srv({ type: "answer.delta", question_id: id, pass, text });
const done = (id: string, pass: "fast" | "deep") => srv({ type: "answer.done", question_id: id, pass, memory_refs: [], usage: { input_tokens: 0, cached_tokens: 0, output_tokens: 0 } });

const HOTKEYS = { toggle_overlay: "CommandOrControl+Shift+O", click_through: "CommandOrControl+Shift+T", click_through_off: "CommandOrControl+Shift+G", opacity_up: "CommandOrControl+Shift+Up", opacity_down: "CommandOrControl+Shift+Down" };

function start(events: Numbered[], running = true, prefs: Partial<{ opacity: number; compact: boolean; click_through: boolean }> = {}) {
  ipc.handle("snapshot", () => [events, running, n]);
  ipc.handle("overlay_prefs", () => ({ opacity: 1, compact: false, click_through: false, on_top: true, hotkeys: HOTKEYS, ...prefs }));
  return render(<Overlay />);
}

const twoQuestions = () => {
  n = 0;
  return [
    live(),
    detected("q1", "Tell me about an outage."),
    delta("q1", "fast", "- Froze deploys\n- Rolled back"),
    done("q1", "fast"),
    delta("q1", "deep", "- Paged at 18:05"),
    done("q1", "deep"),
    detected("q2", "How would you design alerting?", "other"),
    delta("q2", "fast", "- Alert on symptoms\n-"),
  ];
};

describe("the overlay's answers", () => {
  it("sends only confirmed project questions with the two-sided discussion while the panel is collapsed", async () => {
    n = 0;
    const user = userEvent.setup();
    const laptop = { id: "laptop", label: "Office", project_label: "Rollout", agent: "codex", online: true };
    ipc.handle("get_settings", () => ({ ready: true, account_scope: "41" }));
    ipc.handle("work_connector_locals", () => []);
    ipc.api("GET", /^\/work-connectors$/, () => ({ connectors: [laptop] }));
    ipc.api("POST", /^\/work-connectors\/laptop\/questions$/, (_path, body) => ({
      id: (body as { id: string }).id, status: "completed", answer: "See release.md.", error: null,
    }));
    start([live(), detected("old", "An earlier project question", "other", true),
      srv({ type: "transcript.final", channel: "them", speaker_id: 2, seg_id: 1, text: "We are reviewing the Atlas rollout.", start_ms: 100, end_ms: 1000 }),
      srv({ type: "transcript.final", channel: "me", seg_id: 2, text: "My concern is the retry queue.", start_ms: 1010, end_ms: 1900 }),
    ]);
    const opener = await screen.findByRole("button", { name: "Project AI" });
    expect(ipc.apiCalls().filter(call => call.path.startsWith("/work-connectors"))).toEqual([]);
    await user.click(opener);
    await user.click(await screen.findByRole("combobox", { name: /work laptop and project/i }));
    await user.click(screen.getByRole("option", { name: "Rollout · Codex" }));
    expect(screen.queryByRole("checkbox", { name: "Auto-send project questions" })).toBeNull();
    await user.click(opener);
    await user.click(screen.getByRole("button", { name: "Quick settings" }));
    const autoSend = screen.getByRole("switch", { name: "Auto-send project questions" });
    expect(autoSend).not.toBeChecked();
    await user.click(autoSend);
    expect(autoSend).toBeChecked();
    await user.click(screen.getByRole("button", { name: "Close quick settings" }));
    const projectPosts = () => ipc.apiCalls("POST").filter(call => call.path === "/work-connectors/laptop/questions?interactive_approvals=true&watch=true&answer_mode=meeting");
    await act(async () => emit("copilot://event", detected("generic", "What is a retry queue?", "other", false)));
    await act(async () => emit("copilot://event", detected("unknown", "Could you repeat that?")));
    await act(() => emit("copilot://event", srv({
      type: "question.detected", question_id: "new", text: "Possible question",
      question_type: "other", confidence: 0.8, speculative: true, requires_project_context: true,
    })));
    expect(projectPosts()).toEqual([]);
    expect(screen.queryByRole("article", { name: /Possible question/ })?.querySelector(".project-card-action")).toBeFalsy();
    await act(() => emit("copilot://event", detected("new", "What blocks it?", "other", true)));
    await waitFor(() => expect(projectPosts()).toHaveLength(1));
    expect(projectPosts()[0].body).toMatchObject({ id: "new", question: "What blocks it?",
      meeting_context: expect.stringContaining("Speaker 2: We are reviewing the Atlas rollout.\nParticipant: My concern is the retry queue."),
    });
    await act(() => emit("copilot://event", delta("new", "fast", "Ordinary live suggestion")));
    await user.click(opener);
    expect(await screen.findByText("See release.md.")).toBeVisible();
    const chat = screen.getByRole("region", { name: "Project conversation" });
    expect(within(chat).getByText("What blocks it?")).toBeVisible();
    expect(chat).not.toHaveTextContent("My concern is the retry queue.");
    await user.click(opener);
    await user.click(screen.getByRole("button", { name: "Quick settings" }));
    const enabled = screen.getByRole("switch", { name: "Auto-send project questions" });
    expect(enabled).toBeChecked();
    await user.click(enabled);
    expect(enabled).not.toBeChecked();
    await act(() => emit("copilot://event", detected("after", "What happens next?", "other", true)));
    expect(projectPosts()).toHaveLength(1);
  });

  it("loads the meeting target from Quick settings and clears auto-send on account and session changes", async () => {
    const user = userEvent.setup();
    let scope: string | null = null;
    ipc.handle("get_settings", () => ({ ready: !!scope, account_scope: scope }));
    ipc.handle("work_connector_locals", () => [{ id: "local", label: "This computer", project_label: "Rollout", agent: "codex", online: true, local: true }]);
    ipc.handle("work_connector_local_ask", ({ questionId }) => ({ id: questionId, status: "completed", answer: "Done.", error: null }));
    ipc.api("GET", /^\/work-connectors$/, () => ({ connectors: [] }));
    start([live(), detected("earlier", "Should this old question be sent?")]);
    await user.click(await screen.findByRole("button", { name: "Quick settings" }));
    const switchForMeeting = () => screen.getByRole("switch", { name: "Auto-send project questions" });
    expect(switchForMeeting()).toBeDisabled();
    expect(switchForMeeting()).not.toBeChecked();
    scope = "41";
    await act(() => emit("copilot://settings", scope));
    await waitFor(() => expect(switchForMeeting()).toBeEnabled());
    await user.click(switchForMeeting());
    expect(switchForMeeting()).toBeChecked();
    await act(() => emit("copilot://event", srv({ type: "transcript.final", channel: "me", seg_id: 0, text: "We use the copper branch.", start_ms: 0, end_ms: 820 })));
    await act(() => emit("copilot://event", detected("local-new", "What changed in the project?", "other", true)));
    const sent = () => ipc.calls.filter(c => c.cmd === "work_connector_local_ask");
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0].args).toMatchObject({ accountScope: "41", questionId: "local-new", options: {
      meeting_context: expect.stringContaining("Participant: We use the copper branch."),
    } });
    scope = "42";
    await act(() => emit("copilot://settings", scope));
    await waitFor(() => {
      expect(switchForMeeting()).toBeDisabled();
      expect(switchForMeeting()).not.toBeChecked();
    });
    await act(() => emit("copilot://event", detected("wrong-workspace", "Which branch?", "other", true)));
    await act(() => emit("copilot://event", ev({ kind: "connection", state: { state: "live", session_id: "s2", resumed: false } })));
    await waitFor(() => {
      expect(switchForMeeting()).toBeEnabled();
      expect(switchForMeeting()).not.toBeChecked();
    });
    expect(sent()).toHaveLength(1);
  });

  it.each([
    ["another account", "42", "engineering"],
    ["another profile", "41", "finance"],
  ])("blocks a late-opening Project AI panel in %s using the meeting's original workspace", async (_case, scope, profile) => {
    const user = userEvent.setup();
    ipc.handle("get_settings", () => ({ ready: true, account_scope: scope, settings: { profile } }));
    start([ev({ kind: "connection", state: { state: "live", session_id: "prior", resumed: true },
      workspace: { accountScope: "41", profile: "engineering" } }), detected("older", "Who owns our rollout?", "other", true),
      delta("older", "fast", "Check the rollout notes."), done("older", "fast")]);
    await user.click(await screen.findByRole("button", { name: "Project AI" }));
    expect(await screen.findByText("Start a meeting in this workspace to use Project AI.")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Quick settings" }));
    expect(screen.getByRole("switch", { name: "Auto-send project questions" })).toBeDisabled();
    expect(ipc.calls.some(call => call.cmd === "work_connector_local_ask")).toBe(false);
    expect(ipc.apiCalls().filter(call => call.path.startsWith("/work-connectors"))).toEqual([]);
  });

  it("asks from a specific question card and shows its streamed project answer before completion", async () => {
    const user = userEvent.setup();
    const laptop = { id: "project", label: "Office", project_label: "Rollout", agent: "codex",
      online: true, supports_streaming: true, supports_model_settings: true };
    ipc.handle("get_settings", () => ({ ready: true, account_scope: "42" }));
    ipc.handle("work_connector_locals", () => []);
    ipc.api("GET", /^\/work-connectors$/, () => ({ connectors: [laptop] }));
    const first = "Our rollout uses two stages.";
    const final = first + " The second stage waits for healthy metrics.";
    let finished = false;
    ipc.api("POST", /^\/work-connectors\/project\/questions$/, (_path, body) => ({
      id: (body as { id: string }).id, status: "running", partial_answer: first,
    }));
    ipc.api("GET", /^\/work-connectors\/project\/questions\/q1$/, () => finished
      ? { id: "q1", status: "completed", answer: final }
      : { id: "q1", status: "running", partial_answer: first });
    start(twoQuestions());
    const older = await screen.findByRole("article", { name: "Tell me about an outage." });
    const ask = within(older).getByRole("button", { name: "Ask Project AI" });
    await user.click(ask);
    const panel = await screen.findByRole("complementary", { name: "Project AI" });
    await user.click(await within(panel).findByRole("combobox", { name: /work laptop and project/i }));
    await user.click(screen.getByRole("option", { name: "Rollout · Codex" }));
    const reply = await within(panel).findByRole("region", { name: "Codex answer" });
    await waitFor(() => expect(reply).toHaveTextContent(first));
    expect(within(reply).getByRole("status")).toHaveTextContent("Answering");
    expect(older).not.toHaveTextContent(first);
    const projectPosts = () => ipc.apiCalls("POST").filter(call => call.path === "/work-connectors/project/questions?interactive_approvals=true&watch=true&answer_mode=meeting");
    expect(projectPosts().map(call => call.body))
      .toEqual([expect.objectContaining({ id: "q1", question: "Tell me about an outage." })]);
    finished = true;
    await waitFor(() => expect(reply).toHaveTextContent(final), { timeout: 2500 });
    const close = within(panel).getByRole("button", { name: "Close Project AI" });
    close.focus();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("complementary", { name: "Project AI" })).toBeNull();
    expect(ask).toHaveFocus();
    await user.click(ask);
    expect(await screen.findByRole("region", { name: "Codex answer" })).toHaveTextContent(final);
    expect(projectPosts()).toHaveLength(1);
  });

  it("keeps invitations off the live overlay and leaves its explicit end-session confirmation usable", async () => {
    const main = new BroadcastChannel(ASSIST_INVITATION_CHANNEL);
    const requests = [{ seatId: "incoming", hostName: "Jordan" }];
    try {
      start(twoQuestions());
      await userEvent.click(await screen.findByRole("button", { name: "End session" }));
      const dialog = await screen.findByRole("alertdialog");
      await act(async () => { main.postMessage({ type: "snapshot", requests } satisfies AssistInvitationMessage); });
      expect(screen.queryByRole("region", { name: "Invitation to assist" })).toBeNull();
      expect(within(dialog).getByRole("button", { name: "Keep talking" })).toBeEnabled();
      expect(ipc.calls.some(call => ["open_main_call", "seat_join"].includes(call.cmd))).toBe(false);
    } finally { main.close(); }
  });
  it("keeps the live transcript and answers visible together, without a separate screen-tools tab", async () => {
    start([...twoQuestions(), srv({ type: "transcript.partial", channel: "them", seg_id: 0, text: "What would you monitor?" })]);
    const answers = await screen.findByRole("region", { name: "Suggestions" });
    const transcript = screen.getByRole("region", { name: "Transcript" });
    expect(await within(transcript).findByText("What would you monitor?")).toBeVisible();
    expect(within(answers).getAllByRole("article")).toHaveLength(2);
    expect(screen.queryByRole("button", { name: /^(Answers|Transcript)$/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Solve" })).not.toBeInTheDocument();
    await act(() => emit("copilot://event", srv({ type: "transcript.final", channel: "them", seg_id: 0, text: "What would you monitor first?", start_ms: 0, end_ms: 1500 })));
    await act(() => emit("copilot://event", delta("q2", "fast", " Track latency")));
    expect(await within(transcript).findByText("What would you monitor first?")).toBeVisible();
    expect(await within(answers).findByText("Track latency")).toBeVisible();
    expect(screen.queryByRole("tab", { name: "Screen tools" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Attach images" })).toBeVisible();
  });

  it("links a transcript question to its visible answer without changing the layout", async () => {
    n = 0;
    start([
      live(),
      srv({ type: "transcript.final", channel: "them", seg_id: 0, text: "How did you recover?", start_ms: 0, end_ms: 1500 }),
      detected("recovery", "How did you recover?"),
      delta("recovery", "fast", "- Rolled back"),
    ]);
    const answer = await screen.findByRole("article");
    const scroll = vi.spyOn(answer, "scrollIntoView");
    await userEvent.click(within(screen.getByRole("region", { name: "Transcript" })).getByRole("button", { name: "Suggestion →" }));
    expect(scroll).toHaveBeenCalledWith({ block: "start", behavior: "smooth" });
    expect(screen.getByRole("region", { name: "Transcript" })).toBeVisible();
    expect(answer).toBeVisible();
    scroll.mockRestore();
  });

  it.each(["stacked", "split"])("preserves the saved %s layout without exposing layout settings", async layout => {
    localStorage.setItem("overlay.layout", layout);
    const first = start(twoQuestions());
    await screen.findAllByRole("article");
    await userEvent.click(screen.getByRole("button", { name: "Quick settings" }));
    expect(screen.queryByRole("combobox", { name: "Layout" })).not.toBeInTheDocument();
    expect(localStorage.getItem("overlay.layout")).toBe(layout);
    first.unmount();
    start(twoQuestions());
    await screen.findAllByRole("article");
    if (layout === "stacked") {
      expect(screen.getByRole("region", { name: "Conversation" })).toBeVisible();
      expect(screen.getByRole("region", { name: "Current suggestion" })).toBeVisible();
    } else {
      expect(screen.getByRole("region", { name: "Transcript" })).toBeVisible();
      expect(screen.getByRole("region", { name: "Suggestions" })).toBeVisible();
      expect(screen.getAllByRole("article")).toHaveLength(2);
    }
  });

  it("puts the newest question first, marked Now, with the earlier ones in full", async () => {
    start(twoQuestions());
    const cards = await screen.findAllByRole("article");
    expect(cards[0]).toHaveAccessibleName("Now: How would you design alerting?");
    expect(cards[1]).toHaveAccessibleName("Tell me about an outage.");
    expect(within(cards[1]).getByText("Froze deploys")).toBeInTheDocument();
    expect(within(cards[1]).getByText("Paged at 18:05")).toBeInTheDocument();
  });

  it("shows the text only: no Now badge, no question-type chip, no Done label", async () => {
    start([...twoQuestions(), done("q2", "fast")]);
    const now = (await screen.findAllByRole("article"))[0];
    expect(within(now).queryByText("Now")).not.toBeInTheDocument();
    expect(within(now).queryByText(/System design|Behavioral|Question/)).not.toBeInTheDocument();
    const status = now.querySelector(".pass-fast .pass-status") as HTMLElement;
    expect(status).toHaveTextContent("Done");
    expect(status).toHaveClass("ui-visually-hidden");
  });

  it("says each pass's state, with a caret while writing, and draws no empty bullet", async () => {
    start(twoQuestions());
    const now = (await screen.findAllByRole("article"))[0];
    const points = within(now).getByRole("group", { name: "Talking points" });
    expect(points).toHaveTextContent("Writing");
    expect(within(points).getAllByRole("listitem")).toHaveLength(1);
    expect(points.querySelector(".ov-caret")).not.toBeNull();
    await act(() => emit("copilot://event", done("q2", "fast")));
    await waitFor(() => expect(points).toHaveTextContent("Done"));
    expect(points.querySelector(".ov-caret")).toBeNull();
  });

  it("offers the detailed answer on request for a kind that does not start it", async () => {
    start(twoQuestions());
    const now = (await screen.findAllByRole("article"))[0];
    await userEvent.click(within(now).getByRole("button", { name: "Get the detailed answer ▾" }));
    expect(ipc.calls.find((c) => c.cmd === "expand_answer")?.args).toEqual({ questionId: "q2" });
    expect(within(now).getByRole("group", { name: "Detailed answer" })).toHaveTextContent("Queued");
  });

  it("keeps the answers without copy or feedback action rows", async () => {
    start(twoQuestions());
    const cards = await screen.findAllByRole("article");
    expect(cards).toHaveLength(2);
    for (const card of cards) {
      expect(within(card).queryByRole("button", { name: /Copy|Helpful|Not helpful/ })).not.toBeInTheDocument();
    }
    expect(within(cards[0]).getByRole("group", { name: "Talking points" })).not.toBeEmptyDOMElement();
  });

  it("scrolled down, a newer question offers New answer ↑ and does not move the view", async () => {
    start(twoQuestions());
    await screen.findAllByRole("article");
    const pane = screen.getByRole("region", { name: "Suggestions" }).querySelector(".ov-pane-body") as HTMLElement;
    pane.scrollTop = 200;
    await act(() => emit("copilot://event", detected("q3", "And on-call?")));
    expect(await screen.findByRole("button", { name: "New answer ↑" })).toBeInTheDocument();
    expect(pane.scrollTop).toBe(200);
  });
});

describe("the overlay's frame", () => {
  it("opens the end prompt immediately, fits the off-screen overlay above the taskbar and lets Escape cancel", async () => {
    mockWindows("overlay");
    const position = { x: 425, y: 514 };
    const size = { width: 952, height: 620 };
    const workArea = { position: { x: 0, y: 0 }, size: { width: 1600, height: 800 } };
    let allowMonitorRead!: () => void;
    const monitorReady = new Promise<void>(resolve => { allowMonitorRead = resolve; });
    ipc.handle("plugin:window|current_monitor", async () => {
      await monitorReady;
      return { name: "Display", position: workArea.position, size: { width: 1600, height: 844 }, scaleFactor: 1.25, workArea };
    });
    ipc.handle("plugin:window|outer_position", () => position);
    ipc.handle("plugin:window|outer_size", () => size);
    start(twoQuestions());
    await userEvent.click(await screen.findByRole("button", { name: "End session" }));
    expect(screen.getByRole("alertdialog", { name: "End this session?" })).toBeVisible();
    expect(ipc.calls.some(c => c.cmd === "plugin:window|set_position")).toBe(false);
    allowMonitorRead();
    await waitFor(() => {
      const move = ipc.calls.find(c => c.cmd === "plugin:window|set_position");
      expect(move).toBeDefined();
      expect(JSON.parse(JSON.stringify(move!.args.value))).toEqual({ Physical: { x: position.x, y: 180 } });
    });
    expect(ipc.calls.some(c => c.cmd === "plugin:window|set_size")).toBe(false);
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "End session" })).toBeEnabled();
    expect(ipc.calls.some(c => c.cmd === "end_session")).toBe(false);
  });

  it("can drag the dimmed overlay and confirm when the monitor cannot be read", async () => {
    mockWindows("overlay");
    ipc.handle("plugin:window|current_monitor", () => { throw new Error("Display unavailable"); });
    const stopDragging = installWindowDragging();
    try {
      const user = userEvent.setup();
      start(twoQuestions());
      await user.click(await screen.findByRole("button", { name: "End session" }));
      const dialog = screen.getByRole("alertdialog", { name: "End this session?" });
      const backdrop = document.querySelector<HTMLElement>(".ui-scrim")!;
      for (const target of [backdrop, within(dialog).getByRole("heading", { name: "End this session?" })]) {
        await user.pointer({ target, keys: "[MouseLeft]" });
      }
      expect(ipc.calls.filter(c => c.cmd === "start_window_drag")).toHaveLength(2);
      expect(dialog).toBeVisible();
      expect(ipc.calls.some(c => c.cmd === "end_session")).toBe(false);
      await user.click(within(dialog).getByRole("button", { name: "End session" }));
      expect(ipc.calls.filter(c => c.cmd === "end_session")).toEqual([{ cmd: "end_session", args: { summarize: true } }]);
      expect(ipc.calls.filter(c => c.cmd === "start_window_drag")).toHaveLength(2);
    } finally {
      stopDragging();
    }
  });

  it("asks before ending a host call and keeps the call intact when cancelled", async () => {
    start(twoQuestions());
    await screen.findAllByRole("article");
    await userEvent.click(screen.getByRole("button", { name: "End session" }));
    const dialog = screen.getByRole("alertdialog", { name: "End this session?" });
    expect(ipc.calls.some((c) => c.cmd === "end_session")).toBe(false);
    await userEvent.click(within(dialog).getByRole("button", { name: "Keep talking" }));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(screen.getAllByRole("article")).toHaveLength(2);
    expect(ipc.calls.some((c) => c.cmd === "end_session" || c.cmd === "plugin:window|hide")).toBe(false);
  });

  it.each([true, false])("ends a host call with summarize=%s only after confirmation", async (summarize) => {
    ipc.api("GET", /^\/sessions\/s1$/, () => ({ id: "s1", mode: "interview", store_transcript: true }));
    let finish!: () => void;
    ipc.handle("end_session", () => new Promise<void>((resolve) => { finish = resolve; }));
    start(twoQuestions());
    await screen.findAllByRole("article");
    await userEvent.click(screen.getByRole("button", { name: "End session" }));
    const dialog = screen.getByRole("alertdialog");
    const summary = within(dialog).getByRole("checkbox", { name: "Create a summary" });
    expect(summary).toBeChecked();
    if (!summarize) await userEvent.click(summary);
    await userEvent.click(within(dialog).getByRole("button", { name: "End session" }));
    expect(ipc.calls.filter((c) => c.cmd === "end_session")).toEqual([{ cmd: "end_session", args: { summarize } }]);
    for (const button of within(dialog).getAllByRole("button")) expect(button).toBeDisabled();
    expect(dialog).toBeVisible();
    await act(async () => finish());
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(ipc.calls.some((c) => c.cmd === "plugin:window|hide" || c.cmd === "open_main_call")).toBe(false);
  });

  it.each([true, false])("keeps a failed end attempt visible and retryable with summarize=%s", async (summarize) => {
    ipc.handle("end_session", () => { throw "Could not end the session. Try again."; });
    start(twoQuestions());
    await screen.findAllByRole("article");
    await userEvent.click(screen.getByRole("button", { name: "End session" }));
    const dialog = screen.getByRole("alertdialog");
    if (!summarize) await userEvent.click(within(dialog).getByRole("checkbox", { name: "Create a summary" }));
    const action = within(dialog).getByRole("button", { name: "End session" });
    await userEvent.click(action);
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Could not end the session. Try again.");
    expect(action).toBeEnabled();
    expect(ipc.calls.some((c) => c.cmd === "plugin:window|hide" || c.cmd === "open_main_call")).toBe(false);
    await userEvent.click(within(dialog).getByRole("button", { name: "Keep talking" }));
    expect(screen.getAllByRole("article")).toHaveLength(2);
    expect(screen.getByRole("button", { name: "Answer" })).toBeEnabled();
  });

  it("uses the standup and transcript choices saved for the active call", async () => {
    ipc.api("GET", /^\/sessions\/s1$/, () => ({ id: "s1", mode: "standup", store_transcript: false }));
    start(twoQuestions());
    await screen.findAllByRole("article");
    await userEvent.click(screen.getByRole("button", { name: "End session" }));
    const dialog = screen.getByRole("alertdialog");
    await within(dialog).findByText(/The summary keeps your standup report and commitments/);
    expect(dialog).toHaveTextContent("The transcript is not stored");
    expect(within(dialog).getByRole("button", { name: "End session" })).toBeEnabled();
  });

  it("returns to setup from an inactive overlay without ending a call", async () => {
    n = 0;
    start([], false);
    await userEvent.click(screen.getByRole("button", { name: "Return to session setup" }));
    expect(ipc.calls.some((c) => c.cmd === "open_main_call")).toBe(true);
    expect(ipc.calls.some((c) => c.cmd === "end_session")).toBe(false);
  });

  it("dismisses stale end confirmations when the call stops or changes", async () => {
    start(twoQuestions());
    await screen.findAllByRole("article");
    await userEvent.click(screen.getByRole("button", { name: "End session" }));
    await act(() => emit("copilot://event", ev({ kind: "stopped", reason: "ended" })));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    await act(() => emit("copilot://event", ev({ kind: "connection", state: { state: "live", session_id: "s2", resumed: false } })));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "End session" }));
    await act(() => emit("copilot://event", ev({ kind: "connection", state: { state: "live", session_id: "s3", resumed: false } })));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(ipc.calls.some((c) => c.cmd === "end_session")).toBe(false);
  });

  it("lets guests hide their overlay without offering to end the host's call", async () => {
    mockWindows("overlay");
    n = 0;
    start([srv({ type: "seat.ready", session_id: "s1", seat_id: "guest-1", host_name: "Alex", mode: "interview", title: "Acme onsite", capabilities: ["view", "note"], host_connected: true, sharing: true })]);
    const hide = await screen.findByRole("button", { name: "Hide overlay" });
    await act(() => emit("copilot://event", detected("guest-question", "What changed in the project?")));
    expect(screen.queryByRole("button", { name: /Project AI/i })).not.toBeInTheDocument();
    expect(ipc.apiCalls().filter(call => call.path.startsWith("/work-connectors"))).toEqual([]);
    expect(screen.queryByRole("button", { name: "End session" })).not.toBeInTheDocument();
    await userEvent.click(hide);
    expect(ipc.calls.some((c) => c.cmd === "plugin:window|hide")).toBe(true);
    expect(ipc.calls.some((c) => c.cmd === "end_session")).toBe(false);
  });

  it("fades the background with the opacity setting, never the whole window", async () => {
    const { container } = start(twoQuestions(), true, { opacity: 0.35 });
    const root = container.querySelector(".ov") as HTMLElement;
    await waitFor(() => expect(root.style.getPropertyValue("--ov-alpha")).toBe("0.35"));
    expect(root.style.opacity).toBe("");
  });

  it("click-through says the way back, in readable keys", async () => {
    start(twoQuestions(), true, { click_through: true });
    expect(await screen.findByText(/Click-through on/)).toHaveTextContent("Click-through on · Ctrl+Shift+G turns it off");
  });

  it("the menu closes with Escape, back on the gear; quitting mid-call asks first", async () => {
    start(twoQuestions());
    await screen.findAllByRole("article");
    const gear = screen.getByRole("button", { name: "Quick settings" });
    await userEvent.click(gear);
    const menu = screen.getByRole("dialog", { name: "Quick settings" });
    expect(within(menu).getByRole("slider", { name: "Window transparency" })).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "Quick settings" })).not.toBeInTheDocument();
    expect(gear).toHaveFocus();
    await userEvent.click(gear);
    await userEvent.click(screen.getByRole("button", { name: "Quit CoRuby" }));
    expect(ipc.calls.some((c) => c.cmd === "quit_app")).toBe(false);
    await userEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Quit CoRuby" }));
    expect(ipc.calls.some((c) => c.cmd === "quit_app")).toBe(true);
  });

  it("not in a call, Quit quits at once", async () => {
    n = 0;
    start([], false);
    await userEvent.click(screen.getByRole("button", { name: "Quick settings" }));
    await userEvent.click(screen.getByRole("button", { name: "Quit CoRuby" }));
    expect(ipc.calls.some((c) => c.cmd === "quit_app")).toBe(true);
    expect(screen.getByText("No session running. Start one in the main window.")).toBeInTheDocument();
  });

  it("keep on top and click-through are switches; click-through turns on only", async () => {
    start(twoQuestions());
    await userEvent.click(screen.getByRole("button", { name: "Quick settings" }));
    await userEvent.click(screen.getByRole("switch", { name: "Keep on top" }));
    expect(ipc.calls.find((c) => c.cmd === "set_overlay_on_top")?.args).toEqual({ on: false });
    await userEvent.click(screen.getByRole("switch", { name: "Click-through" }));
    expect(ipc.calls.find((c) => c.cmd === "set_click_through")?.args).toEqual({ on: true });
  });

  it("text size steps with Ctrl+plus and A+, compact is remembered", async () => {
    start(twoQuestions());
    await screen.findAllByRole("article");
    await userEvent.keyboard("{Control>}={/Control}");
    expect(localStorage.getItem("overlay.textScale")).toBe("1.1");
    await userEvent.click(screen.getByRole("button", { name: "Quick settings" }));
    await userEvent.click(screen.getByRole("button", { name: /Larger text/ }));
    expect(localStorage.getItem("overlay.textScale")).toBe("1.25");
    await userEvent.click(screen.getByRole("button", { name: "Compact: answers only" }));
    expect(ipc.calls.find((c) => c.cmd === "set_overlay_view")?.args).toEqual({ compact: true });
    expect(screen.queryByRole("region", { name: "Transcript" })).not.toBeInTheDocument();
  });

  it("applies saved text, highlight and contrast choices across layouts", async () => {
    localStorage.setItem("overlay.answerTextColor", "green");
    localStorage.setItem("overlay.answerHighlight", "amber");
    localStorage.setItem("overlay.highContrast", "true");
    start(twoQuestions());
    await screen.findAllByRole("article");
    await userEvent.click(screen.getByRole("button", { name: "Quick settings" }));
    expect(screen.queryByText("Answer colors and contrast")).not.toBeInTheDocument();
    expect(screen.queryByRole("radiogroup", { name: "Answer text color" })).not.toBeInTheDocument();
    expect(screen.queryByRole("radiogroup", { name: "Highlight color" })).not.toBeInTheDocument();
    expect(screen.queryByRole("switch", { name: "High-contrast reading" })).not.toBeInTheDocument();
    const pane = () => screen.getAllByRole("article")[0].closest(".ov-body");
    expect(pane()).toHaveAttribute("data-answer-text", "green");
    expect(pane()).toHaveAttribute("data-answer-highlight", "amber");
    expect(pane()).toHaveAttribute("data-high-contrast", "true");
    await userEvent.click(screen.getByRole("button", { name: "Compact: answers only" }));
    expect(pane()).toHaveAttribute("data-high-contrast", "true");
    expect(localStorage.getItem("overlay.answerTextColor")).toBe("green");
  });

  it("asks a typed question with Enter, and Answer asks for a reply", async () => {
    start(twoQuestions());
    await screen.findAllByRole("article");
    await userEvent.type(screen.getByRole("textbox", { name: "Question" }), "What about cost?{Enter}");
    expect(ipc.calls.find((c) => c.cmd === "force_question")?.args).toEqual({ text: "What about cost?" });
    await userEvent.click(screen.getByRole("button", { name: "Answer" }));
    expect(ipc.calls.find((c) => c.cmd === "respond")?.args).toEqual({ text: null });
  });

  it("has no axe violations", async () => {
    start(twoQuestions());
    await screen.findAllByRole("article");
    const axe = (await import("axe-core")).default;
    const r = await axe.run(document.body, { rules: { "color-contrast": { enabled: false }, region: { enabled: false } } });
    expect(r.violations.map((v) => `${v.id}: ${v.nodes.map((x) => x.target.join(" ")).join(", ")}`)).toEqual([]);
  });
});

describe("a replay (History)", () => {
  it("reads in the order the call went, with no Now", () => {
    const s = fromReplay({
      session_id: "s1",
      stored: true,
      started_at: null,
      segments: [],
      questions: [
        { id: "a", text: "First?", type: "technical", forced: false, offset_ms: 1000, feedback: "up", fast: { text: "- one", source: "model", refs: [], expanded: false }, deep: null },
        { id: "b", text: "Second?", type: "technical", forced: false, offset_ms: 2000, feedback: null, fast: { text: "- two", source: "model", refs: [], expanded: false }, deep: null },
      ],
    });
    render(<ConversationView s={s} compact={false} layout="split" textScale={1} live={false} ratings={{ a: "up", b: null }} emptyAnswers="" emptyTranscript="" showMe />);
    const cards = screen.getAllByRole("article");
    expect(cards.map((c) => c.getAttribute("aria-label"))).toEqual(["First?", "Second?"]);
    expect(within(cards[0]).queryByRole("button", { name: "Helpful" })).not.toBeInTheDocument();
  });
});

describe("helpers", () => {
  it("states in words", () => {
    const p = { text: "", done: false, error: null, source: null, refs: [] };
    expect(passState(p, "fast").text).toBe("Thinking");
    expect(passState(p, "deep").text).toBe("Queued");
    expect(passState({ ...p, text: "x" }, "fast").text).toBe("Writing");
    expect(passState({ ...p, done: true, source: "prepared" }, "fast").text).toBe("Done · prepared");
    expect(passState({ ...p, error: "cancelled" }, "deep").text).toBe("Stopped for a newer question");
    expect(passState({ ...p, error: "timeout" }, "deep").text).toBe("Failed (timeout)");
  });
  it("a bullet waits for its first word", () => {
    expect(answerLines("- one\n-")).toEqual(["- one"]);
    expect(answerLines("- one\n- ")).toEqual(["- one"]);
    expect(answerLines("- one\n- t")).toEqual(["- one", "- t"]);
  });
});
