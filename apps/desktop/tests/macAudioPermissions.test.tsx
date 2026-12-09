import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import { DeviceTest } from "../src/AudioCheck";
import { LiveNow } from "../src/calls";
import { AudioFailureBanner, MacAudioAccessHint } from "../src/MacAudioPermissions";
import { ipc } from "./ipc";

afterEach(() => vi.restoreAllMocks());

it.each(["not_determined", "unknown", "granted"])(
  "keeps a %s microphone and unknown system-audio preflight quiet across launches",
  async microphone => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    ipc.handle("get_audio_permissions", () => ({ microphone, system_audio: "unknown" }));
    for (let launch = 0; launch < 2; launch++) {
      const view = render(<MacAudioAccessHint />);
      await act(async () => {});
      expect(view.container).toBeEmptyDOMElement();
      view.unmount();
    }
    expect(ipc.calls.map(call => call.cmd)).toEqual(["get_audio_permissions", "get_audio_permissions"]);
  },
);

it("opens the microphone settings only on request and clears confirmed denial after a grant", async () => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  let microphone = "denied";
  ipc.handle("get_audio_permissions", () => ({ microphone, system_audio: "unknown" }));
  const view = render(<MacAudioAccessHint />);
  expect(await screen.findByText("Microphone access needed")).toBeVisible();
  expect(ipc.calls.map(call => call.cmd)).toEqual(["get_audio_permissions"]);
  expect(screen.queryByRole("button", { name: "System audio settings" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Microphone settings" }));
  expect(ipc.calls).toContainEqual({ cmd: "open_audio_privacy_settings", args: { kind: "microphone" } });
  microphone = "granted";
  fireEvent.focus(window);
  await waitFor(() => expect(view.container).toBeEmptyDOMElement());
});

it("explains a restricted microphone without offering an unavailable settings action", async () => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  ipc.handle("get_audio_permissions", () => ({ microphone: "restricted", system_audio: "unknown" }));
  render(<MacAudioAccessHint />);
  expect(await screen.findByText("Microphone restricted")).toBeVisible();
  expect(screen.getByText(/administrator/i)).toBeVisible();
  expect(screen.queryByRole("button")).not.toBeInTheDocument();
  expect(ipc.calls.map(call => call.cmd)).toEqual(["get_audio_permissions"]);
});

it("avoids checking permissions for inactive screens and other platforms", () => {
  const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  const view = render(<MacAudioAccessHint active={false} />);
  platform.mockReturnValue("Win32");
  view.rerender(<MacAudioAccessHint />);
  fireEvent.focus(window);
  expect(ipc.calls.some(call => call.cmd === "get_audio_permissions")).toBe(false);
  expect(view.container).toBeEmptyDOMElement();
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
  fireEvent.click(within(alert).getByRole("button", { name: "Microphone settings" }));
  expect(ipc.calls).toContainEqual({ cmd: "open_audio_privacy_settings", args: { kind: "microphone" } });
});

it.each([
  ["/Applications/CoRuby Work.app", false, false],
  ["/Volumes/Work Apps/CoRuby Work.app", false, false],
  ["/Volumes/CoRuby Install/Copilot Desktop.app", true, true],
  ["/private/var/folders/zz/tmp/T/AppTranslocation/12121212-abab-3434-cdcd-565656565656/d/Copilot Desktop.app", false, true],
] as const)("reveals the repair for the running copy only after opening help: %s", async (path, readOnly, mustInstall) => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  ipc.handle("get_audio_permissions", () => ({ microphone: "granted", system_audio: "granted", app_path: path, app_read_only: readOnly }));
  render(<AudioFailureBanner message="macos_audio_permission:system_audio macOS blocked call audio." onPermissionCleared={() => {}} />);
  const summary = screen.getByText("Restore call audio");
  expect(summary.closest("details")).not.toHaveAttribute("open");
  expect(ipc.calls.some(call => call.cmd === "get_audio_permissions")).toBe(false);
  await userEvent.click(summary);
  if (mustInstall) expect(await screen.findByText(/copy the app to applications/i)).toBeVisible();
  else expect(await screen.findByText(path)).toBeVisible();
  expect(ipc.calls.filter(call => call.cmd === "get_audio_permissions")).toHaveLength(1);
  expect(ipc.calls.some(call => call.cmd === "open_audio_privacy_settings" || call.cmd === "start_session" || call.cmd === "audio_check")).toBe(false);
});

it("gives the settings action for a denied device test without treating device errors as denied", async () => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  let denied = true;
  ipc.handle("audio_check", () => ({ mic: { ok: true, message: "", peak_db: 0, sound_ms: 0 }, call: {
    ok: false, message: denied ? "macos_audio_permission:system_audio Allow CoRuby to capture system audio." : "The output device is disconnected.", peak_db: -100, sound_ms: 0,
  } }));
  render(<DeviceTest part="call" micDevice={null} outputDevice={null} label="Test playback" stableLayout><span>Default</span></DeviceTest>);
  fireEvent.click(screen.getByRole("button", { name: "Test" }));
  expect(await screen.findByRole("button", { name: "System audio settings" })).toBeVisible();
  expect(document.body).not.toHaveTextContent("macos_audio_permission");
  denied = false;
  fireEvent.click(screen.getByRole("button", { name: "Test" }));
  expect(await screen.findByTitle("The output device is disconnected.")).toHaveTextContent("The output device is disconnected.");
  expect(screen.queryByRole("button", { name: "System audio settings" })).not.toBeInTheDocument();
});
