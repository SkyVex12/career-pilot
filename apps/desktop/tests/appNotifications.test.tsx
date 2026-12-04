import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { emit } from "@tauri-apps/api/event";
import { expect, it, vi } from "vitest";
import { QuitNotification, ServerNotification, UpdateNotification } from "../src/AppNotifications";
import { GuestInvitationProvider } from "../src/GuestInvitations";
import { ASSIST_INVITATION_CHANNEL, type AssistInvitationMessage } from "../src/assistInvitationChannel";
import { GuestInvites } from "../src/seats";
import { Dialog, ToastProvider } from "../src/ui";
import { ipc } from "./ipc";

it("keeps one invitation poll while the live overlay only receives empty notice snapshots", async () => {
  vi.useFakeTimers();
  const hidden = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  const send = vi.fn();
  let port!: { onmessage: (event: { data: AssistInvitationMessage }) => void };
  vi.stubGlobal("BroadcastChannel", class {
    onmessage = () => {};
    constructor(name: string) { expect(name).toBe(ASSIST_INVITATION_CHANNEL); port = this; }
    postMessage = send;
    close() {}
  });
  try {
    ipc.api("GET", /^\/seats$/, () => ({ seats: [{ seat_id: "seat-8", session_id: "call-8", host_name: "Riley", mode: "meeting", status: "admitted", expires_at: null }] }));
    render(<GuestInvitationProvider enabled running><GuestInvites running /></GuestInvitationProvider>);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(send).not.toHaveBeenCalled();
    port.onmessage({ data: { type: "request" } });
    expect(send).toHaveBeenCalledWith({ type: "snapshot", requests: [] });
    act(() => port.onmessage({ data: { type: "dismiss", seatId: "seat-8" } }));
    expect(send).toHaveBeenLastCalledWith({ type: "snapshot", requests: [] });
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(ipc.apiCalls("GET").filter(call => call.path === "/seats")).toHaveLength(2);
    expect(send).toHaveBeenLastCalledWith({ type: "snapshot", requests: [] });
  } finally { hidden.mockRestore(); vi.unstubAllGlobals(); vi.useRealTimers(); }
});

it("silences workspace and dialog invitations during sessions and does not replay them after the session", async () => {
  vi.useFakeTimers();
  try {
    const seat = (id: string) => ({ seat_id: id, session_id: id, host_name: id, mode: "meeting", status: "admitted", expires_at: null });
    let seats = [seat("Current host"), seat("Morgan")];
    ipc.api("GET", /^\/seats$/, () => ({ seats }));
    const tree = (running: boolean) => <ToastProvider><GuestInvitationProvider enabled running={running} currentSeat="Current host">
      <Dialog open onOpenChange={() => {}} title="Edit draft"><input aria-label="Draft" /></Dialog>
    </GuestInvitationProvider></ToastProvider>;
    const view = render(tree(false));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    const dialog = within(screen.getByRole("dialog", { name: "Edit draft" }));
    const notice = () => dialog.queryByRole("region", { name: "Invitation to assist" });
    expect(notice()).toHaveTextContent("Morgan");
    view.rerender(tree(true));
    expect(notice()).toBeNull();
    seats = [...seats, seat("Taylor")];
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    view.rerender(tree(false));
    expect(notice()).toBeNull();
    seats = [...seats, seat("New invitation")];
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(notice()).toHaveTextContent("New invitation");
    expect(ipc.calls.some(call => call.cmd === "seat_join")).toBe(false);
  } finally { vi.useRealTimers(); }
});

it("keeps a dismissed startup quiet until a new state or startup cycle", async () => {
  render(<ToastProvider persistent={<ServerNotification />}><h1>Session setup</h1></ToastProvider>);
  await act(async () => { await emit("copilot://server", { state: "starting", detail: "Starting services" }); });
  expect(await screen.findByRole("region", { name: "Starting the server" })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Dismiss starting the server notification" }));
  await act(async () => { await emit("copilot://server", { state: "starting", detail: "Almost ready" }); });
  expect(screen.queryByRole("region", { name: "Starting the server" })).not.toBeInTheDocument();
  await act(async () => { await emit("copilot://server", { state: "failed", detail: "Connection timed out" }); });
  expect(await screen.findByRole("alert")).toHaveTextContent("Connection timed out");
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(ipc.calls.some(c => c.cmd === "wake_server")).toBe(true));
  expect(screen.getByRole("progressbar", { name: "Starting server" })).toBeVisible();
  await act(async () => { await emit("copilot://server", { state: "ready", detail: null }); });
  expect(screen.queryByRole("region", { name: "Starting the server" })).not.toBeInTheDocument();
  await act(async () => { await emit("copilot://server", { state: "starting", detail: null }); });
  expect(await screen.findByRole("region", { name: "Starting the server" })).toBeVisible();
});

