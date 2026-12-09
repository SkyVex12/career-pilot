import type { LiveAudioStatus, MeetingAudioApp } from "../src/api";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { emit, listen } from "@tauri-apps/api/event";
import { mockWindows } from "@tauri-apps/api/mocks";
import { describe, expect, it, vi } from "vitest";
import type { Numbered, ShotView, UiEvent } from "../src/api";
import Overlay from "../src/Overlay";
import { CodingBar } from "../src/CodingBar";
import { ScreenChip } from "../src/screenui";
import { SCREEN_OFF } from "../src/screen";
import { initial } from "../src/session";
import { SETTINGS, settingsView } from "./fixtures";
import { ipc } from "./ipc";

let n = 0;
const event = (value: UiEvent): Numbered => ({ n: n++, event: value });
const server = (value: Record<string, unknown>) => event({ kind: "server", message: { seq: n, ...value } as never });
const live = () => event({ kind: "connection", state: { state: "live", session_id: "s1", resumed: false } });
const shot = (id: number): ShotView => ({ id, url: "data:image/webp;base64,UklGRg==", title: `Problem ${id}`, width: 500, height: 400, bytes: 100, source: "window", capture_ms: 2, encode_ms: 2 });
function start(guest = false, { compact = false, running = true } = {}) {
  n = 0;
  const events = [live()];
  if (guest) events.push(server({ type: "seat.ready", session_id: "s1", seat_id: "guest1", host_name: "Alex", mode: "interview", title: "Interview", capabilities: ["view", "note"], host_connected: true, sharing: true }));
  events.push(server({ type: "question.detected", question_id: "q1", text: "How did you recover?", question_type: "other", confidence: 1, speculative: false }), server({ type: "answer.delta", question_id: "q1", pass: "fast", text: "- Rolled back" }));
  ipc.handle("snapshot", () => [running ? events : [], running, n]);
  ipc.handle("overlay_prefs", () => ({ opacity: 1, compact, click_through: false, on_top: true, hotkeys: {} }));
  ipc.handle("get_settings", () => ({ settings: SETTINGS }));
  mockWindows("overlay");
  return render(<Overlay />);
}

