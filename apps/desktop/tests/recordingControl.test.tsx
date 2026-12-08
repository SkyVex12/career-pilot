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

async function openRecording() {
  await userEvent.click(screen.getByRole("button", { name: "Record session" }));
  const menu = await screen.findByRole("region", { name: "Recording options" });
  expect(screen.queryByRole("dialog")).toBeNull();
  return within(menu);
}

it("defaults to the overlay monitor, records screen and audio, and stops from the elapsed-time control", async () => {
  const view = render(<RecordingControl sessionId="session-a" />);
  const menu = await openRecording();
  expect(menu.getByRole("radio", { name: /Monitor with overlay/ })).toBeChecked();
  expect(menu.queryByRole("radio", { name: /audio only/i })).toBeNull();
  expect(startLocalRecording).not.toHaveBeenCalled();
  await userEvent.click(menu.getByRole("button", { name: "Start recording" }));
  expect(startLocalRecording).toHaveBeenCalledWith("session-a", null, expect.any(Function));
  const stop = await screen.findByRole("button", { name: "Stop recording" });
  expect(stop).toHaveTextContent("0:00");
  view.rerender(<RecordingControl sessionId="session-a" />);
  expect(stopLocalRecording).not.toHaveBeenCalled();
  await userEvent.click(stop);
  expect(stopLocalRecording).toHaveBeenCalledOnce();
  expect(await screen.findByRole("button", { name: "Record session" })).toBeEnabled();
});

it.each(["display", "window"])("records the chosen %s only after Start recording", async kind => {
  render(<RecordingControl sessionId="session-b" />);
  const menu = await openRecording();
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
  await userEvent.click(within(options()).getByRole("button", { name: "Start recording" }));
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

it("cancels a pending start from the toolbar and ignores its late resolution", async () => {
  let finish!: () => void;
  vi.mocked(startLocalRecording).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  render(<RecordingControl sessionId="session-a" />);
  const menu = await openRecording();
  await userEvent.click(menu.getByRole("button", { name: "Start recording" }));
  await userEvent.click(await screen.findByRole("button", { name: "Cancel recording start" }));
  expect(stopLocalRecording).toHaveBeenCalledOnce();
  await act(async () => { finish(); });
  expect(screen.getByRole("button", { name: "Record session" })).toBeEnabled();
  expect(screen.queryByRole("button", { name: "Stop recording" })).toBeNull();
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
  expect(screen.getByRole("button", { name: "Record session" })).toBeDisabled();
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
