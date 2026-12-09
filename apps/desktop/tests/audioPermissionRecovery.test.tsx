import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DeviceTest } from "../src/AudioCheck";
import { LiveNow } from "../src/calls";
import { api } from "../src/api";
import { DataActivity } from "../src/usePolling";
import { ipc } from "./ipc";

beforeEach(() => { vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel"); });
afterEach(() => vi.restoreAllMocks());

it("shows a real refusal even with a positive preflight and waits for manual retry after focus", async () => {
  ipc.api("GET", /^\/sessions\/live$/, () => ({ sessions: [{ id: "live", mode: "meeting", title: "Planning", connected: false }] }));
  let microphone = "granted";
  ipc.handle("get_audio_permissions", () => ({ microphone, system_audio: "unknown" }));
  const open = vi.fn().mockRejectedValue("macos_audio_permission:microphone Allow microphone access.");
  render(<LiveNow running={false} liveId={null} onOpen={open} />);

  fireEvent.click(await screen.findByRole("button", { name: "Open here" }));
  expect(await screen.findByRole("alert")).toBeVisible();
  expect(ipc.calls.some(call => call.cmd === "get_audio_permissions")).toBe(false);

  microphone = "denied";
  await act(async () => { fireEvent.focus(window); });
  expect(screen.getByRole("alert")).toBeVisible();
  microphone = "granted";
  await act(async () => { fireEvent.focus(window); });
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(open).toHaveBeenCalledTimes(1);

  fireEvent.click(screen.getByRole("button", { name: "Open here" }));
  expect(await screen.findByRole("alert")).toBeVisible();
  expect(open).toHaveBeenCalledTimes(2);
});

it.each(["unknown", "granted"])("keeps an actual audio refusal despite a %s screen preflight until the user visits settings", async systemAudio => {
  ipc.handle("get_audio_permissions", () => ({ microphone: "granted", system_audio: systemAudio }));
  const capture = vi.fn(() => { throw "macos_audio_permission:system_audio Allow system audio."; });
  ipc.handle("audio_check", capture);
  ipc.handle("open_audio_privacy_settings", () => { throw "could not open settings"; });
  render(<DeviceTest part="call" micDevice={null} outputDevice={null} label="Playback" stableLayout><span>Default</span></DeviceTest>);
  fireEvent.click(screen.getByRole("button", { name: "Test" }));
  const shortcut = await screen.findByRole("button", { name: "System audio settings" });
  expect(screen.queryByRole("button", { name: "Choose display…" })).not.toBeInTheDocument();

  await act(async () => { fireEvent.focus(window); });
  expect(shortcut).toBeVisible();
  await act(async () => { fireEvent.click(shortcut); });
  expect(screen.getByRole("alert")).toBeVisible();
  await act(async () => { fireEvent.focus(window); });
  expect(shortcut).toBeVisible();

  ipc.handle("open_audio_privacy_settings", () => null);
  await act(async () => { fireEvent.click(shortcut); });
  await act(async () => { fireEvent.focus(window); });
  expect(screen.queryByRole("button", { name: "System audio settings" })).not.toBeInTheDocument();
  expect(screen.queryByText("Ready")).not.toBeInTheDocument();
  expect(capture).toHaveBeenCalledTimes(1);

  fireEvent.click(screen.getByRole("button", { name: "Test" }));
  expect(await screen.findByRole("button", { name: "System audio settings" })).toBeVisible();
  expect(capture).toHaveBeenCalledTimes(2);
});


it("opens the display picker only for the failed playback test and cancels without repeating capture", async () => {
  const failure = "macos_audio_permission:system_audio macos_audio_picker:system_audio Audio recording was declined.";
  const cancelled = "macos_audio_picker:cancelled Audio source selection canceled.";
  ipc.handle("audio_check", ({ chooseAudioSource }) => ({ call: { ok: false, message: chooseAudioSource ? cancelled : failure } }));
  render(<DeviceTest part="call" micDevice="mic-id" outputDevice="output-id" label="Playback" stableLayout><span>Output</span></DeviceTest>);
  fireEvent.click(screen.getByRole("button", { name: "Test" }));
  const choose = await screen.findByRole("button", { name: "Choose display…" });
  expect(document.body).not.toHaveTextContent("macos_audio_");
  await act(async () => { fireEvent.click(choose); });
  expect(ipc.calls.filter(call => call.cmd === "audio_check").map(call => call.args)).toEqual([
    { part: "call", micDevice: "mic-id", outputDevice: "output-id" },
    { part: "call", micDevice: "mic-id", outputDevice: "output-id", chooseAudioSource: true },
  ]);
  expect(screen.queryByRole("button", { name: "Choose display…" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Session audio test: Check device" })).not.toBeInTheDocument();
});

it("adopts the same live session with its latest audio offsets when a display is chosen", async () => {
  let frame = 2;
  ipc.api("GET", /^\/sessions\/live$/, () => ({ sessions: [{
    id: "call-id", title: "Planning", mode: "meeting", platform: "zoom", started_at: null,
    next_frame: { them: frame, me: frame + 1 }, me_audio: true, connected: false,
  }] }));
  ipc.handle("open_session", ({ request }) => {
    if (!(request as { choose_audio_source?: boolean }).choose_audio_source) throw "macos_audio_permission:system_audio macos_audio_picker:system_audio Recording declined.";
  });
  const view = (active: boolean) => <DataActivity.Provider value={active}>
    <LiveNow running={false} liveId={null} onOpen={api.openSession} />
  </DataActivity.Provider>;
  const rendered = render(view(true));
  fireEvent.click(await screen.findByRole("button", { name: "Open here" }));
  await screen.findByRole("button", { name: "Choose display…" });
  frame = 28;
  rendered.rerender(view(false));
  await act(async () => { rendered.rerender(view(true)); });
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Choose display…" })); });
  const calls = ipc.calls.filter(call => call.cmd === "open_session").map(call => call.args.request);
  expect(calls).toHaveLength(2);
  expect(calls[0]).toMatchObject({ session_id: "call-id", next_frame: [2, 3] });
  expect(calls[0]).not.toHaveProperty("choose_audio_source");
  expect(calls[1]).toMatchObject({ session_id: "call-id", next_frame: [28, 29], choose_audio_source: true });
});
