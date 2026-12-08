import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import { RecordingControl } from "../src/RecordingControl";
import { startLocalRecording, stopLocalRecording } from "../src/localRecording";

vi.mock("../src/localRecording", () => ({ startLocalRecording: vi.fn(), stopLocalRecording: vi.fn() }));

beforeEach(() => vi.clearAllMocks());

async function openRecording() {
  await userEvent.click(screen.getByRole("button", { name: "Record session" }));
  return within(screen.getByRole("dialog", { name: "Record session" }));
}

it("lets the host choose screen and audio, then stop from the elapsed-time control", async () => {
  vi.mocked(startLocalRecording).mockResolvedValue();
  vi.mocked(stopLocalRecording).mockResolvedValue(null);
  const view = render(<RecordingControl sessionId="session-a" />);
  const dialog = await openRecording();
  expect(dialog.getByRole("radio", { name: /Audio only/ })).toBeChecked();
  expect(startLocalRecording).not.toHaveBeenCalled();
  await userEvent.click(dialog.getByRole("radio", { name: /Screen and audio/ }));
  await userEvent.click(dialog.getByRole("button", { name: "Start recording" }));
  expect(startLocalRecording).toHaveBeenCalledWith("session-a", "screen", expect.any(Function));
  const stop = await screen.findByRole("button", { name: "Stop recording" });
  expect(stop).toHaveTextContent("0:00");
  view.rerender(<RecordingControl sessionId="session-a" />);
  expect(stopLocalRecording).not.toHaveBeenCalled();
  await userEvent.click(stop);
  expect(stopLocalRecording).toHaveBeenCalledOnce();
  expect(await screen.findByRole("button", { name: "Record session" })).toBeEnabled();
});

it("protects the next session from an earlier start and cancels a pending capture when the call ends", async () => {
  let finish!: () => void;
  vi.mocked(startLocalRecording).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  vi.mocked(stopLocalRecording).mockResolvedValue(null);
  const view = render(<RecordingControl sessionId="session-a" />);
  const dialog = await openRecording();
  await userEvent.click(dialog.getByRole("button", { name: "Start recording" }));
  view.rerender(<RecordingControl sessionId={null} />);
  expect(stopLocalRecording).toHaveBeenCalledOnce();
  await act(async () => { finish(); });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByRole("button", { name: "Record session" })).toBeDisabled();
  view.rerender(<RecordingControl sessionId="session-b" />);
  expect(screen.getByRole("button", { name: "Record session" })).toBeEnabled();
  expect(screen.queryByRole("button", { name: "Stop recording" })).toBeNull();
});

it("reports an interrupted partial file and stops on unmount", async () => {
  vi.mocked(startLocalRecording).mockResolvedValue();
  vi.mocked(stopLocalRecording).mockResolvedValue(null);
  const view = render(<RecordingControl sessionId="session-c" />);
  let dialog = await openRecording();
  await userEvent.click(dialog.getByRole("button", { name: "Start recording" }));
  expect(startLocalRecording).toHaveBeenCalledWith("session-c", "audio", expect.any(Function));
  const ended = vi.mocked(startLocalRecording).mock.calls[0][2];
  await act(() => ended?.({ recording: { id: "capture", session_id: "session-c", mode: "audio", started_at_ms: 0, duration_ms: 1200, size_bytes: 100 }, error: "Audio disconnected." }));
  expect(screen.getByRole("alert")).toHaveTextContent("A partial recording was saved on this device. Audio disconnected.");
  dialog = within(screen.getByRole("dialog", { name: "Record session" }));
  await userEvent.click(dialog.getByRole("button", { name: "Start recording" }));
  await screen.findByRole("button", { name: "Stop recording" });
  view.unmount();
  expect(stopLocalRecording).toHaveBeenCalledOnce();
});
