import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { DebugPanel } from "../src/Debug";
import { initial } from "../src/session";
import { BackgroundSettings } from "../src/BackgroundSettings";
import { ipc } from "./ipc";
const preferences = { launch_at_login: false, keep_running: true, suggestions_paused: false, call_suggestions: true };
function setup(state: string, extra = {}) {
  ipc.handle("background_status", () => ({ preferences, call_detection_available: true, launch_at_login_supported: true, limitation: "" }));
  ipc.handle("background_detection_status", () => ({ state, diagnostics: null, pending: null, error: null, presentation_error: null, ...extra }));
}
afterEach(() => vi.useRealTimers());
it.each([
  ["disabled", "Call suggestions are off"], ["paused", "Call suggestions are paused"],
  ["waiting_microphone", "Waiting for microphone activity"], ["no_call_controls", "No supported call controls found"],
  ["notifications_suppressed", "System notification settings or Focus"], ["active_session", "already running a session"],
  ["suggestion_pending", "suggestion is waiting"],
  ["error", "native check failed"], ["unavailable", "unavailable on this system"],
  ["watching_hushed", "Watching for Hushed call activity. Microphone activity is not required."],
])("explains %s without starting capture", async (state, message) => {
  setup(state); render(<BackgroundSettings diagnostics />);
  fireEvent.click(await screen.findByRole("button", { name: "Check detection" }));
  expect(await screen.findByRole("status")).toHaveTextContent(message);
  expect(ipc.apiCalls()).toHaveLength(0);
  expect(ipc.calls.every(c => ["background_status", "background_detection_status"].includes(c.cmd))).toBe(true);
});
it("lets Windows users pause timed event reminders even when call detection is unavailable", async () => {
  const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
  try {
    const status = { preferences, call_detection_available: false, launch_at_login_supported: true, limitation: "" };
    ipc.handle("background_status", () => status);
    ipc.handle("background_set_preferences", args => ({ ...status, preferences: args.preferences }));
    render(<BackgroundSettings />);
    const pause = await screen.findByRole("switch", { name: "Pause notifications" });
    expect(pause).toBeEnabled();
    expect(screen.getByText(/15, 10, and 5 minutes before timed events/)).toBeVisible();
    const test = screen.getByRole("button", { name: "Test notification" });
    ipc.handle("test_windows_notification", () => { throw new Error("Notifications will resume after your session ends."); });
    fireEvent.click(test);
    expect(await screen.findByText(/Notifications will resume after your session ends/)).toBeVisible();
    ipc.handle("test_windows_notification", () => undefined);
    fireEvent.click(test);
    expect(await screen.findByText("Test notification sent to Windows.")).toBeVisible();
    fireEvent.click(pause);
    await act(async () => {});
    expect(pause).toBeChecked();
    expect(test).toBeDisabled();
  } finally { platform.mockRestore(); }
});

