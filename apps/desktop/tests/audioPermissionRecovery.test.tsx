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


it("retests playback directly after a refusal and clears the repair actions on a positive result", async () => {
  let granted = false;
  ipc.handle("audio_check", () => ({ call: { ok: granted, message: granted ? "Call audio detected." : "macos_audio_permission:system_audio macOS declined call audio." } }));
  render(<DeviceTest part="call" micDevice="mic-id" outputDevice="output-id" label="Playback" stableLayout><span>Output</span></DeviceTest>);
  fireEvent.click(screen.getByRole("button", { name: "Test" }));
  expect(await screen.findByRole("button", { name: "System audio settings" })).toBeVisible();
  expect(screen.getByText("Restore call audio").closest("details")).not.toHaveAttribute("open");
  expect(screen.queryByRole("button", { name: /choose display|use microphone only/i })).not.toBeInTheDocument();
  expect(ipc.calls.filter(call => call.cmd === "audio_check")).toHaveLength(1);
  granted = true;
  fireEvent.click(screen.getByRole("button", { name: "Test" }));
  expect(await screen.findByRole("button", { name: "Session audio test: Ready" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "System audio settings" })).not.toBeInTheDocument();
  expect(ipc.calls.filter(call => call.cmd === "audio_check").map(call => call.args)).toEqual(Array(2).fill({
    part: "call", micDevice: "mic-id", outputDevice: "output-id",
  }));
});

it("keeps stream and hardware errors distinct from a Mac permission refusal", async () => {
  ipc.api("GET", /^\/sessions\/live$/, () => ({ sessions: [{ id: "existing", mode: "meeting" }] }));
  const open = vi.fn().mockRejectedValue("Could not configure audio stream (SCStreamErrorDomain -3805).");
  render(<LiveNow running={false} liveId={null} onOpen={open} />);
  fireEvent.click(await screen.findByRole("button", { name: "Open here" }));
  expect(await screen.findByText(/could not configure audio stream/i)).toBeVisible();
  expect(screen.queryByRole("button", { name: /choose display|use microphone only|system audio settings/i })).not.toBeInTheDocument();
  expect(open).toHaveBeenCalledTimes(1);
});

it("only offers microphone recovery for audio-enabled calls that are still available", async () => {
  let noCall = true;
  let listed = true;
  ipc.api("GET", /^\/sessions\/live$/, () => ({ sessions: listed ? [{
    id: "existing", mode: "interview", no_call: noCall, next_frame: { them: 1, me: 2 }, me_audio: true,
  }] : [] }));
  const open = vi.fn().mockRejectedValue("macos_audio_permission:system_audio Call audio was declined.");
  const view = (active: boolean) => <DataActivity.Provider value={active}><LiveNow running={false} liveId={null} onOpen={open} /></DataActivity.Provider>;
  const rendered = render(view(true));
  fireEvent.click(await screen.findByRole("button", { name: "Open here" }));
  expect(await screen.findByRole("button", { name: "System audio settings" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "Use microphone only" })).not.toBeInTheDocument();
  noCall = false;
  rendered.rerender(view(false));
  await act(async () => { rendered.rerender(view(true)); });
  expect(screen.queryByRole("button", { name: "Use microphone only" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Open here" }));
  expect(await screen.findByRole("button", { name: "Use microphone only" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "Choose display…" })).not.toBeInTheDocument();
  listed = false;
  rendered.rerender(view(false));
  await act(async () => { rendered.rerender(view(true)); });
  expect(screen.queryByRole("button", { name: "Use microphone only" })).not.toBeInTheDocument();
  expect(open).toHaveBeenCalledTimes(2);
});

it.each([false, true])("reopens the same call using its latest audio offsets, with microphoneOnly=%s", async microphoneOnly => {
  let frame = 2;
  let granted = false;
  ipc.api("GET", /^\/sessions\/live$/, () => ({ sessions: [{
    id: "call-id", title: "Planning", mode: "meeting", platform: "zoom", started_at: null,
    next_frame: { them: frame, me: frame + 1 }, me_audio: true, connected: false,
  }] }));
  ipc.handle("open_audio_privacy_settings", () => null);
  ipc.handle("open_session", ({ request }) => {
    if (!granted && !(request as { microphone_only?: boolean }).microphone_only) throw "macos_audio_permission:system_audio Recording declined.";
  });
  const view = (active: boolean) => <DataActivity.Provider value={active}>
    <LiveNow running={false} liveId={null} onOpen={api.openSession} />
  </DataActivity.Provider>;
  const rendered = render(view(true));
  fireEvent.click(await screen.findByRole("button", { name: "Open here" }));
  const settings = await screen.findByRole("button", { name: "System audio settings" });
  if (!microphoneOnly) {
    await act(async () => { fireEvent.click(settings); });
    granted = true;
    await act(async () => { fireEvent.focus(window); });
    expect(screen.queryByRole("button", { name: "System audio settings" })).not.toBeInTheDocument();
  }
  frame = 28;
  rendered.rerender(view(false));
  await act(async () => { rendered.rerender(view(true)); });
  expect(ipc.calls.filter(call => call.cmd === "open_session")).toHaveLength(1);
  expect(screen.queryByRole("button", { name: "Choose display…" })).not.toBeInTheDocument();
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: microphoneOnly ? "Use microphone only" : "Open here" })); });
  const calls = ipc.calls.filter(call => call.cmd === "open_session").map(call => call.args.request as Record<string, unknown>);
  expect(calls).toHaveLength(2);
  expect(calls[0]).toMatchObject({ session_id: "call-id", next_frame: [2, 3], no_call: false });
  expect(calls[0]).not.toHaveProperty("microphone_only");
  expect(calls[0]).not.toHaveProperty("choose_audio_source");
  expect(calls[1]).toEqual({ ...calls[0], next_frame: [28, 29], ...(microphoneOnly && { microphone_only: true }) });
});
