import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import { RecordingControl } from "../src/RecordingControl";
import { startLocalRecording, stopLocalRecording } from "../src/localRecording";
import { ipc } from "./ipc";

vi.mock("../src/localRecording", () => ({ startLocalRecording: vi.fn(), stopLocalRecording: vi.fn() }));

const display = { id: 20, kind: "monitor", title: "External display", monitor_id: "screen-2" } as const;
const appWindow = { id: 9, kind: "window", title: "Project notes" } as const;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(startLocalRecording).mockResolvedValue();
  vi.mocked(stopLocalRecording).mockResolvedValue(null);
  ipc.handle("native_screen_sources", () => [display, appWindow]);
  ipc.handle("native_screen_thumbnail", () => new ArrayBuffer(0));
});

const options = () => screen.getByRole("region", { name: "Recording options" });

const arrow = () => screen.getByRole("button", { name: "Recording options" });
const camera = () => screen.getByRole("button", { name: "Record session" });

async function openRecording() {
  await userEvent.click(arrow());
  const menu = await screen.findByRole("region", { name: "Recording options" });
  expect(screen.queryByRole("dialog")).toBeNull();
  return within(menu);
}

it("defaults to the overlay monitor, records screen and audio, and stops from the elapsed-time control", async () => {
  const view = render(<RecordingControl sessionId="session-a" />);
  expect(arrow()).toHaveAttribute("aria-expanded", "false");
  await userEvent.click(camera());
  expect(screen.queryByRole("region", { name: "Recording options" })).toBeNull();
  expect(ipc.calls.some(call => call.cmd === "native_screen_sources")).toBe(false);
  expect(startLocalRecording).toHaveBeenCalledWith("session-a", null, expect.any(Function));
  const stop = await screen.findByRole("button", { name: "Stop recording" });
  expect(stop).toHaveTextContent("0:00");
  view.rerender(<RecordingControl sessionId="session-a" />);
  expect(stopLocalRecording).not.toHaveBeenCalled();
  await userEvent.click(stop);
  expect(stopLocalRecording).toHaveBeenCalledOnce();
  expect(await screen.findByRole("button", { name: "Record session" })).toBeEnabled();
});

it.each(["display", "window"])("the camera remembers the selected %s after the menu closes", async kind => {
  render(<RecordingControl sessionId="session-b" />);
  const menu = await openRecording();
  expect(menu.getByRole("radio", { name: "Monitor with overlay" })).toBeChecked();
  expect(menu.queryByRole("radio", { name: /audio only/i })).toBeNull();
  const target = kind === "window" ? appWindow : display;
  if (kind === "window") {
    await userEvent.click(menu.getByRole("button", { name: /Choose a window/i }));
    expect(screen.queryByRole("dialog")).toBeNull();
    await userEvent.click(menu.getByRole("button", { name: "Back to recording options" }));
    expect(menu.queryByRole("radio", { name: appWindow.title })).toBeNull();
    await userEvent.click(menu.getByRole("button", { name: /Choose a window/i }));
  }
  await userEvent.click(await menu.findByRole("radio", { name: new RegExp(target.title, "i") }));
  expect(startLocalRecording).not.toHaveBeenCalled();
  await userEvent.keyboard("{Escape}");
  expect(arrow()).toHaveFocus();
  expect(camera()).toHaveAttribute("title", expect.stringContaining(target.title));
  await userEvent.click(camera());
  expect(startLocalRecording).toHaveBeenCalledWith("session-b", target, expect.any(Function));
});

it("dismisses without recording and opens the device folder without starting a capture", async () => {
  render(<><button type="button">Outside control</button><RecordingControl sessionId="session-c" /></>);
  await openRecording();
  await userEvent.keyboard("{Escape}");
  expect(screen.queryByRole("region", { name: "Recording options" })).toBeNull();
  await openRecording();
  await userEvent.click(screen.getByRole("button", { name: "Outside control" }));
  expect(screen.queryByRole("region", { name: "Recording options" })).toBeNull();
  const menu = await openRecording();
  await userEvent.click(menu.getByRole("button", { name: "Open folder" }));
  await waitFor(() => expect(ipc.calls.some(call => call.cmd === "recording_open_folder")).toBe(true));
  expect(startLocalRecording).not.toHaveBeenCalled();
  expect(stopLocalRecording).not.toHaveBeenCalled();
});

