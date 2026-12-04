import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { emit } from "@tauri-apps/api/event";
import { expect, it } from "vitest";
import { holdSessionNotifications, useSessionNotificationQuiet } from "../src/sessionNotificationQuiet";
import { Banner, ToastProvider, useToast } from "../src/ui";
import { ipc } from "./ipc";

function Controls() {
  const toast = useToast();
  return <><button onClick={() => toast({ tone: "error", text: "Transient error" })}>Create notice</button>
    <Banner>Connection notice</Banner></>;
}
function Workspace({ running = false }) {
  const quiet = useSessionNotificationQuiet(running);
  return <ToastProvider quiet={quiet} persistent={<p>Update notice</p>}><Controls /></ToastProvider>;
}

it("clears queued toasts and blocks banner and system notices during host, guest or overlapping launch holds", async () => {
  ipc.handle("session_notification_quiet", () => false);
  const view = render(<Workspace />);
  await screen.findByText("Connection notice");
  fireEvent.click(screen.getByRole("button", { name: "Create notice" }));
  expect(screen.getByText("Transient error")).toBeVisible();
  let releaseFirst!: () => void;
  let releaseNext!: () => void;
  act(() => { releaseFirst = holdSessionNotifications(); releaseNext = holdSessionNotifications(); });
  expect(screen.queryByText("Transient error")).toBeNull();
  expect(screen.queryByText("Connection notice")).toBeNull();
  expect(screen.queryByText("Update notice")).toBeNull();
  act(() => releaseFirst());
  fireEvent.click(screen.getByRole("button", { name: "Create notice" }));
  expect(screen.queryByText("Transient error")).toBeNull();
  view.rerender(<Workspace running />);
  act(() => releaseNext());
  expect(screen.queryByText("Update notice")).toBeNull();
  view.rerender(<Workspace />);
  expect(screen.getByText("Update notice")).toBeVisible();
  expect(screen.queryByText("Transient error")).toBeNull();
});

it("uses the current native session state on load and ignores superseded reads on activity changes", async () => {
  let first!: (state: boolean) => void;
  let busy = true;
  let reads = 0;
  ipc.handle("session_notification_quiet", () => ++reads === 1 ? new Promise<boolean>(r => { first = r; }) : busy);
  render(<Workspace />);
  await waitFor(() => expect(first).toBeDefined());
  await act(() => emit("copilot://session-notification-quiet", true));
  await act(async () => first(false));
  expect(screen.queryByText("Connection notice")).toBeNull();
  busy = false;
  await act(() => emit("copilot://session-notification-quiet", false));
  expect(await screen.findByText("Connection notice")).toBeVisible();
});

it("keeps quiet through a delayed release or a failed refresh until native confirms inactivity", async () => {
  let nextRead: () => boolean | Promise<boolean> = () => true;
  ipc.handle("session_notification_quiet", () => nextRead());
  render(<Workspace />);
  await act(() => emit("copilot://session-notification-quiet", true));
  let release!: (busy: boolean) => void;
  nextRead = () => new Promise<boolean>(resolve => { release = resolve; });
  await act(() => emit("copilot://session-notification-quiet", false));
  expect(screen.queryByText("Connection notice")).toBeNull();
  await act(async () => release(true));
  expect(screen.queryByText("Connection notice")).toBeNull();
  nextRead = () => { throw Error("IPC disconnected"); };
  await act(() => emit("copilot://session-notification-quiet", false));
  expect(screen.queryByText("Connection notice")).toBeNull();
  nextRead = () => false;
  fireEvent.focus(window);
  expect(await screen.findByText("Connection notice")).toBeVisible();
});
