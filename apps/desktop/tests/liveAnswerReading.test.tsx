import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { emit } from "@tauri-apps/api/event";
import { mockWindows } from "@tauri-apps/api/mocks";
import { describe, expect, it } from "vitest";
import Overlay from "../src/Overlay";
import type { LiveAudioStatus, NarrationVoice, Numbered, ReadingHotkey, UiEvent } from "../src/api";
import { SETTINGS } from "./fixtures";
import { ipc } from "./ipc";

const ready: LiveAudioStatus = { isolated: true, output_id: "earbuds", reason: null };
const localVoices: NarrationVoice[] = [{ id: "a", name: "Ava", language: "en-US" }];
const cloudVoices: NarrationVoice[] = [{ id: "azure:b", name: "Bea", language: "en-GB", gender: "Female", source: "cloud" }];
const cloudNotice = "Cloud voices send answer text to the voice provider.";

function call(initialStatus = ready, compact = false, installed = localVoices) {
  let n = 0;
  let status = initialStatus;
  const numbered = (event: UiEvent): Numbered => ({ n: n++, event });
  const server = (message: Record<string, unknown>) => numbered({ kind: "server", message: { seq: n, ...message } as never });
  const connection = (resumed: boolean) => numbered({ kind: "connection", state: { state: "live", session_id: "call", resumed } });
  const question = (id: string, speculative = false) => server({ type: "question.detected", question_id: id, text: `Question ${id}?`,
    question_type: "other", confidence: 1, speculative });
  const chunk = (id: string, text: string, sequence: number, pass = "fast") =>
    server({ type: "answer.delta", question_id: id, pass, text, sequence });
  const done = (id: string, delta_count: number, pass = "fast") =>
    server({ type: "answer.done", question_id: id, pass, delta_count, memory_refs: [] });
  const snapshot = [connection(false), question("previous"), chunk("previous", "An earlier answer.", 0), done("previous", 1)];
  ipc.handle("snapshot", () => [snapshot, true, snapshot.length]);
  ipc.handle("overlay_prefs", () => ({ opacity: 1, compact, click_through: false, on_top: true, hotkeys: {
    read_speed_down: SETTINGS.read_speed_down_hotkey, read_speed_up: SETTINGS.read_speed_up_hotkey,
    read_replay: SETTINGS.read_replay_hotkey, read_stop_continue: SETTINGS.read_stop_continue_hotkey,
  } }));
  ipc.handle("get_settings", () => ({ settings: SETTINGS }));
  ipc.handle("live_audio_status", () => status);
  ipc.handle("live_narration_voices", () => installed);
  ipc.api("GET", /^\/narration\/voices$/, () => ({ voices: cloudVoices }));
  const pending: Array<() => void> = [];
  ipc.handle("speak_live_answer", () => new Promise<void>(resolve => pending.push(resolve)));
  mockWindows("overlay");
  render(<Overlay />);
  const commands = (cmd: string) => ipc.calls.filter(call => call.cmd === cmd).map(call => call.args);
  return { question, chunk, done, connection, server, numbered,
    send: (...events: Numbered[]) => act(async () => { for (const event of events) await emit("copilot://event", event); }),
    changeRoute: (next: LiveAudioStatus) => act(async () => { status = next; await emit("copilot://live-audio-changed"); }),
    finish: (index: number) => act(async () => pending[index]()),
    hotkey: (action: ReadingHotkey) => act(async () => { await emit("copilot://reading-hotkey", action); }),
    speak: () => commands("speak_live_answer"), stop: () => commands("stop_live_answer"), control: () => commands("control_live_answer"),
    registeredKeys: () => commands("set_reading_hotkeys"),
  };
}

const confirm = () => userEvent.click(screen.getByRole("button", { name: "Start reading" }));
async function openReading() {
  await userEvent.click(await screen.findByRole("button", { name: "Reading aloud" }));
  return within(await screen.findByRole("dialog", { name: "Reading aloud" }));
}
async function enable() {
  const panel = await openReading();
  const toggle = panel.getByRole("switch", { name: "Read answers aloud" });
  await waitFor(() => expect(toggle).toBeEnabled());
  expect(toggle).not.toBeChecked();
  await userEvent.click(toggle);
  await confirm();
  await waitFor(() => expect(toggle).toBeChecked());
  return panel;
}