it("guards both controls during start and save, including repeated clicks", async () => {
  let startDone!: () => void;
  let stopDone!: () => void;
  vi.mocked(startLocalRecording).mockImplementationOnce(() => new Promise(resolve => { startDone = resolve; }));
  vi.mocked(stopLocalRecording).mockImplementationOnce(() => new Promise(resolve => { stopDone = () => resolve(null); }));
  render(<RecordingControl sessionId="session-a" />);
  await userEvent.dblClick(camera());
  expect(screen.getByRole("button", { name: "Starting recording" })).toBeDisabled();
  expect(arrow()).toBeDisabled();
  expect(startLocalRecording).toHaveBeenCalledOnce();
  expect(stopLocalRecording).not.toHaveBeenCalled();
  await act(async () => { startDone(); });
  const stop = await screen.findByRole("button", { name: "Stop recording" });
  await userEvent.dblClick(stop);
  expect(screen.getByRole("button", { name: "Saving recording" })).toBeDisabled();
  expect(arrow()).toBeDisabled();
  expect(stopLocalRecording).toHaveBeenCalledOnce();
  await act(async () => { stopDone(); });
  expect(camera()).toBeEnabled();
  expect(arrow()).toBeEnabled();
});

it("supports keyboard recording and opens the menu independently while active", async () => {
  render(<RecordingControl sessionId="session-a" />);
  await userEvent.tab();
  expect(camera()).toHaveFocus();
  await userEvent.tab();
  expect(arrow()).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  let menu = within(options());
  const start = menu.getByRole("button", { name: "Start recording" });
  expect(start).toHaveFocus();
  expect(startLocalRecording).not.toHaveBeenCalled();
  await userEvent.keyboard(" ");
  expect(startLocalRecording).toHaveBeenCalledWith("session-a", null, expect.any(Function));
  expect(screen.queryByRole("region", { name: "Recording options" })).toBeNull();
  expect(arrow()).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  menu = within(options());
  expect(menu.getByRole("button", { name: "Stop recording" })).toHaveFocus();
  expect(menu.getByRole("radio", { name: "Monitor with overlay" })).toBeDisabled();
  expect(await menu.findByRole("radio", { name: display.title })).toBeDisabled();
  expect(menu.getByRole("button", { name: "Open folder" })).toBeEnabled();
  expect(stopLocalRecording).not.toHaveBeenCalled();
  await userEvent.keyboard("{Enter}");
  expect(stopLocalRecording).toHaveBeenCalledOnce();
  expect(camera()).toBeEnabled();
  expect(screen.queryByRole("region", { name: "Recording options" })).toBeNull();
});

it("keeps start failures visible, leaves the menu closed and allows a retry", async () => {
  vi.mocked(startLocalRecording).mockRejectedValueOnce(new Error("Display disconnected."));
  render(<RecordingControl sessionId="session-a" />);
  await userEvent.click(camera());
  expect(await screen.findByRole("alert")).toHaveTextContent("Display disconnected.");
  expect(screen.queryByRole("region", { name: "Recording options" })).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Dismiss recording message" }));
  expect(screen.queryByRole("alert")).toBeNull();
  await userEvent.click(camera());
  expect(startLocalRecording).toHaveBeenCalledTimes(2);
  expect(await screen.findByRole("button", { name: "Stop recording" })).toBeEnabled();
});

it("protects the next session from an earlier start and cancels a pending capture when the call ends", async () => {
  let finish!: () => void;
  vi.mocked(startLocalRecording).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const view = render(<RecordingControl sessionId="session-a" />);
  const menu = await openRecording();
  await userEvent.click(menu.getByRole("button", { name: "Start recording" }));
  view.rerender(<RecordingControl sessionId={null} />);
  expect(stopLocalRecording).toHaveBeenCalledOnce();
  await act(async () => { finish(); });
  expect(screen.queryByRole("region", { name: "Recording options" })).toBeNull();
  expect(camera()).toBeDisabled();
  expect(arrow()).toBeDisabled();
  view.rerender(<RecordingControl sessionId="session-b" />);
  expect(screen.getByRole("button", { name: "Record session" })).toBeEnabled();
  expect(screen.queryByRole("button", { name: "Stop recording" })).toBeNull();
});

it("reports a partially saved screen recording and stops a subsequent capture on unmount", async () => {
  const view = render(<RecordingControl sessionId="session-c" />);
  const menu = await openRecording();
  await userEvent.click(menu.getByRole("button", { name: "Start recording" }));
  const ended = vi.mocked(startLocalRecording).mock.calls[0][2];
  await act(async () => {
    ended?.({ recording: { id: "capture", session_id: "session-c", mode: "screen", started_at_ms: 0, duration_ms: 1200, size_bytes: 100 }, error: "Display disconnected." });
  });
  expect(screen.getByRole("alert")).toHaveTextContent(/partial recording.*Display disconnected/i);
  const reopened = screen.queryByRole("region", { name: "Recording options" }) ? within(options()) : await openRecording();
  await userEvent.click(reopened.getByRole("button", { name: "Start recording" }));
  await screen.findByRole("button", { name: "Stop recording" });
  view.unmount();
  expect(stopLocalRecording).toHaveBeenCalledOnce();
});
