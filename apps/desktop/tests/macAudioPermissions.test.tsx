import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { DeviceTest } from "../src/AudioCheck";
import { LiveNow } from "../src/calls";
import { MacAudioAccessHint } from "../src/MacAudioPermissions";
import { ipc } from "./ipc";

afterEach(() => vi.restoreAllMocks());

it("checks permissions passively and updates on return from macOS System Settings", async () => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  let granted = false;
  ipc.handle("get_audio_permissions", () => ({ microphone: granted ? "granted" : "not_determined", system_audio: granted ? "granted" : "unknown" }));
  render(<MacAudioAccessHint />);
  expect(await screen.findByText(/macOS will ask for microphone access/)).toBeVisible();
  expect(ipc.calls.map(call => call.cmd)).toEqual(["get_audio_permissions"]);
  fireEvent.click(screen.getByRole("button", { name: "Open Screen & System Audio Recording settings" }));
  expect(ipc.calls).toContainEqual({ cmd: "open_audio_privacy_settings", args: { kind: "system_audio" } });
  granted = true;
  fireEvent.focus(window);
  await waitFor(() => expect(screen.queryByLabelText("macOS audio access")).not.toBeInTheDocument());
});

it("avoids checking permissions for inactive screens and other platforms", () => {
  const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  const view = render(<MacAudioAccessHint active={false} />);
  platform.mockReturnValue("Win32");
  view.rerender(<MacAudioAccessHint />);
  fireEvent.focus(window);
  expect(ipc.calls.some(call => call.cmd === "get_audio_permissions")).toBe(false);
  expect(screen.queryByLabelText("macOS audio access")).not.toBeInTheDocument();
});

it("opens microphone settings for a denied resumed session", async () => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  ipc.api("GET", /^\/sessions\/live$/, () => ({ sessions: [{ id: "live", mode: "meeting", title: "Planning", connected: false }] }));
  const open = vi.fn().mockRejectedValue("macos_audio_permission:microphone Allow CoRuby to use the microphone.");
  render(<LiveNow running={false} liveId={null} onOpen={open} />);
  fireEvent.click(await screen.findByRole("button", { name: "Open here" }));
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent("Allow CoRuby to use the microphone.");
  expect(alert).not.toHaveTextContent("macos_audio_permission");
  fireEvent.click(within(alert).getByRole("button", { name: "Open Microphone settings" }));
  expect(ipc.calls).toContainEqual({ cmd: "open_audio_privacy_settings", args: { kind: "microphone" } });
});

it("gives the settings action for a denied device test without treating device errors as denied", async () => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  let denied = true;
  ipc.handle("audio_check", () => ({ mic: { ok: true, message: "", peak_db: 0, sound_ms: 0 }, call: {
    ok: false, message: denied ? "macos_audio_permission:system_audio Allow CoRuby to capture system audio." : "The output device is disconnected.", peak_db: -100, sound_ms: 0,
  } }));
  render(<DeviceTest part="call" micDevice={null} outputDevice={null} label="Test playback" stableLayout><span>Default</span></DeviceTest>);
  fireEvent.click(screen.getByRole("button", { name: "Test" }));
  expect(await screen.findByRole("button", { name: "Open Screen & System Audio Recording settings" })).toBeVisible();
  expect(document.body).not.toHaveTextContent("macos_audio_permission");
  denied = false;
  fireEvent.click(screen.getByRole("button", { name: "Test" }));
  expect(await screen.findByTitle("The output device is disconnected.")).toHaveTextContent("The output device is disconnected.");
  expect(screen.queryByRole("button", { name: "Open Screen & System Audio Recording settings" })).not.toBeInTheDocument();
});