describe("the live host's read-aloud controls", () => {
  it("reads one completed primary while streaming, interruption, reconnect and detailed answers continue", async () => {
    const c = call();
    const panel = await enable();
    expect(c.speak()).toEqual([]);
    expect(c.registeredKeys()).toEqual([{ sessionId: "call", enabled: true, revision: expect.any(Number) }]);
    await userEvent.click(panel.getByRole("button", { name: "Narration voice" }));
    await userEvent.type(screen.getByRole("combobox", { name: "Search voices or accents" }), "British");
    expect(screen.getByRole("option", { name: "Bea · Female · Cloud" })).toBeVisible();
    await userEvent.keyboard("{Enter}");
    const selectedVoice = panel.getByRole("button", { name: "Narration voice" });
    expect(selectedVoice).toHaveAccessibleDescription(expect.stringContaining(cloudNotice));
    expect(selectedVoice).toHaveTextContent(/^Bea Cloud$/);
    for (const paragraph of panel.queryAllByRole("paragraph")) expect(paragraph).not.toHaveTextContent(cloudNotice);
    fireEvent.change(panel.getByRole("slider", { name: /Reading speed/ }), { target: { value: "1.2" } });
    await userEvent.keyboard("{Escape}");
    await c.send(c.question("one", true), c.chunk("one", " survives. [n:abc]", 1), c.done("one", 2));
    await c.send(c.chunk("one", "The replica", 0));
    expect(c.speak()).toEqual([]);
    await c.send(c.question("one"));
    expect(c.speak()).toEqual([{ sessionId: "call", text: "The replica survives.", voiceId: "azure:b", rate: 1.2,
      requestId: expect.any(String), outputId: "earbuds" }]);
    await c.send(c.server({ type: "transcript.final", channel: "them", seg_id: "interrupt", text: "Where is the backup?", start_ms: 400, end_ms: 800 }),
      c.connection(true), c.chunk("one", "The replica", 0), c.done("one", 2), c.chunk("one", "More detail", 0, "deep"), c.done("one", 1, "deep"));
    expect(within(screen.getByRole("region", { name: "Transcript" })).getAllByText("Where is the backup?")).toHaveLength(1);
    expect(c.speak()).toHaveLength(1);
    expect(c.stop()).toEqual([]);
    expect(ipc.calls.some(call => ["force_question", "respond", "expand_answer", "set_audio_preference"].includes(call.cmd))).toBe(false);
    const reopened = await openReading();
    await userEvent.click(reopened.getByRole("button", { name: "Stop" }));
    const requestId = c.speak()[0].requestId;
    expect(c.control()).toEqual([{ sessionId: "call", requestId, paused: true, rate: 1.2, revision: 1 }]);
    await userEvent.click(reopened.getByRole("button", { name: "Continue" }));
    expect(c.control()[1]).toEqual({ sessionId: "call", requestId, paused: false, rate: 1.2, revision: 2 });
    await userEvent.click(reopened.getByRole("button", { name: "Replay" }));
    expect(c.speak()).toHaveLength(2);
    expect(c.stop()).toEqual([{ sessionId: "call", requestId }]);
    await c.finish(0);
    await userEvent.click(reopened.getByRole("switch", { name: "Read answers aloud" }));
    expect(c.stop()).toHaveLength(2);
    await c.send(c.question("off"), c.chunk("off", "Off.", 0), c.done("off", 1));
    await userEvent.click(reopened.getByRole("switch", { name: "Read answers aloud" }));
    await confirm();
    expect(c.speak()).toHaveLength(2);
  });

  it("queues completions, removes cancelled answers and hard-stops native playback on call end", async () => {
    const c = call();
    await enable();
    for (const id of ["first", "cancelled", "third"]) await c.send(c.question(id), c.chunk(id, id, 0), c.done(id, 1));
    await c.send(c.server({ type: "question.cancelled", question_id: "cancelled" }));
    expect(c.speak().map(item => item.text)).toEqual(["first"]);
    await c.finish(0);
    expect(c.speak().map(item => item.text)).toEqual(["first", "third"]);
    await c.send(c.numbered({ kind: "connection", state: { state: "stopped", reason: "ended" } }));
    expect(c.stop()).toEqual([{ sessionId: "call", requestId: c.speak()[1].requestId }]);
    expect(screen.queryByRole("button", { name: "Reading aloud" })).toBeNull();
  });

  it("orders rapid replays and pauses, and applies all four shortcuts while the panel is closed", async () => {
    const c = call();
    await enable();
    await userEvent.keyboard("{Escape}");
    const acknowledgements: Array<() => void> = [];
    ipc.handle("stop_live_answer", () => new Promise<void>(resolve => acknowledgements.push(resolve)));
    await c.send(c.question("one"), c.chunk("one", "One answer.", 0), c.done("one", 1));
    const first = c.speak()[0].requestId;
    for (const action of ["read_stop_continue", "read_speed_up", "read_speed_down", "read_stop_continue"] as const) await c.hotkey(action);
    expect(c.control().map(control => [control.requestId, control.paused, control.rate])).toEqual([
      [first, true, 1], [first, true, 1.1], [first, true, 1], [first, false, 1],
    ]);
    await c.hotkey("read_replay");
    await c.hotkey("read_replay");
    await c.hotkey("read_stop_continue");
    expect(c.stop()).toEqual([{ sessionId: "call", requestId: first }]);
    await act(async () => acknowledgements[0]());
    expect(c.speak()).toHaveLength(1);
    await c.hotkey("read_stop_continue");
    expect(c.speak()).toHaveLength(2);
    await c.finish(0);
    await c.hotkey("read_replay");
    const panel = await openReading();
    await userEvent.click(panel.getByRole("switch", { name: "Read answers aloud" }));
    await act(async () => acknowledgements[1]());
    expect(c.speak()).toHaveLength(2);
    expect(c.stop()).toHaveLength(2);
  });

  it("shows playback actions only while enabled and reveals configured shortcuts on focus and hover", async () => {
    const c = call();
    const user = userEvent.setup();
    const panel = await openReading();
    const panelElement = screen.getByRole("dialog", { name: "Reading aloud" });
    const toggle = panel.getByRole("switch", { name: "Read answers aloud" });
    expect(panel.queryByRole("group", { name: "Answer playback" })).not.toBeInTheDocument();
    expect(panel.queryByRole("button", { name: /^(Stop|Continue|Replay)$/ })).not.toBeInTheDocument();
    const hotkeys = { read_speed_down: "Alt+F6", read_speed_up: "Alt+F7", read_replay: "Alt+F8", read_stop_continue: "Alt+F9" };
    await act(() => emit("copilot://overlay", { opacity: 1, compact: false, click_through: false, on_top: true, hotkeys }));
    await waitFor(() => expect(toggle).toBeEnabled());
    await user.click(toggle);
    await confirm();
    const actions = within(await panel.findByRole("group", { name: "Answer playback" }));
    expect(actions.getAllByRole("button")).toHaveLength(2);
    expect(actions.getByRole("button", { name: "Stop" })).toBeDisabled();
    await c.send(c.question("one"), c.chunk("one", "An answer.", 0), c.done("one", 1));
    for (const shortcut of Object.values(hotkeys)) expect(panelElement).not.toHaveTextContent(shortcut);

    const speed = panel.getByRole("slider", { name: /Reading speed/ });
    await user.tab();
    expect(speed).toHaveFocus();
    expect(await screen.findByRole("tooltip", { name: /Alt\+F6/ })).toHaveTextContent("Alt+F7");
    await user.tab();
    const stop = actions.getByRole("button", { name: "Stop" });
    await user.hover(stop);
    expect(await screen.findByRole("tooltip", { name: /Alt\+F9/ })).toBeVisible();
    await user.click(stop);
    expect(actions.getByRole("button", { name: "Continue" })).toHaveAccessibleDescription(/Alt\+F9/);
    await user.hover(actions.getByRole("button", { name: "Replay" }));
    expect(await screen.findByRole("tooltip", { name: /Alt\+F8/ })).toBeVisible();

    await user.click(toggle);
    expect(panel.queryByRole("group", { name: "Answer playback" })).not.toBeInTheDocument();
  });

  it.each([false, true])("requires earbuds confirmation, restores focus and invalidates it on route loss (compact %s)", async compact => {
    const c = call(ready, compact);
    const panel = await openReading();
    const toggle = panel.getByRole("switch", { name: "Read answers aloud" });
    await waitFor(() => expect(toggle).toBeEnabled());
    for (const cancel of ["escape", "button"]) {
      await userEvent.click(toggle);
      const dialog = await screen.findByRole("alertdialog", { name: "Keep answers private" });
      expect(dialog).toHaveAccessibleDescription(/Wear earbuds.*Keep answers out of your mic\./);
      expect(dialog).toHaveAccessibleDescription(/Sharing your screen\?.*Turn off “Share sound”\./);
      const cancelButton = within(dialog).getByRole("button", { name: "Cancel" });
      await waitFor(() => expect(cancelButton).toHaveFocus());
      expect(toggle).not.toBeChecked();
      expect(c.registeredKeys()).toEqual([]);
      if (cancel === "escape") await userEvent.keyboard("{Escape}");
      else await userEvent.click(cancelButton);
      await waitFor(() => expect(toggle).toHaveFocus());
    }
    await userEvent.click(toggle);
    await c.changeRoute({ ...ready, output_id: "other" });
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(toggle).not.toBeChecked();
    await userEvent.click(toggle);
    await confirm();
    await c.send(c.question("one"), c.chunk("one", "An answer", 0), c.done("one", 1));
    await c.changeRoute({ ...ready, isolated: false, output_id: null, reason: "Selected earbuds disconnected." });
    expect(c.stop()).toHaveLength(1);
    expect(toggle).toBeEnabled();
    expect(toggle).toBeChecked();
    expect(panel.getByText("Selected earbuds disconnected.")).toBeVisible();
    expect(c.registeredKeys().map(change => change.enabled)).toEqual([true, false]);
    expect(Number(c.registeredKeys()[1].revision)).toBeGreaterThan(Number(c.registeredKeys()[0].revision));
    await c.changeRoute(ready);
    expect(toggle).toBeChecked();
    await c.send(c.question("two"), c.chunk("two", "After reconnection", 0), c.done("two", 1));
    expect(c.speak()).toHaveLength(1);
    await c.changeRoute({ ...ready, output_id: "other" });
    expect(c.speak().map(read => read.text)).toEqual(["An answer", "After reconnection"]);
  });

  it("arms during ordinary capture, then reads waiting primaries exactly once on the confirmed output", async () => {
    const pending = { ...ready, isolated: false, reason: "Another playback app is changing routes." };
    const c = call(pending);
    const panel = await enable();
    const toggle = panel.getByRole("switch", { name: "Read answers aloud" });
    expect(panel.getByText(/Waiting for private playback/)).toBeVisible();
    expect(c.registeredKeys()).toHaveLength(0);
    expect(panel.getAllByRole("switch")).toHaveLength(1);
    await c.send(c.server({ type: "transcript.final", channel: "them", seg_id: "normal", text: "How is recovery tested?", start_ms: 20, end_ms: 850 }));
    expect(within(screen.getByRole("region", { name: "Transcript" })).getByText("How is recovery tested?")).toBeVisible();
    await c.send(c.question("one"), c.chunk("one", "Primary one.", 0), c.done("one", 1), c.done("one", 1, "deep"));
    expect(c.speak()).toEqual([]);
    await c.changeRoute(ready);
    expect(c.speak().map(item => item.text)).toEqual(["Primary one."]);
    await c.send(c.question("two"), c.chunk("two", "Primary two.", 0), c.done("two", 1));
    await c.changeRoute(pending);
    expect(toggle).toBeChecked();
    expect(c.stop()).toEqual([{ sessionId: "call", requestId: c.speak()[0].requestId }]);
    await c.send(c.connection(true), c.done("one", 1), c.done("two", 1, "deep"));
    await c.changeRoute(ready);
    expect(c.speak().map(item => item.text)).toEqual(["Primary one.", "Primary two."]);
    await c.finish(0);
    await c.changeRoute(pending);
    await c.send(c.question("three"), c.chunk("three", "Pending.", 0), c.done("three", 1));
    await userEvent.click(toggle);
    await c.changeRoute(ready);
    expect(toggle).not.toBeChecked();
    expect(c.speak()).toHaveLength(2);
  });

  it("pins the confirmed device while the first capture status has no endpoint", async () => {
    const c = call({ isolated: false, output_id: null, reason: "Waiting for the call's output." });
    ipc.handle("voice_devices", () => [{ id: "earbuds", call: true, private: true }]);
    const panel = await enable();
    expect(panel.getByText("Waiting for the call's output.")).toBeVisible();
    await c.send(c.question("one"), c.chunk("one", "Pending.", 0), c.done("one", 1));
    expect(c.speak()).toHaveLength(0);
    await c.changeRoute(ready);
    expect(c.speak().map(item => item.outputId)).toEqual(["earbuds"]);
  });

  it.each(["before", "after"])("never sends an unbound confirmation to a speaker appearing %s the click", async when => {
    const c = call({ isolated: false, output_id: null, reason: "Waiting for the call's output." });
    let device = { id: "speakers", call: true, private: false };
    ipc.handle("voice_devices", () => [device]);
    const panel = await openReading();
    const toggle = panel.getByRole("switch", { name: "Read answers aloud" });
    await userEvent.click(toggle);
    const speakers = { ...ready, output_id: "speakers" };
    if (when === "before") await c.changeRoute(speakers);
    await confirm();
    if (when === "after") await c.changeRoute(speakers);
    expect(toggle).toBeChecked();
    await c.send(c.question("one"), c.chunk("one", "Private answer.", 0), c.done("one", 1));
    expect(c.speak()).toHaveLength(0);
    expect(panel.getByText(/Reconnect them to resume reading/)).toBeVisible();
    device = { id: "earbuds", call: true, private: true };
    await c.changeRoute(ready);
    await waitFor(() => expect(c.speak().map(item => item.outputId)).toEqual(["earbuds"]));
  });

  it("recovers when the overlay opens before native call binding, without a second click or a route event", async () => {
    const c = call();
    let bound = false;
    ipc.handle("live_audio_status", () => { if (!bound) throw new Error("Start a call first."); return ready; });
    ipc.handle("voice_devices", () => [{ id: "earbuds", call: true, private: true }]);
    await enable();
    await c.send(c.question("one"), c.chunk("one", "After binding.", 0), c.done("one", 1));
    expect(c.speak()).toHaveLength(0);
    bound = true;
    await waitFor(() => expect(c.speak().map(item => item.text)).toEqual(["After binding."]), { timeout: 2500 });
  });

  it("requires an explicit cloud choice when no installed voice is available", async () => {
    const c = call(ready, false, []);
    const panel = await enable();
    await c.send(c.question("one"), c.chunk("one", "Selected cloud voice.", 0), c.done("one", 1));
    expect(c.speak()).toHaveLength(0);
    const voices = panel.getByRole("button", { name: "Narration voice" });
    await waitFor(() => expect(voices).toBeEnabled());
    await userEvent.click(voices);
    const picker = screen.getByRole("dialog", { name: "Narration voice" });
    expect(within(picker).getByText(cloudNotice)).toBeVisible();
    await userEvent.type(screen.getByRole("combobox", { name: "Search voices or accents" }), "United Kingdom");
    await userEvent.keyboard("{Enter}");
    expect(voices).toHaveFocus();
    expect(c.speak()[0].voiceId).toBe("azure:b");
  });

  it("shows friendly device and provider names in search and the trigger while keeping distinct voice IDs and variants", async () => {
    const c = call(ready, false, [
      { id: "ms-david", name: "Microsoft David - English (United States)", language: "en-US", gender: "Male" },
      { id: "ms-zira", name: "Microsoft Zira Desktop", language: "en-US", gender: "Female" },
      { id: "mark", name: "Microsoft Mark", language: "en-US" },
      { id: "mark-desktop", name: "Microsoft Mark Desktop", language: "en-US" },
    ]);
    ipc.api("GET", /^\/narration\/voices$/, () => ({ voices: [
      { id: "azure:aria", name: "Microsoft Aria - Gentle", language: "en-US", gender: "Female", source: "cloud" },
    ] }));
    const panel = await openReading();
    const picker = panel.getByRole("button", { name: "Narration voice" });
    await waitFor(() => expect(picker).toHaveTextContent(/^David$/));
    await userEvent.click(picker);
    const voices = screen.getByRole("listbox", { name: "Narration voice" });
    expect(voices).not.toHaveTextContent("Microsoft");
    expect(within(voices).getByRole("option", { name: "Automatic device voice · David" })).toBeVisible();
    expect(within(voices).getByRole("option", { name: "Aria - Gentle · Female · Cloud" })).toBeVisible();
    expect(within(voices).getByRole("option", { name: "Mark · On device" })).toBeVisible();
    expect(within(voices).getByRole("option", { name: "Mark Desktop · On device" })).toBeVisible();
    await userEvent.type(screen.getByRole("combobox", { name: "Search voices or accents" }), "Zira");
    await userEvent.click(screen.getByRole("option", { name: "Zira · Female · On device" }));
    expect(picker).toHaveTextContent(/^Zira$/);
    expect(picker).toHaveAccessibleDescription("Zira");
    await userEvent.click(panel.getByRole("switch", { name: "Read answers aloud" }));
    await confirm();
    await c.send(c.question("one"), c.chunk("one", "Selected Zira.", 0), c.done("one", 1));
    expect(c.speak()[0].voiceId).toBe("ms-zira");
  });
});