it("reports a failed server retry and permits retrying again", async () => {
  ipc.handle("wake_server", () => { throw "Network unavailable"; });
  render(<ServerNotification />);
  await act(async () => { await emit("copilot://server", { state: "failed", detail: "Timed out" }); });
  fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Network unavailable");
  expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled();
});

it("ignores a retry rejection after a newer ready event", async () => {
  let rejectRetry!: (error: string) => void;
  ipc.handle("wake_server", () => new Promise((_resolve, reject) => { rejectRetry = reject; }));
  render(<ServerNotification />);
  await act(async () => { await emit("copilot://server", { state: "failed", detail: "Timed out" }); });
  fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
  await waitFor(() => expect(rejectRetry).toBeDefined());
  await act(async () => { await emit("copilot://server", { state: "ready", detail: null }); });
  await act(async () => { rejectRetry("Older request failed"); });
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(screen.queryByRole("region", { name: "Server unavailable" })).not.toBeInTheDocument();
});

it("does not reopen dismissed download notices for each progress tick, and blocks restart during calls", async () => {
  const { rerender } = render(<UpdateNotification update={{ state: "downloading", version: "1.2.3", percent: 5 }} running={false} />);
  fireEvent.click(screen.getByRole("button", { name: "Dismiss app update notification" }));
  rerender(<UpdateNotification update={{ state: "downloading", version: "1.2.3", percent: 60 }} running={false} />);
  expect(screen.queryByRole("region", { name: "App update" })).not.toBeInTheDocument();
  const ready = { state: "ready", version: "1.2.3", notes: null, auto: false, install_in_s: null } as const;
  rerender(<UpdateNotification update={ready} running />);
  expect(await screen.findByRole("button", { name: "Update and restart" })).toBeDisabled();
  rerender(<UpdateNotification update={ready} running={false} />);
  ipc.handle("install_update", () => { throw "Installer unavailable"; });
  fireEvent.click(screen.getByRole("button", { name: "Update and restart" }));
  expect(await screen.findByText("Installer unavailable")).toBeVisible();
  expect(ipc.calls.filter(c => c.cmd === "install_update")).toHaveLength(1);
});

it("shows CoRuby progress again when a dismissed download starts installing", async () => {
  const { rerender } = render(<UpdateNotification update={{ state: "downloading", version: "1.2.3", percent: 90 }} running={false} />);
  fireEvent.click(screen.getByRole("button", { name: "Dismiss app update notification" }));
  rerender(<UpdateNotification update={{ state: "installing", version: "1.2.3" }} running={false} />);
  expect(await screen.findByRole("region", { name: "App update" })).toHaveTextContent("Updating to 1.2.3… CoRuby will restart shortly.");
  expect(screen.getByRole("progressbar", { name: "App update progress" })).not.toHaveAttribute("aria-valuenow");
  expect(screen.queryByRole("button", { name: /restart/i })).not.toBeInTheDocument();
});

it("keeps an explicit Exit failure actionable in the foreground while notifications are quiet", async () => {
  let attempts = 0;
  ipc.handle("quit_app", () => { if (++attempts === 1) throw "The server is still unavailable"; });
  const tree = (quiet: boolean) => <ToastProvider quiet={quiet}><QuitNotification /></ToastProvider>;
  const view = render(tree(true));
  await act(() => emit("copilot://quit-error", "The session could not be ended"));
  const dialog = await screen.findByRole("dialog", { name: "Could not exit CoRuby" });
  expect(within(dialog).getByRole("alert")).toHaveTextContent("The session could not be ended");
  expect(dialog.closest(".ui-toast-viewport")).toBeNull();
  fireEvent.click(within(dialog).getByRole("button", { name: "Try Exit again" }));
  await within(dialog).findByText("The server is still unavailable");
  view.rerender(tree(false));
  expect(dialog).toBeVisible();
  fireEvent.click(within(dialog).getByRole("button", { name: "Keep CoRuby open" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(attempts).toBe(1);
  await act(() => emit("copilot://quit-error", "Please retry"));
  const notice = await screen.findByRole("region", { name: "Could not end the session" });
  expect(notice.closest(".ui-toast-viewport")).not.toBeNull();
  fireEvent.click(within(notice).getByRole("button", { name: "Try Exit again" }));
  await waitFor(() => expect(notice).not.toBeInTheDocument());
  expect(attempts).toBe(2);
});
