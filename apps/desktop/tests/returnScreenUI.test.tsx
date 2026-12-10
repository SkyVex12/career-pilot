import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { emit } from "@tauri-apps/api/event";
import { mockWindows } from "@tauri-apps/api/mocks";
import { afterEach, expect, it, vi } from "vitest";
import { HelperReturnControls, HelperReturnProvider, HostReturnControls, PrivateReturnWindow } from "../src/returnScreenUI";
import { ReturnPublisher, ReturnViewer } from "../src/returnScreen";
import { initial, type SessionView } from "../src/session";
import { notifyReturnGrant } from "../src/useScreenReturnGrant";
import { ipc } from "./ipc";

const host = { ...initial, sessionId: "call", running: true, seats: [
  { seat_id: "a", name: "Alex", status: "admitted", capabilities: ["view"] },
  { seat_id: "b", name: "Dana", status: "admitted", capabilities: ["view"] },
] } as SessionView;
const helper = { ...initial, running: true, sessionId: "call", seat: {
  sessionId: "call", seatId: "a", hostName: "Host", mode: "interview", title: null,
  hostConnected: true, sharing: true, capabilities: ["view"],
} } as SessionView;
const selection = { session_id: "call", grant_id: "grant", seat_id: "a", revision: 3 };
afterEach(() => vi.restoreAllMocks());

it("selects one presenter with the last server revision and opens only the native private viewer", async () => {
  let grant = { ...selection, grant_id: null as string | null, seat_id: null as string | null };
  ipc.api("GET", /^\/sessions\/call\/screen-return$/, () => grant);
  ipc.api("PUT", /^\/sessions\/call\/screen-return$/, (_path, body) => {
    expect(body).toEqual({ seat_id: "a", expected_revision: 3 });
    return grant = { ...selection, revision: 4 };
  });
  render(<HostReturnControls s={host} />);
  const select = screen.getByRole("combobox", { name: "Who may share a screen with you" });
  await waitFor(() => expect(select).toBeEnabled());
  expect(screen.queryByText("Open private viewer")).toBeNull();
  fireEvent.click(select);
  fireEvent.click(await screen.findByRole("option", { name: "Alex" }));
  fireEvent.click(await screen.findByText("Open private viewer"));
  expect(ipc.calls.filter(call => call.cmd === "open_screen_return_window")).toEqual([
    { cmd: "open_screen_return_window", args: {} },
  ]);
  expect(screen.queryByRole("combobox", { name: "Private viewer size" })).toBeNull();
  expect(ipc.apiCalls("POST")).toEqual([]);
});

it("keeps the helper publication alive outside the call tab and stops it on revocation", async () => {
  let selected = true;
  ipc.api("GET", /^\/seats\/a\/screen-return$/, () => selected ? selection : { ...selection, grant_id: null, seat_id: null });
  const start = vi.spyOn(ReturnPublisher.prototype, "start").mockResolvedValue();
  const stop = vi.spyOn(ReturnPublisher.prototype, "stop").mockResolvedValue();
  const ui = (visible: boolean) => <HelperReturnProvider s={helper}>{visible && <HelperReturnControls host="Host" />}</HelperReturnProvider>;
  const view = render(ui(true));
  fireEvent.click(await screen.findByText("Share with host"));
  expect(start).toHaveBeenCalledOnce();
  view.rerender(ui(false));
  expect(stop).not.toHaveBeenCalled();
  selected = false;
  await act(() => notifyReturnGrant("call"));
  await waitFor(() => expect(stop).toHaveBeenCalledOnce());
  view.rerender(ui(true));
  expect(screen.queryByText("Share with host")).toBeNull();
});

it("opens a receive-only room in the protected window and closes it on call end", async () => {
  mockWindows("screen-return");
  ipc.handle("live_status", () => ({ running: true, session_id: "call" }));
  ipc.api("GET", /^\/sessions\/call\/screen-return$/, () => selection);
  const start = vi.spyOn(ReturnViewer.prototype, "start").mockResolvedValue();
  const stop = vi.spyOn(ReturnViewer.prototype, "stop").mockResolvedValue();
  render(<PrivateReturnWindow />);
  await waitFor(() => expect(start).toHaveBeenCalledOnce());
  expect(screen.getByRole("combobox", { name: "Assistant screen quality" })).toBeEnabled();
  expect(screen.queryByText("Share with host")).toBeNull();
  await act(() => emit("copilot://event", { seq: 1, event: { kind: "stopped" } }));
  await waitFor(() => expect(stop).toHaveBeenCalledOnce());
  expect(screen.getByText("No assistant is authorized to share.")).toBeVisible();
});

it("drags the private viewer by its header and leaves its controls available", async () => {
  mockWindows("screen-return");
  ipc.handle("live_status", () => ({ running: true, session_id: "call" }));
  ipc.api("GET", /^\/sessions\/call\/screen-return$/, () => selection);
  vi.spyOn(ReturnViewer.prototype, "start").mockResolvedValue();
  const user = userEvent.setup();
  render(<PrivateReturnWindow />);
  const quality = await screen.findByRole("combobox", { name: "Assistant screen quality" });
  const title = screen.getByText("Assistant’s screen");
  await user.pointer({ target: title, keys: "[MouseLeft]" });
  await user.pointer({ target: title.parentElement!, keys: "[MouseLeft]" });
  await user.pointer({ target: title, keys: "[MouseRight]" });
  await user.click(quality);
  await user.keyboard("{Escape}");
  await user.click(screen.getByRole("button", { name: "Close viewer" }));
  expect(ipc.calls.filter(call => call.cmd === "start_window_drag")).toHaveLength(2);
  expect(ipc.calls.filter(call => call.cmd === "plugin:window|close")).toHaveLength(1);
});
