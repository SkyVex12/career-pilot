import { act, render, renderHook, screen, waitFor } from "@testing-library/react";
import { emit, TauriEvent } from "@tauri-apps/api/event";
import { mockWindows } from "@tauri-apps/api/mocks";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import Overlay from "../src/Overlay";
import type { MockInterviewSnapshot } from "../src/mockInterview";
import { usePracticeOverlayClient, usePracticeOverlayHost } from "../src/practiceOverlayBridge";
import { ipc } from "./ipc";

// Two independently mounted webviews. Delivery is queued, as in a browser.
class TestChannel {
  static ports = new Set<TestChannel>();
  onmessage?: (event: { data: unknown }) => void;
  constructor(readonly name: string) { TestChannel.ports.add(this); }
  postMessage(data: unknown) {
    for (const peer of TestChannel.ports) if (peer !== this && peer.name === this.name) {
      queueMicrotask(() => { if (TestChannel.ports.has(peer)) peer.onmessage?.({ data }); });
    }
  }
  close() { TestChannel.ports.delete(this); }
}

beforeEach(() => { mockWindows("overlay"); vi.stubGlobal("BroadcastChannel", TestChannel); });
afterEach(() => { vi.unstubAllGlobals(); TestChannel.ports.clear(); });

const first: MockInterviewSnapshot = {
  sessionId: "mock-1", topic: "Engineering interview", language: "en", status: "answering",
  phase: "idle", busy: false, canSpeak: true, canRecord: true, questionId: "q1",
  questions: [{ id: "q1", text: "How did you recover the service?", answers: [] }],
};

it("recovers a late or reloaded overlay and rejects commands for previous sessions and questions", async () => {
  const run = vi.fn();
  const host = renderHook((snapshot: MockInterviewSnapshot | null) => usePracticeOverlayHost(snapshot, run), { initialProps: first as MockInterviewSnapshot | null });
  const original = renderHook(usePracticeOverlayClient);
  await waitFor(() => expect(original.result.current.snapshot).toEqual(first));
  original.unmount();

  const client = renderHook(usePracticeOverlayClient);
  await waitFor(() => expect(client.result.current.snapshot).toEqual(first));
  const sendFirstTurn = client.result.current.onCommand;
  const second = { ...first, questionId: "q2", questions: [...first.questions, { id: "q2", text: "What changed afterward?", answers: [] }] };
  host.rerender(second);
  await waitFor(() => expect(client.result.current.snapshot).toEqual(second));
  const sendSecondTurn = client.result.current.onCommand;
  await act(async () => sendFirstTurn({ type: "answer", text: "From the old question" }));
  expect(run).not.toHaveBeenCalled();
  const newSession = { ...second, sessionId: "mock-2" };
  host.rerender(newSession);
  await waitFor(() => expect(client.result.current.snapshot).toEqual(newSession));
  await act(async () => {
    sendSecondTurn({ type: "finish" });
    client.result.current.onCommand({ type: "answer", text: "For this question" });
  });
  expect(run.mock.calls).toEqual([[{ type: "answer", text: "For this question" }]]);
  host.unmount();
  await waitFor(() => expect(client.result.current.snapshot).toBeNull());
});

it("shows the mock in the native overlay until a live call takes precedence", async () => {
  ipc.handle("snapshot", () => [[], false, 0]);
  ipc.handle("overlay_prefs", () => ({ opacity: 1, compact: false, click_through: false, on_top: true, hotkeys: {} }));
  const overlay = render(<Overlay />);
  await screen.findByText("No session running. Start one in the main window.");
  renderHook(() => usePracticeOverlayHost(first, vi.fn()));
  await waitFor(() => expect(overlay.container.querySelector(".mock-interview")).toHaveTextContent(first.questions[0].text));
  expect(screen.getByRole("button", { name: "Minimize overlay" })).toBeInTheDocument();
  await act(() => emit("copilot://event", {
    n: 1, event: { kind: "connection", state: { state: "live", session_id: "live-1", resumed: false } },
  }));
  expect(overlay.container.querySelector(".mock-interview")).toBeNull();
  expect(screen.getByRole("button", { name: "End session" })).toBeInTheDocument();
});

it("keeps the native window usable until closing a mock has saved the pause", async () => {
  ipc.handle("snapshot", () => [[], false, 0]);
  ipc.handle("overlay_prefs", () => ({ opacity: 1, compact: false, click_through: false, on_top: true, hotkeys: {} }));
  const run = vi.fn();
  const host = renderHook((snapshot: MockInterviewSnapshot) => usePracticeOverlayHost(snapshot, run), { initialProps: first });
  render(<Overlay />);
  await screen.findByRole("region", { name: "Mock interview" });
  await act(() => emit(TauriEvent.WINDOW_CLOSE_REQUESTED));
  await waitFor(() => expect(run).toHaveBeenCalledWith({ type: "pause" }));
  expect(ipc.calls.some(c => c.cmd === "minimize_overlay")).toBe(false);
  host.rerender({ ...first, status: "paused" });
  await waitFor(() => expect(ipc.calls.some(c => c.cmd === "minimize_overlay")).toBe(true));
  expect(ipc.calls.some(c => c.cmd === "plugin:window|destroy")).toBe(false);
});