describe("the approved overlay interactions", () => {
  it("loads personal notes on demand and hides them immediately when another window changes the login", async () => {
    start(false, { running: false });
    ipc.handle("get_settings", () => settingsView({ account_scope: "4" }));
    ipc.api("GET", /^\/me\/overlay-notes$/, () => ({
      account_id: "original-account", limit: 30, notes: [
        { id: "note", title: "Interview notes", body: "Private talking points", revision: 1, updated_at: "2026-12-01T10:00:00Z" },
      ],
    }));
    const trigger = screen.getByRole("button", { name: "Notes" });
    expect(ipc.apiCalls().some(request => request.path.startsWith("/me/overlay-notes"))).toBe(false);
    await userEvent.click(trigger);
    expect(await screen.findByDisplayValue("Private talking points")).toBeVisible();
    expect(ipc.calls.find(call => call.args.path === "/me/overlay-notes")?.args.accountScope).toBe("4");
    let finishAccountRead!: (value: ReturnType<typeof settingsView>) => void;
    const accountRead = new Promise<ReturnType<typeof settingsView>>(resolve => { finishAccountRead = resolve; });
    ipc.handle("get_settings", () => accountRead);
    await act(() => emit("copilot://settings", "5"));
    expect(screen.queryByDisplayValue("Private talking points")).toBeNull();
    await act(async () => finishAccountRead(settingsView({ ready: false, account_scope: "5" })));
    expect(await screen.findByText("Sign in to save notes.")).toBeVisible();
    expect(ipc.apiCalls().filter(request => request.path.startsWith("/me/overlay-notes"))).toHaveLength(1);
  });

  it.each([false, true])("switches both devices from the host header (compact: %s)", async compact => {
    start(false, { compact });
    ipc.handle("live_status", () => ({ running: true, captures_audio: true }));
    ipc.handle("list_devices", () => ({
      inputs: [{ id: "usb-mic", name: "USB microphone" }],
      outputs: [{ id: "headset", name: "Headset speakers" }],
    }));
    const trigger = await screen.findByRole("button", { name: "Live audio" });
    const language = screen.getByRole("button", { name: "Session language" });
    const guests = screen.getByRole("button", { name: "Assistants" });
    expect(trigger).toHaveTextContent("");
    expect(trigger.closest(".ov")).toHaveClass(compact ? "is-compact" : "ov");
    expect(language.compareDocumentPosition(trigger) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(trigger.compareDocumentPosition(guests) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    if (compact) await userEvent.click(trigger);
    else await userEvent.hover(trigger);
    const panel = await screen.findByRole("dialog", { name: "Live audio" });
    const mic = await within(panel).findByRole("combobox", { name: "Microphone" });
    const output = within(panel).getByRole("combobox", { name: "Session audio from" });
    await waitFor(() => expect(mic).toBeEnabled());
    expect(within(panel).getAllByRole("combobox")).toHaveLength(2);
    expect(within(panel).queryByRole("switch")).toBeNull();
    expect(within(panel).queryByRole("button")).toBeNull();
    await userEvent.click(mic);
    expect(screen.queryByRole("option", { name: "Headset speakers" })).toBeNull();
    await userEvent.keyboard("{Escape}");
    expect(panel).toBeVisible();
    expect(screen.queryByRole("listbox")).toBeNull();
    await userEvent.click(mic);
    await userEvent.click(await screen.findByRole("option", { name: "USB microphone" }));
    expect(mic).toHaveValue("usb-mic");
    await userEvent.click(output);
    expect(screen.queryByRole("option", { name: "USB microphone" })).toBeNull();
    await userEvent.click(await screen.findByRole("option", { name: "Headset speakers" }));
    expect(output).toHaveValue("headset");
    expect(ipc.calls.filter(c => c.cmd === "set_audio_preference").map(c => c.args.preference)).toEqual([
      { key: "mic_device", value: "usb-mic" }, { key: "output_device", value: "headset" },
    ]);

    ipc.handle("set_audio_preference", () => { throw "Cannot open this output"; });
    await userEvent.click(output);
    await userEvent.click(await screen.findByRole("option", { name: "System default" }));
    expect(await screen.findByText("Cannot open this output")).toBeVisible();
    expect(output).toHaveValue("headset");
    expect(panel).toBeVisible();
    await userEvent.keyboard("{Escape}");
    expect(trigger).toHaveFocus();
    expect(screen.queryByRole("dialog", { name: "Live audio" })).toBeNull();
    expect(ipc.calls.some(c => ["audio_check", "start_session", "end_session", "open_main_settings"].includes(c.cmd))).toBe(false);
  });

  it("opens Live audio on hover without interrupting the question and dismisses it after leaving the panel", async () => {
    start();
    const audio = await screen.findByRole("button", { name: "Live audio" });
    const question = screen.getByRole("textbox", { name: "Question" });
    await userEvent.type(question, "draft");
    const user = userEvent.setup();
    await user.hover(audio);
    const panel = await screen.findByRole("dialog", { name: "Live audio" });
    expect(question).toHaveFocus();
    await user.hover(panel);
    await act(() => new Promise<void>(resolve => setTimeout(resolve, 300)));
    expect(panel).toBeVisible();
    await user.unhover(panel);
    await waitFor(() => expect(panel).not.toBeInTheDocument());
    await user.hover(audio);
    await screen.findByRole("dialog", { name: "Live audio" });
    await user.keyboard("{Escape}");
    expect(question).toHaveFocus();
    expect(question).toHaveValue("draft");
    expect(screen.queryByRole("dialog", { name: "Live audio" })).toBeNull();
    expect(ipc.calls.some(call => call.cmd === "set_audio_preference")).toBe(false);
  });

  it("keeps the selected output by default and changes only the interviewer source after an explicit app choice", async () => {
    start();
    const zoom = { id: "112", name: "Zoom" }, teams = { id: "257", name: "Teams" };
    let apps = [zoom];
    let selected: MeetingAudioApp | null = null;
    const status = (): LiveAudioStatus => ({
      can_select_meeting_app: true, meeting_app: selected, output_id: "earbuds",
      isolated: !!selected, reason: selected ? null : "In Live audio, choose the meeting app under Interviewer source.",
    });
    ipc.handle("live_audio_status", status);
    ipc.handle("live_meeting_apps", () => apps);
    ipc.handle("set_live_meeting_app", ({ appId }) => { selected = apps.find(app => app.id === appId) ?? null; return status(); });
    await userEvent.click(await screen.findByRole("button", { name: "Live audio" }));
    const panel = within(await screen.findByRole("dialog", { name: "Live audio" }));
    const source = await panel.findByRole("combobox", { name: "Interviewer source" });
    expect(source).toHaveTextContent("Selected output device");
    expect(panel.getByText(/all tabs and output devices/)).toBeVisible();
    expect(ipc.calls.some(call => call.cmd === "set_live_meeting_app")).toBe(false);
    await userEvent.click(source);
    await userEvent.click(screen.getByRole("option", { name: "Zoom" }));
    expect(source).toHaveValue(zoom.id);
    apps = [teams];
    await userEvent.click(panel.getByRole("button", { name: "Refresh app list" }));
    await userEvent.click(source);
    expect(screen.getByRole("option", { name: "Zoom", selected: true })).toBeVisible();
    await userEvent.click(screen.getByRole("option", { name: "Teams" }));
    expect(source).toHaveValue(teams.id);
    await userEvent.click(source);
    await userEvent.click(screen.getByRole("option", { name: "Selected output device" }));
    expect(ipc.calls.filter(call => call.cmd === "set_live_meeting_app").map(call => call.args)).toEqual([
      { sessionId: "s1", appId: zoom.id }, { sessionId: "s1", appId: teams.id }, { sessionId: "s1", appId: null },
    ]);
    expect(ipc.calls.some(call => call.cmd === "set_audio_preference")).toBe(false);
    await userEvent.click(screen.getByRole("button", { name: "Reading aloud" }));
    const reading = within(await screen.findByRole("dialog", { name: "Reading aloud" }));
    expect(reading.queryByRole("combobox", { name: "Interviewer source" })).toBeNull();
    expect(reading.getByText(/In Live audio, choose the meeting app/)).toBeVisible();
  });

  it("opens Live audio on keyboard activation or touch tap", async () => {
    start();
    const user = userEvent.setup();
    const audio = await screen.findByRole("button", { name: "Live audio" });
    audio.focus();
    await user.keyboard("{Enter}");
    expect(await screen.findByRole("dialog", { name: "Live audio" })).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(audio).toHaveFocus();
    await user.pointer({ keys: "[TouchA>]", target: audio });
    await act(() => new Promise<void>(resolve => setTimeout(resolve, 180)));
    expect(screen.queryByRole("dialog", { name: "Live audio" })).toBeNull();
    await user.pointer("[/TouchA]");
    expect(await screen.findByRole("dialog", { name: "Live audio" })).toBeVisible();
    await user.click(screen.getByRole("textbox", { name: "Question" }));
    expect(screen.queryByRole("dialog", { name: "Live audio" })).toBeNull();
  });

  it("keeps only the newly opened language or audio menu when moving between toolbar controls", async () => {
    ipc.api("GET", /^\/call-languages$/, () => ({ items: [{ id: "en", name: "English" }, { id: "vi", name: "Vietnamese" }] }));
    start();
    await screen.findByRole("article");
    await act(() => emit("copilot://event", server({ type: "session.ready", spoken_language: "en", language_switching: true, limits: { max_minutes: 60 } })));
    const user = userEvent.setup();
    const language = screen.getByRole("button", { name: "Session language" });
    const audio = screen.getByRole("button", { name: "Live audio" });
    await user.click(audio);
    expect(await screen.findByRole("dialog", { name: "Live audio" })).toBeVisible();
    await user.hover(language);
    await screen.findByRole("combobox", { name: "Search session languages" });
    expect(screen.queryByRole("dialog", { name: "Live audio" })).toBeNull();
    await user.hover(audio);
    expect(await screen.findByRole("dialog", { name: "Live audio" })).toBeVisible();
    expect(screen.queryByRole("combobox", { name: "Search session languages" })).toBeNull();
  });

  it("shows the device picker only while hosting a live call", async () => {
    const guest = start(true);
    await screen.findByText("Assisting");
    expect(screen.queryByRole("button", { name: "Live audio" })).toBeNull();
    guest.unmount();
    start(false, { running: false });
    await screen.findByText("No session running. Start one in the main window.");
    expect(screen.queryByRole("button", { name: "Live audio" })).toBeNull();
  });

  it("opens settings on hover and keeps the panel usable until the pointer leaves", async () => {
    start();
    const gear = screen.getByRole("button", { name: "Quick settings" });
    gear.focus();
    fireEvent.pointerEnter(gear, { pointerType: "mouse" });
    const panel = await screen.findByRole("dialog", { name: "Quick settings" });
    expect(gear).toHaveFocus();
    fireEvent.pointerLeave(gear, { pointerType: "mouse" });
    fireEvent.pointerEnter(panel, { pointerType: "mouse" });
    expect(panel).toBeVisible();
    fireEvent.pointerLeave(panel, { pointerType: "mouse" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Quick settings" })).not.toBeInTheDocument());
  });

  it("keeps the shared on-top value when a native window rejects the change", async () => {
    start();
    ipc.handle("set_overlay_on_top", () => { throw "Window update failed"; });
    await userEvent.click(screen.getByRole("button", { name: "Quick settings" }));
    await userEvent.click(screen.getByRole("switch", { name: "Keep on top" }));
    expect((await screen.findByText("Window update failed")).closest('[role="alert"]')).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Keep on top" })).toBeChecked();
  });

  it("saves Stealth with freshly read settings, preserving unrelated changes", async () => {
    start();
    let current = { ...SETTINGS, stealth: false, mic_device: "first" };
    ipc.handle("get_settings", () => ({ settings: current }));
    await userEvent.click(screen.getByRole("button", { name: "Quick settings" }));
    const toggle = await screen.findByRole("switch", { name: "Stealth mode" });
    await waitFor(() => expect(toggle).toBeEnabled());
    current = { ...current, mic_device: "changed-in-main" };
    await userEvent.click(toggle);
    await waitFor(() => expect(ipc.calls.find(c => c.cmd === "save_settings")?.args).toMatchObject({ settings: { stealth: true, mic_device: "changed-in-main" } }));
    expect(toggle).toBeChecked();
  });

  it("closes quick settings with Escape and lets an outside End click work immediately", async () => {
    start();
    await screen.findByRole("article");
    await userEvent.click(screen.getByRole("button", { name: "Quick settings" }));
    expect(screen.queryByRole("combobox", { name: "Layout" })).not.toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "Session mode" })).not.toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "Paragraphs" })).toBeVisible();
    expect(screen.getByRole("dialog", { name: "Quick settings" })).toBeVisible();
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "Quick settings" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Quick settings" }));
    await userEvent.click(screen.getByRole("button", { name: "End session" }));
    expect(screen.queryByRole("dialog", { name: "Quick settings" })).not.toBeInTheDocument();
    expect(screen.getByRole("alertdialog", { name: "End this session?" })).toBeVisible();
    expect(ipc.calls.some(c => c.cmd === "end_session")).toBe(false);
  });

  it("keeps quick settings usable as the live transcript follows new speech", async () => {
    start();
    await screen.findByRole("article");
    await userEvent.click(screen.getByRole("button", { name: "Quick settings" }));
    const slider = screen.getByRole("slider", { name: "Floating window transparency" });
    expect(slider).toHaveFocus();
    await act(() => emit("copilot://event", server({ type: "transcript.final", channel: "them", seg_id: 1, text: "Tell me more.", start_ms: 1500, end_ms: 2200 })));
    expect(await screen.findByText("Tell me more.")).toBeVisible();
    // jsdom does not dispatch the scroll event generated by the transcript's scrollTop update.
    fireEvent.scroll(screen.getByRole("region", { name: "Transcript" }).querySelector(".ov-follow")!);
    expect(slider).toHaveFocus();
    fireEvent.change(slider, { target: { value: "70" } });
    await waitFor(() => expect(ipc.calls).toContainEqual(expect.objectContaining({ cmd: "set_overlay_opacity", args: { value: 0.7 } })));
    expect(screen.getByRole("dialog", { name: "Quick settings" })).toBeVisible();
  });

  it("keeps a partially typed language search when the transcript scrolls", async () => {
    ipc.api("GET", /^\/call-languages$/, () => ({ items: [{ id: "en", name: "English" }, { id: "vi", name: "Vietnamese" }] }));
    start();
    await screen.findByRole("article");
    await act(() => emit("copilot://event", server({ type: "session.ready", spoken_language: "en", language_switching: true, limits: { max_minutes: 60 } })));
    await userEvent.click(screen.getByRole("button", { name: "Session language" }));
    const search = screen.getByRole("combobox", { name: "Search session languages" });
    await userEvent.type(search, "viet");
    fireEvent.scroll(screen.getByRole("region", { name: "Transcript" }).querySelector(".ov-follow")!);
    expect(search).toHaveFocus();
    expect(search).toHaveValue("viet");
    await userEvent.keyboard("{Enter}");
    expect(ipc.calls).toContainEqual(expect.objectContaining({ cmd: "set_spoken_language", args: expect.objectContaining({ language: "vi" }) }));
  });

  it("keeps internal scrolling usable and dismisses when the anchor moves or the window blurs", async () => {
    start();
    await userEvent.click(screen.getByRole("button", { name: "Quick settings" }));
    fireEvent.scroll(screen.getByRole("dialog", { name: "Quick settings" }));
    expect(screen.getByRole("dialog", { name: "Quick settings" })).toBeVisible();
    fireEvent.scroll(document);
    expect(screen.getByRole("dialog", { name: "Quick settings" })).toBeVisible();
    const gear = screen.getByRole("button", { name: "Quick settings" });
    vi.spyOn(gear, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 24, 32, 32));
    fireEvent.scroll(document);
    expect(screen.queryByRole("dialog", { name: "Quick settings" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Assistants" }));
    expect(screen.getByRole("dialog", { name: "Assistants" })).toBeVisible();
    fireEvent.blur(window);
    expect(screen.queryByRole("dialog", { name: "Assistants" })).not.toBeInTheDocument();
  });

  it("floats hotkey screenshots above the composer without switching away from the conversation", async () => {
    start();
    const answer = await screen.findByRole("article");
    expect(screen.queryByRole("tab", {name:"Screen tools"})).not.toBeInTheDocument();
    await act(() => emit("copilot://coding-shots", [shot(7)]));
    const tray = await screen.findByRole("list", {name:"Screenshots ready to answer"});
    expect(tray).toBeVisible();
    expect(answer).toBeVisible();
    expect(tray.closest(".ov-composer")).toContainElement(screen.getByRole("textbox", {name:"Question"}));
    await userEvent.click(screen.getByRole("button", {name:"Answer"}));
    expect(ipc.calls.some(c => c.cmd === "coding_solve")).toBe(true);
    expect(ipc.calls.some(c => c.cmd === "respond")).toBe(false);
  });

  it.each([["Capture full display", false], ["Capture window", true]] as const)("uses the requested screenshot area from the plus menu: %s", async (label, windowOnly) => {
    start();
    await userEvent.click(await screen.findByRole("button", { name: "Attach images" }));
    await userEvent.click(screen.getByRole("menuitem", { name: label }));
    expect(ipc.calls).toContainEqual({ cmd: "coding_add_shot", args: { windowOnly, sessionId: "s1" } });
  });

  it("keeps Add image between the question input and its submit button", async () => {
    start();
    const question = await screen.findByRole("textbox", { name: "Question" });
    const form = question.closest("form")!;
    const add = within(form).getByRole("button", { name: "Attach images" });
    const submit = within(form).getByRole("button", { name: "Answer" });
    expect(submit).toHaveAttribute("type", "submit");
    expect(question.compareDocumentPosition(add) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(add.compareDocumentPosition(submit) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it.each(["picker", "paste"])("adds an image via %s and sends it with the typed question", async entry => {
    start();
    const input = await screen.findByRole("textbox", { name: "Question" });
    const file = Object.assign(new File(["image"], "diagram.png", { type: "image/png" }), {
      arrayBuffer: async () => Uint8Array.of(1, 2, 3).buffer,
    });
    await userEvent.type(input, "What changed?");
    if (entry === "picker") {
      const picker = screen.getByLabelText("Choose images");
      const open = vi.spyOn(picker, "click");
      await userEvent.click(screen.getByRole("button", { name: "Attach images" }));
      await userEvent.click(screen.getByRole("menuitem", { name: "Choose images…" }));
      expect(open).toHaveBeenCalledTimes(1);
      fireEvent.change(picker, { target: { files: [file] } });
    } else {
      fireEvent.paste(input, { clipboardData: { files: [file], getData: () => "" } });
    }
    await waitFor(() => expect(ipc.calls.some(call => call.cmd === "coding_attach_image")).toBe(true));
    await act(() => emit("copilot://coding-shots", [{ ...shot(23), source: "attachment", attachment_session: "s1", title: file.name }]));
    await userEvent.click(screen.getByRole("button", { name: "Ask" }));
    expect(ipc.calls).toContainEqual({ cmd: "coding_solve", args: { question: "What changed?", shotIds: [23], sessionId: "s1" } });
    expect(ipc.calls.some(call => call.cmd === "force_question")).toBe(false);
    expect(input).toHaveValue("");
  });

  it("clears a previous session's draft and ignores its late attachment event after switching calls", async () => {
    start();
    const oldInput = await screen.findByRole("textbox", { name: "Question" });
    const oldImage = { ...shot(32), source: "attachment", attachment_session: "s1" };
    await act(() => emit("copilot://coding-shots", [oldImage]));
    await userEvent.type(oldInput, "Old draft");
    await screen.findByRole("img", { name: /Problem 32/ });
    await act(() => emit("copilot://event", event({ kind: "connection", state: { state: "live", session_id: "s2", resumed: false } })));
    const input = screen.getByRole("textbox", { name: "Question" });
    expect(input).toHaveValue("");
    await act(() => emit("copilot://coding-shots", [oldImage]));
    expect(screen.queryByRole("img", { name: /Problem 32/ })).toBeNull();
    await userEvent.type(input, "New draft");
    await act(() => emit("copilot://coding-shots", [{ ...shot(33), source: "attachment", attachment_session: "s2" }]));
    await screen.findByRole("img", { name: /Problem 33/ });
    await act(() => emit("copilot://coding-shots", [oldImage]));
    await act(() => emit("copilot://coding-shots", [{ ...shot(34), source: "monitor", attachment_session: "s1" }]));
    expect(screen.queryByRole("img", { name: /Problem 34/ })).toBeNull();
    expect(screen.getByRole("img", { name: /Problem 33/ })).toBeVisible();
    expect(input).toHaveValue("New draft");
  });

  it("keeps the image and editable question while disconnected and sends them after reconnecting", async () => {
    ipc.handle("coding_shots", () => [shot(42)]);
    start();
    const input = await screen.findByRole("textbox", { name: "Question" });
    await screen.findByRole("img", { name: /Problem 42/ });
    await userEvent.type(input, "Why did retries increase?");
    const ask = screen.getByRole("button", { name: "Ask" });
    await act(() => emit("copilot://event", event({ kind: "closed", code: null, reason: "offline" })));
    expect(ask).toBeDisabled();
    await act(() => emit("copilot://event", event({ kind: "connection", state: { state: "reconnecting", attempt: 1, in_ms: 1000, close_code: null } })));
    fireEvent.submit(input.closest("form")!);
    expect(ipc.calls.some(call => call.cmd === "coding_solve")).toBe(false);
    expect(input).toHaveValue("Why did retries increase?");
    expect(screen.getByRole("img", { name: /Problem 42/ })).toBeVisible();
    await act(() => emit("copilot://event", live()));
    expect(ask).toBeEnabled();
    await userEvent.click(ask);
    expect(ipc.calls).toContainEqual({ cmd: "coding_solve", args: { question: "Why did retries increase?", shotIds: [42], sessionId: "s1" } });
  });

  it("opens Assistants on hover, bridges to its panel, and closes after leaving", async () => {
    start();
    const button = await screen.findByRole("button", {name:/Assistants/});
    button.focus();
    fireEvent.pointerEnter(button, {pointerType:"mouse"});
    const panel = await screen.findByRole("dialog", {name:"Assistants"});
    expect(button).toHaveFocus();
    fireEvent.pointerLeave(button, {pointerType:"mouse"});
    fireEvent.pointerEnter(panel, {pointerType:"mouse"});
    expect(panel).toBeVisible();
    fireEvent.pointerLeave(panel, {pointerType:"mouse"});
    await waitFor(() => expect(screen.queryByRole("dialog", {name:"Assistants"})).not.toBeInTheDocument());
  });

  it("keeps assistant display controls local and delegates quitting to native cleanup without ending the host call", async () => {
    start(true);
    await screen.findByText(/Alex.s session/);
    expect(screen.getByText("Assisting")).toBeVisible();
    expect(screen.queryByRole("button", { name: "End session" })).not.toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: "Shared screen" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Quick settings" }));
    const panel = screen.getByRole("dialog", { name: "Quick settings" });
    expect(within(panel).queryByRole("combobox", { name: "Layout" })).not.toBeInTheDocument();
    expect(within(panel).queryByText("Session options")).not.toBeInTheDocument();
    expect(within(panel).queryByRole("button", { name: "All settings…" })).not.toBeInTheDocument();
    await userEvent.click(within(panel).getByRole("button", { name: "Quit CoRuby" }));
    expect(screen.getByRole("alertdialog", { name: "Stop assisting and quit CoRuby?" })).toBeVisible();
    expect(screen.getByText("You’ll stop assisting. The other person’s session will continue.")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Stop assisting & quit" }));
    await waitFor(() => expect(ipc.calls.some(c => c.cmd === "quit_app")).toBe(true));
    const actions = ipc.calls.filter(c => ["seat_leave", "quit_app", "end_session"].includes(c.cmd)).map(c => c.cmd);
    expect(actions).toEqual(["quit_app"]);
  });

  it("keeps the active controller visible while a second guest requests control", async () => {
    const commands: unknown[] = [];
    const off = await listen("screen:cmd", e => commands.push(e.payload));
    render(<ScreenChip s={{ ...initial, running: true, sessionId: "s1" }} />);
    await act(() => emit("screen:status", { ...SCREEN_OFF, host: "on", surface: "monitor", controller: { identity: "seat:1", name: "Dana" }, asking: [{ identity: "seat:2", name: "Jordan" }] }));
    expect(await screen.findByRole("button", { name: "Dana controls · Stop" })).toBeVisible();
    expect(screen.getByText("Jordan requests control")).toBeVisible();
    // Consent is presented by the main workspace, never a second competing overlay action.
    expect(screen.queryByRole("button", { name: /Let Jordan control|Approve control/ })).not.toBeInTheDocument();
    expect(commands).not.toContainEqual(expect.objectContaining({ cmd: "control" }));
    expect(screen.getByRole("button", { name: "Sharing · Stop" })).toBeVisible();
    off();
  });

  it("clears each pending shot through the native tray API", async () => {
    render(<CodingBar shots={[shot(1), shot(2)]} />);
    await userEvent.click(screen.getByRole("button", { name: "Remove screenshot 1" }));
    await userEvent.click(screen.getByRole("button", { name: "Remove screenshot 2" }));
    expect(ipc.calls.filter(c => c.cmd === "coding_remove_shot").map(c => c.args)).toEqual([{ id: 1 }, { id: 2 }]);
  });
});