it("uses one call suggestion setting for all supported apps", async () => {
  setup("watching");
  render(<BackgroundSettings />);
  expect(await screen.findByRole("switch", { name: "Suggest assistance for detected calls" })).toBeChecked();
  expect(screen.getByRole("switch", { name: /^Pause (?:call suggestions|notifications)$/ })).not.toBeChecked();
  expect(screen.getByText(/calls in any supported app/i)).toBeVisible();
  expect(screen.queryByText("Applications", { selector: "summary" })).not.toBeInTheDocument();
  expect(ipc.calls.map(call => call.cmd)).toEqual(["background_status"]);
});
it("shows native transport failure and allows retry", async () => {
  setup("watching"); ipc.handle("background_detection_status", () => { throw new Error("native unavailable"); });
  render(<BackgroundSettings diagnostics />); fireEvent.click(await screen.findByRole("button", { name: "Check detection" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("native unavailable");
  ipc.handle("background_detection_status", () => ({ state: "watching" }));
  fireEvent.click(screen.getByRole("button", { name: "Check detection" }));
  expect(await screen.findByRole("status")).toHaveTextContent("Watching for a supported call");
});
it("explains presentation failures and limited inspection", async () => {
  setup("suggestion_pending", { presentation_error: "window unavailable", diagnostics: { inspection_limited: true } });
  render(<BackgroundSettings diagnostics />); fireEvent.click(await screen.findByRole("button", { name: "Check detection" }));
  expect(await screen.findByRole("status")).toHaveTextContent("suggestion could not open: window unavailable");
  expect(screen.getByRole("status")).toHaveTextContent("The call controls could not all be checked");
});
it("does not schedule delayed checks after unmount while native response is pending", async () => {
  setup("checking"); let finish!: (value: unknown) => void;
  ipc.handle("background_detection_status", () => new Promise(resolve => { finish = resolve; }));
  const view = render(<BackgroundSettings diagnostics />); fireEvent.click(await screen.findByRole("button", { name: "Check detection" }));
  view.unmount(); vi.useFakeTimers();
  await act(async () => { finish({ state: "checking" }); await Promise.resolve(); });
  await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
  expect(ipc.calls.filter(c => c.cmd === "background_detection_status")).toHaveLength(1);
});
it("reads cached checking status only once more after the native poll interval", async () => {
  setup("checking"); const view = render(<BackgroundSettings diagnostics />);
  const button = await screen.findByRole("button", { name: "Check detection" }); vi.useFakeTimers();
  await act(async () => { fireEvent.click(button); });
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(ipc.calls.filter(c => c.cmd === "background_detection_status")).toHaveLength(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
  expect(ipc.calls.filter(c => c.cmd === "background_detection_status")).toHaveLength(2);
  await act(async () => { await vi.advanceTimersByTimeAsync(20000); });
  expect(ipc.calls.filter(c => c.cmd === "background_detection_status")).toHaveLength(2);
  view.unmount();
});

it.each(["disabled", "paused", "active_session"])("does not show a stale delivery error over %s", async state => {
  setup(state, { presentation_error: "old window failure" });
  render(<BackgroundSettings diagnostics />); fireEvent.click(await screen.findByRole("button", { name: "Check detection" }));
  expect(await screen.findByRole("status")).not.toHaveTextContent("old window failure");
});

it("discards a pending detection read after call suggestion policy changes", async () => {
  setup("watching_hushed");
  let finish!: (value: unknown) => void;
  ipc.handle("background_detection_status", () => new Promise(resolve => { finish = resolve; }));
  ipc.handle("background_set_preferences", args => ({ preferences: args.preferences, call_detection_available: true, launch_at_login_supported: true, limitation: "" }));
  render(<BackgroundSettings diagnostics />);
  fireEvent.click(await screen.findByRole("button", { name: "Check detection" }));
  fireEvent.click(screen.getByRole("switch", { name: "Pause call suggestions" }));
  await act(async () => { await Promise.resolve(); });
  expect(screen.getByRole("switch", { name: "Pause call suggestions" })).toBeChecked();
  await act(async () => { finish({ state: "suggestion_pending", pending: { platform: "Hushed", kind: "start" }, hushed: { state: "incoming", message: "Old incoming call", connected: 1, monitored: 1 } }); });
  expect(screen.queryByText(/Old incoming call|A suggestion is waiting/)).not.toBeInTheDocument();
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
});

it("keeps detection and Hushed setup in the Debug panel", async () => {
  setup("watching");
  const normal = render(<BackgroundSettings />);
  await screen.findByRole("switch", { name: "Suggest assistance for detected calls" });
  expect(screen.queryByRole("button", { name: "Check detection" })).not.toBeInTheDocument();
  expect(screen.queryByText("Hushed in LDPlayer")).not.toBeInTheDocument();
  normal.unmount();
  render(<DebugPanel session={initial} />);
  fireEvent.click(await screen.findByRole("button", { name: "Check detection" }));
  expect(await screen.findByText("Watching for a supported call.")).toBeVisible();
  expect(screen.getByText("Hushed in LDPlayer")).toBeVisible();
});
